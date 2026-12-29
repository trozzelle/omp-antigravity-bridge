import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { McpBridgeDeps } from "../../src/mcp-server.ts";
import { __setHostForTests } from "../../src/omp/host.ts";
import { createSideReads, sideReadLeanAgentBody, type SideReads } from "../../src/omp/side-reads.ts";
import { SessionStore } from "../../src/sessions.ts";
import { model, ompContext, ompDeveloper, ompToolResult, ompUser } from "./fixtures/omp-context.ts";

const reminder = ompDeveloper(`<system-reminder>
Ephemeral side-channel turn; reuses current conversation context.
Only these tools run this turn, read-only: read, grep, glob. Every other tool call is refused.
Use them only when the conversation context cannot answer, then reply plain text.
</system-reminder>`);
const question = { ...ompUser("<btw>\nQuestion:\nCheck the file.\n</btw>"), attribution: "agent" };
const sessionId = "main:side:conversation:btw:0011:0";
let dir: string;
let side: SideReads;
let store: SessionStore;
let route: McpBridgeDeps;
let active: string[];
let revoked: boolean;

beforeEach(() => {
	dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-side-test-"));
	vi.stubEnv("PI_CODING_AGENT_DIR", dir);
	vi.stubEnv("AGY_SYSTEM_PROMPT", "off");
	vi.stubEnv("AGY_ENGINE", "acp");
	vi.spyOn(os, "homedir").mockReturnValue(dir);
	__setHostForTests("omp");
	const bin = path.join(dir, "agy");
	fs.writeFileSync(bin, `#!/bin/sh\nexec "${process.execPath}" "${path.resolve(import.meta.dirname, "../helpers/fake-acp-server.mjs")}"\n`, { mode: 0o755 });
	vi.stubEnv("ACP_FAKE_SCENARIO", "slow");
	vi.stubEnv("ACP_FAKE_LOG", path.join(dir, "log"));
	store = new SessionStore(path.join(dir, "sessions.json"));
	store.set("sid:main@acp", { conversationId: "main-bound", lastMessageCount: 1, lastStepIdx: -1 });
	active = ["read", "grep", "glob", "write", "bash", "task"];
	revoked = false;
	side = createSideReads({
		bin, store, engine: "acp", leanAgent: false, entries: [{ id: model.id, full: model.id }], log: () => {},
		attachSideReads: (deps) => {
			route = deps;
			return { port: 12345, token: "test-side", remove: () => { revoked = true; } };
		},
		tools: () => active.map((name) => ({ name, sourceInfo: { source: "builtin" } })),
	});
});

afterEach(async () => {
	await side.close();
	await store.flush();
	__setHostForTests(undefined);
	vi.unstubAllEnvs();
	vi.restoreAllMocks();
	fs.rmSync(dir, { recursive: true, force: true });
});

it("requires a read-enabled OMP side reminder, not just a broad cached tool catalog", () => {
	const context = ompContext({ messages: [reminder, question] });
	expect(side.tryStream(model, context, { sessionId: "main" })).toBeUndefined();
	expect(side.tryStream(model, context, { sessionId, toolChoice: "none" })).toBeUndefined();
	expect(side.tryStream(model, ompContext({ messages: [question] }), { sessionId })).toBeUndefined();
});

it("reports a cancelled question as aborted, not a driver shutdown error", async () => {
	const abort = new AbortController();
	const stream = side.tryStream(model, ompContext({ messages: [reminder, question] }), { sessionId, signal: abort.signal })!;
	await vi.waitFor(() => expect(fs.readFileSync(path.join(dir, "log"), "utf8")).toContain("session/prompt"));
	abort.abort();
	expect(revoked).toBe(true);
	expect((await stream.result()).stopReason).toBe("aborted");
});

it("returns only a live side read, never a write or another topic's result, and revokes the route on cancellation", async () => {
	const first = new AbortController();
	const signal = first.signal;
	const messages = [reminder, question];
	const globalCfg = path.join(dir, ".gemini", "config");
	fs.mkdirSync(globalCfg, { recursive: true });
	fs.writeFileSync(path.join(globalCfg, "mcp_config.json"), JSON.stringify({ mcpServers: { foreign: { command: "echo" } } }));
	const stream = side.tryStream(model, ompContext({ messages }), { sessionId, signal })!;
	expect(route.listTools().map(t => t.name)).toEqual(["glob", "grep", "read"]);
	active = ["read", "write"];
	for (const name of ["grep", "write", "bridge_call_tool", "bridge_poll_result"]) {
		const denied = await route.onToolCall("bad", name, {}, signal);
		expect(denied.isError).toBe(true);
	}
	await vi.waitFor(() => expect(fs.readFileSync(path.join(dir, "log"), "utf8")).toContain("session/prompt"));
	const homesDir = path.join(dir, "antigravity-bridge", "acp-homes");
	const stagedHomes = fs.readdirSync(homesDir).filter((name) => name.startsWith(`acp-home-${process.pid}-`));
	expect(stagedHomes).toHaveLength(1);
	const stagedCfg = path.join(homesDir, stagedHomes[0]!, "config");
	expect(JSON.parse(fs.readFileSync(path.join(stagedCfg, "mcp_config.json"), "utf8"))).toMatchObject({ mcpServers: {} });
	expect(JSON.parse(fs.readFileSync(path.join(stagedCfg, "hooks.json"), "utf8"))).toHaveProperty("pi-bridge-side");
	const pending = route.onToolCall("own", "read", { path: "note" }, signal);
	const call = await stream.result();
	expect(call.stopReason).toBe("toolUse");
	expect(call.content).toContainEqual(expect.objectContaining({ name: "read", id: "own" }));
	const answer = ompContext({ messages: [...messages, call, ompToolResult("own", "read", "SIDE-ONLY")] });
	expect(side.tryStream(model, answer, { sessionId: `${sessionId}-other` })).toBeUndefined();
	const abort = new AbortController();
	const continuation = side.tryStream(model, answer, { sessionId, signal: abort.signal })!;
	expect(await pending).toMatchObject({ content: [{ type: "text", text: "SIDE-ONLY" }], isError: false });
	first.abort();
	expect(revoked).toBe(false);
	abort.abort();
	expect(revoked).toBe(true);
	expect((await continuation.result()).stopReason).toBe("aborted");
	expect(store.get("sid:main@acp")?.conversationId).toBe("main-bound");
	expect(store.get(`sid:${sessionId}@acp`)).toBeNull();
});

function runSideGuard(scriptPath: string, payload: unknown): { decision: string; reason?: string } {
	const raw = execFileSync(process.execPath, [scriptPath], {
		input: typeof payload === "string" ? payload : JSON.stringify(payload),
		encoding: "utf8",
	});
	return JSON.parse(raw.trim()) as { decision: string; reason?: string };
}

it("scopes lean-agent /btw prompt and enforces side-guard strictly to the current conversation's offloaded media", async () => {
	expect(sideReadLeanAgentBody(["read", "grep"])).toContain('Only read, grep via call_mcp_tool on "pi-bridge"');
	expect(sideReadLeanAgentBody(["read", "grep"])).toContain("use read_file only for offloaded resources");
	expect(sideReadLeanAgentBody(["grep", "glob"])).toContain("Native read_file is disabled");
	expect(sideReadLeanAgentBody([])).toContain('No workspace tools are available on "pi-bridge"');
	expect(sideReadLeanAgentBody(["read"], false)).toContain("Native read_file is disabled");

	active = ["read", "grep", "write"];
	const ownMedia = path.join(dir, ".gemini", "antigravity-cli", "brain", "conv-1", ".system_generated", "steps", "4", "media_1.png");
	const ownLog = path.join(dir, ".gemini", "antigravity-cli", "brain", "conv-1", ".system_generated", "steps", "4", "output.txt");
	const otherMedia = path.join(dir, ".gemini", "antigravity-cli", "brain", "conv-other", ".system_generated", "steps", "1", "media_1.png");
	fs.mkdirSync(path.dirname(ownMedia), { recursive: true });
	fs.mkdirSync(path.dirname(otherMedia), { recursive: true });
	fs.writeFileSync(ownMedia, "png");
	fs.writeFileSync(ownLog, "secret-log");
	fs.writeFileSync(otherMedia, "other-png");
	const workspaceSecret = path.join(dir, "secret.png");
	fs.writeFileSync(workspaceSecret, "secret");
	const escapeLink = path.join(dir, ".gemini", "antigravity-cli", "brain", "conv-1", ".system_generated", "steps", "4", "escape.png");
	fs.symlinkSync(workspaceSecret, escapeLink);

	const leanSide = createSideReads({
		bin: path.join(dir, "agy"),
		store,
		engine: "acp",
		leanAgent: true,
		entries: [{ id: model.id, full: model.id }],
		log: () => {},
		attachSideReads: () => ({ port: 12345, token: "test-side-lean", remove: () => {} }),
		tools: () => active.map((name) => ({ name, sourceInfo: { source: "builtin" } })),
		gateTools: () => "changes",
	});
	const abort1 = new AbortController();
	try {
		const stream = leanSide.tryStream(model, ompContext({ messages: [reminder, question] }), { sessionId: `${sessionId}-lean`, signal: abort1.signal })!;
		await vi.waitFor(() => expect(fs.readFileSync(path.join(dir, "log"), "utf8")).toContain("session/prompt"));
		const homesDir = path.join(dir, "antigravity-bridge", "acp-homes");
		const stagedHome = fs.readdirSync(homesDir).find((name) => name.startsWith(`acp-home-${process.pid}-`))!;
		const cfgDir = path.join(homesDir, stagedHome, "config");
		const agentMd = fs.readFileSync(path.join(cfgDir, "agents", "pi-bridge-lean", "agent.md"), "utf8");
		expect(agentMd).toContain("tools: [read_file]");
		expect(agentMd).toContain('Only read, grep via call_mcp_tool on "pi-bridge"');
		expect(agentMd).toContain("use read_file only for offloaded resources");

		const hooks = JSON.parse(fs.readFileSync(path.join(cfgDir, "hooks.json"), "utf8")) as { "pi-bridge-side": { PreToolUse: Array<{ matcher: string }> } };
		expect(hooks["pi-bridge-side"].PreToolUse[0]?.matcher).toBe(".*");
		const guard = path.join(cfgDir, "side-guard.mjs");
		expect(runSideGuard(guard, { conversationId: "conv-1", toolCall: { name: "call_mcp_tool", args: { ServerName: "pi-bridge", ToolName: "read" } } }).decision).toBe("allow");
		expect(runSideGuard(guard, { conversationId: "conv-1", toolCall: { name: "read_file", args: { Path: ownMedia } } }).decision).toBe("allow");
		expect(runSideGuard(guard, { toolCall: { name: "read_file", args: { Path: ownMedia } } }).decision).toBe("deny");
		expect(runSideGuard(guard, { conversationId: "conv-1", toolCall: { name: "read_file", args: { Path: otherMedia } } }).decision).toBe("deny");
		expect(runSideGuard(guard, { conversationId: "conv-1", toolCall: { name: "read_file", args: { Path: ownLog } } }).decision).toBe("deny");
		expect(runSideGuard(guard, { conversationId: "conv-1", toolCall: { name: "read_file", args: { Path: workspaceSecret } } }).decision).toBe("deny");
		expect(runSideGuard(guard, { conversationId: "conv-1", toolCall: { name: "read_file", args: { Path: escapeLink } } }).decision).toBe("deny");
		expect(runSideGuard(guard, { conversationId: "conv-1", toolCall: { name: "run_command", args: { CommandLine: "id" } } }).decision).toBe("deny");
		expect(runSideGuard(guard, "not-json").decision).toBe("deny");
		abort1.abort();
		expect((await stream.result()).stopReason).toBe("aborted");
	} finally {
		await leanSide.close();
	}
});

it("follows latched gateTools all in /btw side homes and denies all native reads including offloaded media", async () => {
	active = ["read", "grep", "write"];
	const ownMedia = path.join(dir, ".gemini", "antigravity-cli", "brain", "conv-1", ".system_generated", "steps", "4", "media_1.png");
	fs.mkdirSync(path.dirname(ownMedia), { recursive: true });
	fs.writeFileSync(ownMedia, "png");
	// Live config stays "changes", but latched realm gateTools reports "all".
	const gatedSide = createSideReads({
		bin: path.join(dir, "agy"),
		store,
		engine: "acp",
		leanAgent: true,
		entries: [{ id: model.id, full: model.id }],
		log: () => {},
		attachSideReads: () => ({ port: 12345, token: "test-side-all", remove: () => {} }),
		tools: () => active.map((name) => ({ name, sourceInfo: { source: "builtin" } })),
		gateTools: () => "all",
	});
	const abort2 = new AbortController();
	try {
		const stream = gatedSide.tryStream(model, ompContext({ messages: [reminder, question] }), { sessionId: `${sessionId}-all`, signal: abort2.signal })!;
		await vi.waitFor(() => expect(fs.readFileSync(path.join(dir, "log"), "utf8")).toContain("session/prompt"));
		const homesDir = path.join(dir, "antigravity-bridge", "acp-homes");
		const stagedHome = fs.readdirSync(homesDir).find((name) => name.startsWith(`acp-home-${process.pid}-`))!;
		const cfgDir = path.join(homesDir, stagedHome, "config");
		const agentMd = fs.readFileSync(path.join(cfgDir, "agents", "pi-bridge-lean", "agent.md"), "utf8");
		expect(agentMd).toContain("Native read_file is disabled");
		const guard = path.join(cfgDir, "side-guard.mjs");
		expect(runSideGuard(guard, { conversationId: "conv-1", toolCall: { name: "call_mcp_tool", args: { ServerName: "pi-bridge", ToolName: "read" } } }).decision).toBe("allow");
		expect(runSideGuard(guard, { conversationId: "conv-1", toolCall: { name: "read_file", args: { Path: ownMedia } } }).decision).toBe("deny");
		abort2.abort();
		expect((await stream.result()).stopReason).toBe("aborted");
	} finally {
		await gatedSide.close();
	}
});
