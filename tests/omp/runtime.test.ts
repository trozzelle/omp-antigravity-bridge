// Realm runtime for OMP's subagent model: several sessions share one JS realm,
// one provider registration and one bridge listener (src/runtime.ts, OMP
// hooks in src/omp/runtime.ts).

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createAssistantMessageEventStream, normalizeContext, type Api, type Model } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import extensionFactory from "../../extensions/index.ts";
import { sweepWorkspaceGateGroups } from "../../src/approval-hook.ts";
import { activeCodemodePolicy } from "../../src/codemode-policy.ts";
import { bridgeMcpConfigDir, sweepStaleBridgeDirs, TOKEN_HEADER, type McpBridgeDeps } from "../../src/mcp-server.ts";
import { createOmpOneshots } from "../../src/omp/extension.ts";
import { __setHostForTests } from "../../src/omp/host.ts";
import { __setThreadForTests, pidTag, sessionKindOf } from "../../src/omp/runtime.ts";
import {
	__resetRealmForTests,
	approvalHookScriptPath,
	bridgeRealm as ompRealm,
	type BridgeAttachResult,
	type BridgeEndpoint,
	type BridgeRoute,
	type BridgeStreamSimple,
	type SessionPort,
} from "../../src/runtime.ts";
import type { DriverSnapshot, DriverTurnRequest, TurnDriver, TurnHandle, TurnOutcome } from "../../src/driver-types.ts";
import { createStreamSimple, ToolRoundTrips } from "../../src/provider.ts";
import { SessionStore } from "../../src/sessions.ts";

const model: Model<Api> = {
	id: "gemini-flash",
	name: "Gemini Flash",
	api: "agy-bridge",
	provider: "antigravity",
	baseUrl: "agy-bridge://antigravity",
	reasoning: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 1_000_000,
	maxTokens: 65_536,
};
const context = normalizeContext({ systemPrompt: undefined, messages: [{ role: "user", content: "hi", timestamp: 0 }] });

/** A session as the factory registers it: live id, own provider, own turn state.
 *  Its provider records the session id it served. */
function fakeSession(id: string, kind: "main" | "sub", served: string[] = []) {
	const state: { id: string; active: boolean; conversation?: string } = { id, active: false };
	const port: SessionPort = {
		kind,
		sessionId: () => state.id,
		streamSimple: () => {
			served.push(state.id);
			return createAssistantMessageEventStream();
		},
		hasActiveTurn: () => state.active,
		conversationId: () => state.conversation,
	};
	return { port, state };
}

/** A session's bridge surface: its own catalog; records calls and approvals. */
function surface(tool: string, calls: string[]): McpBridgeDeps {
	return {
		listTools: () => [{ name: tool, description: tool, inputSchema: { type: "object", properties: {} } }],
		onToolCall: async (_callId, name) => {
			calls.push(`${tool}:${name}`);
			return { content: [{ type: "text", text: `${tool} ran ${name}` }], isError: false };
		},
		onApproval: (ticket) => calls.push(`${tool}:approval:${ticket}`),
	};
}

function endpoint(result: BridgeAttachResult): BridgeEndpoint {
	if (!result.ok || !result.handle) throw new Error(`bridge did not attach: ${result.reason ?? "no handle"}`);
	return result.handle;
}

/** One MCP request the way agy sends it; returns the raw SSE body. */
async function rpc(port: number, token: string, method: string, params: object): Promise<string> {
	const res = await fetch(`http://127.0.0.1:${port}/mcp`, {
		method: "POST",
		headers: { "content-type": "application/json", accept: "application/json, text/event-stream", [TOKEN_HEADER]: token },
		body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
	});
	expect(res.status).toBe(200);
	return await res.text();
}

/** Tool names in a tools/list SSE answer. */
function listedTools(sse: string): string[] {
	const data = sse.split("\n").find((line) => line.startsWith("data:"));
	if (!data) throw new Error(`no SSE data line in ${sse}`);
	const payload: unknown = JSON.parse(data.slice("data:".length));
	if (typeof payload !== "object" || payload === null || !("result" in payload)) throw new Error(`no result in ${data}`);
	const result = payload.result;
	if (typeof result !== "object" || result === null || !("tools" in result) || !Array.isArray(result.tools)) {
		throw new Error(`no tools in ${data}`);
	}
	return result.tools.map((tool: unknown) => (typeof tool === "object" && tool !== null && "name" in tool ? String(tool.name) : "?"));
}

/** POST /approval the way the staged hook script does; returns the ticket. */
async function postApproval(port: number, token: string, conversationId: string): Promise<string> {
	const res = await fetch(`http://127.0.0.1:${port}/approval`, {
		method: "POST",
		headers: { "content-type": "application/json", [TOKEN_HEADER]: token },
		body: JSON.stringify({ toolCall: { name: "run_command", args: { CommandLine: "ls" } }, conversationId }),
	});
	const body: unknown = await res.json();
	if (typeof body !== "object" || body === null || !("ticket" in body) || typeof body.ticket !== "string") {
		throw new Error(`no ticket in ${JSON.stringify(body)}`);
	}
	return body.ticket;
}

let tmp: string;
const savedEnv = { HOME: process.env.HOME, PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR };

beforeEach(() => {
	tmp = fs.mkdtempSync(path.join(os.tmpdir(), "omp-runtime-"));
	process.env.HOME = path.join(tmp, "home");
	process.env.PI_CODING_AGENT_DIR = path.join(tmp, "agent");
});

afterEach(async () => {
	await __resetRealmForTests();
	__setThreadForTests(undefined);
	__setHostForTests(undefined);
	process.env.HOME = savedEnv.HOME;
	process.env.PI_CODING_AGENT_DIR = savedEnv.PI_CODING_AGENT_DIR;
	fs.rmSync(tmp, { recursive: true, force: true });
});

describe("provider dispatch", () => {
	it("keeps serving the parent from its own session after a subagent joins", () => {
		const served: string[] = [];
		const realm = ompRealm();
		realm.join(fakeSession("sid-parent", "main", served).port);
		realm.join(fakeSession("sid-child", "sub", served).port);
		realm.streamSimple(model, context, { sessionId: "sid-parent" });
		realm.streamSimple(model, context, { sessionId: "sid-child" });
		expect(served).toEqual(["sid-parent", "sid-child"]);
	});

	it("follows the id the main session switches to (/new, /resume)", () => {
		const served: string[] = [];
		const realm = ompRealm();
		const parent = fakeSession("sid-old", "main", served);
		realm.join(parent.port);
		realm.join(fakeSession("sid-child", "sub", served).port);
		parent.state.id = "sid-new";
		realm.streamSimple(model, context, { sessionId: "sid-new" });
		expect(served).toEqual(["sid-new"]);
	});

	it("sends side turns and clones to their owner, and unknown ids to the main session", () => {
		const served: string[] = [];
		const realm = ompRealm();
		realm.join(fakeSession("sid-parent", "main", served).port);
		realm.join(fakeSession("sid-child", "sub", served).port);
		realm.streamSimple(model, context, { sessionId: "sid-child:side:42" });
		realm.streamSimple(model, context, { sessionId: "sid-parent:tan:7" });
		realm.streamSimple(model, context, { sessionId: "FavourableTiger" });
		realm.streamSimple(model, context, {});
		expect(served).toEqual(["sid-child", "sid-parent", "sid-parent", "sid-parent"]);
	});

	it("hands a session's one-shot calls and side turns to its one-shot provider", () => {
		__setHostForTests("omp");
		const served: string[] = [];
		const realm = ompRealm();
		const oneshot = () => {
			served.push("oneshot");
			return createAssistantMessageEventStream();
		};
		realm.join({ ...fakeSession("sid-parent", "main", served).port, oneshot });
		const withTools = Object.assign(normalizeContext({ messages: [{ role: "user", content: "hi", timestamp: 0 }] }), { tools: [{ name: "read" }] });
		const agentLoop = { sessionId: "sid-parent", getToolContext: () => ({}) };
		const sideTurn = { sessionId: "sid-parent:side:42", getToolContext: () => ({}) };
		realm.streamSimple(model, withTools, agentLoop);
		// Title and compaction calls: the live session id, no tools.
		realm.streamSimple(model, context, { sessionId: "sid-parent" });
		realm.streamSimple(model, withTools, sideTurn);
		// A pre-spawn judgment rides the main session.
		realm.streamSimple(model, context, { sessionId: "FavourableTiger" });
		expect(served).toEqual(["sid-parent", "oneshot", "oneshot", "oneshot"]);
	});

	it("fails the turn visibly when no session is live", async () => {
		const message = await ompRealm().streamSimple(model, context, { sessionId: "sid-gone" }).result();
		expect(message.stopReason).toBe("error");
		expect(message.errorMessage).toMatch(/no live session/);
	});
});

describe("bridge listener", () => {
	it("routes each session's token to that session's catalog and tools", async () => {
		const calls: string[] = [];
		const realm = ompRealm();
		const parentAttach = await realm.join(fakeSession("sid-parent", "main").port).attachBridge(surface("parent_probe", calls), () => {});
		const childAttach = await realm.join(fakeSession("sid-child", "sub").port).attachBridge(surface("child_probe", calls), () => {});
		expect(parentAttach.first).toBe(true);
		expect(childAttach.first).toBe(false);
		const parent = endpoint(parentAttach);
		const child = endpoint(childAttach);
		expect(child.port).toBe(parent.port);
		const childList = await rpc(child.port, child.token, "tools/list", {});
		expect(childList).toContain("child_probe");
		expect(childList).not.toContain("parent_probe");
		await rpc(parent.port, parent.token, "tools/call", { name: "echo", arguments: {} });
		expect(calls).toEqual(["parent_probe:echo"]);
	});

	it("revokes the side route with its owner without closing the main listener", async () => {
		const realm = ompRealm();
		const parent = realm.join(fakeSession("parent", "main").port);
		const main = endpoint(await parent.attachBridge(surface("parent_probe", []), () => {}));
		const child = realm.join(fakeSession("child", "sub").port);
		await child.attachBridge(surface("child_probe", []), () => {});
		const side = child.attachSideReads(surface("read", []))!;
		expect(listedTools(await rpc(side.port, side.token, "tools/list", {}))).toEqual(["read"]);
		await child.leave();
		const response = await fetch(`http://127.0.0.1:${side.port}/mcp`, {
			method: "POST", headers: { [TOKEN_HEADER]: side.token }, body: "{}",
		});
		expect(response.status).toBe(403);
		expect(child.attachSideReads(surface("read", []))).toBeUndefined();
		expect(listedTools(await rpc(main.port, main.token, "tools/list", {}))).toEqual(["parent_probe"]);
	});

	it("keeps the parent's listener, add-dir and hook script when a subagent leaves", async () => {
		const realm = ompRealm();
		const parentSession = realm.join(fakeSession("sid-parent", "main").port);
		const parent = endpoint(await parentSession.attachBridge(surface("parent_probe", []), () => {}));
		const childSession = realm.join(fakeSession("sid-child", "sub").port);
		endpoint(await childSession.attachBridge(surface("child_probe", []), () => {}));
		// What the first session's gate staging writes: the add-dir hooks and the hook script.
		const hooks = path.join(bridgeMcpConfigDir(), ".agents", "hooks.json");
		fs.mkdirSync(path.dirname(hooks), { recursive: true });
		fs.writeFileSync(hooks, "{}\n");
		fs.mkdirSync(path.dirname(approvalHookScriptPath()), { recursive: true });
		fs.writeFileSync(approvalHookScriptPath(), "// staged by the parent\n");

		await childSession.leave();
		expect(fs.existsSync(hooks)).toBe(true);
		expect(fs.existsSync(approvalHookScriptPath())).toBe(true);
		expect(await rpc(parent.port, parent.token, "tools/list", {})).toContain("parent_probe");

		await parentSession.leave();
		expect(fs.existsSync(bridgeMcpConfigDir())).toBe(false);
		expect(fs.existsSync(approvalHookScriptPath())).toBe(false);
		await expect(fetch(`http://127.0.0.1:${parent.port}/mcp`, { method: "POST" })).rejects.toThrow();
	});

	it("writes no add-dir MCP config carrying the listener token", async () => {
		const realm = ompRealm();
		endpoint(await realm.join(fakeSession("sid-parent", "main").port).attachBridge(surface("parent_probe", []), () => {}));
		endpoint(await realm.join(fakeSession("sid-child", "sub").port).attachBridge(surface("child_probe", []), () => {}));
		expect(fs.existsSync(path.join(bridgeMcpConfigDir(), ".agents", "mcp_config.json"))).toBe(false);
	});

	it("lists no tools on the listener token while several sessions stream", async () => {
		const events: string[] = [];
		const realm = ompRealm();
		const parent = fakeSession("sid-parent", "main");
		const child = fakeSession("sid-child", "sub");
		const { port, realmToken } = endpoint(
			await realm.join(parent.port).attachBridge(surface("parent_probe", []), (event) => events.push(event)),
		);
		endpoint(await realm.join(child.port).attachBridge(surface("child_probe", []), () => {}));

		child.state.active = true;
		expect(listedTools(await rpc(port, realmToken, "tools/list", {}))).toContain("child_probe");

		parent.state.active = true;
		expect(listedTools(await rpc(port, realmToken, "tools/list", {}))).toEqual([]);
		expect(events).toContain("list-tools-refused");
	});

	it("lists no tools on the listener token between turns when several sessions are attached", async () => {
		const realm = ompRealm();
		const { port, realmToken } = endpoint(
			await realm.join(fakeSession("sid-parent", "main").port).attachBridge(surface("parent_probe", []), () => {}),
		);
		endpoint(await realm.join(fakeSession("sid-child", "sub").port).attachBridge(surface("child_probe", []), () => {}));
		expect(listedTools(await rpc(port, realmToken, "tools/list", {}))).toEqual([]);
	});

	it("serves a lone session's catalog on the listener token between turns", async () => {
		const realm = ompRealm();
		const { port, realmToken } = endpoint(
			await realm.join(fakeSession("sid-parent", "main").port).attachBridge(surface("parent_probe", []), () => {}),
		);
		expect(listedTools(await rpc(port, realmToken, "tools/list", {}))).toContain("parent_probe");
	});

	it("serves listener-token calls from the one streaming session and refuses when two stream", async () => {
		const calls: string[] = [];
		const realm = ompRealm();
		const parent = fakeSession("sid-parent", "main");
		const child = fakeSession("sid-child", "sub");
		const { port, realmToken } = endpoint(await realm.join(parent.port).attachBridge(surface("parent_probe", calls), () => {}));
		endpoint(await realm.join(child.port).attachBridge(surface("child_probe", calls), () => {}));

		child.state.active = true;
		await rpc(port, realmToken, "tools/call", { name: "echo", arguments: {} });
		expect(calls).toEqual(["child_probe:echo"]);

		parent.state.active = true;
		expect(await rpc(port, realmToken, "tools/call", { name: "echo", arguments: {} })).toContain(
			"several antigravity sessions are streaming",
		);
		expect(calls).toEqual(["child_probe:echo"]);
	});

	it("sends a listener-token approval to the session that owns its conversation, else denies", async () => {
		const calls: string[] = [];
		const realm = ompRealm();
		const parent = fakeSession("sid-parent", "main");
		const child = fakeSession("sid-child", "sub");
		const { port, realmToken } = endpoint(await realm.join(parent.port).attachBridge(surface("parent_probe", calls), () => {}));
		endpoint(await realm.join(child.port).attachBridge(surface("child_probe", calls), () => {}));
		Object.assign(parent.state, { active: true, conversation: "conv-parent" });
		Object.assign(child.state, { active: true, conversation: "conv-child" });

		const owned = await postApproval(port, realmToken, "conv-child");
		expect(calls).toEqual([`child_probe:approval:${owned}`]);

		const orphan = await postApproval(port, realmToken, "conv-unknown");
		const decision: unknown = await fetch(`http://127.0.0.1:${port}/approval/${orphan}`, {
			headers: { [TOKEN_HEADER]: realmToken },
		}).then((r) => r.json());
		expect(decision).toMatchObject({ decision: "deny", reason: expect.stringContaining("several antigravity sessions are streaming") });
	});

	it("isolates per-member codemode denial policy across prewarmed sessions and clears it on departure", async () => {
		const calls: string[] = [];
		const realm = ompRealm();
		const prewarmed = fakeSession("sid-prewarm", "main");
		const active = fakeSession("sid-other", "sub");
		const prewarmSession = realm.join(prewarmed.port);
		const activeSession = realm.join(active.port);
		const { port, realmToken } = endpoint(await prewarmSession.attachBridge(surface("prewarm_probe", calls), () => {}));
		endpoint(await activeSession.attachBridge(surface("active_probe", calls), () => {}));

		// Prewarmed session latches codemode deny (with codemode active) while idle.
		const policy = activeCodemodePolicy(["codemode", "read", "write", "edit", "bash"]);
		expect(policy).not.toBeNull();
		prewarmSession.setCodemodeNativePolicy?.(policy);

		// Another session without codemode policy is streaming: its approval must NOT be policy-denied.
		Object.assign(active.state, { active: true, conversation: "conv-other" });
		const otherTicket = await postApproval(port, realmToken, "conv-other");
		expect(calls).toEqual([`active_probe:approval:${otherTicket}`]);

		// When the codemode session itself streams, its own covered native call IS short-circuited.
		Object.assign(prewarmed.state, { active: true, conversation: "conv-prewarm" });
		const ownRes = await fetch(`http://127.0.0.1:${port}/approval`, {
			method: "POST",
			headers: { "content-type": "application/json", [TOKEN_HEADER]: realmToken },
			body: JSON.stringify({ toolCall: { name: "run_command", args: { CommandLine: "ls" } }, conversationId: "conv-prewarm" }),
		});
		expect(await ownRes.json()).toMatchObject({ decision: "deny" });
		expect(calls).toHaveLength(1);

		// After the codemode session leaves (reload/shutdown), a fresh session without codemode is never denied.
		await prewarmSession.leave();
		const reloaded = fakeSession("sid-reloaded", "main");
		const reloadedSession = realm.join(reloaded.port);
		endpoint(await reloadedSession.attachBridge(surface("reloaded_probe", calls), () => {}));
		Object.assign(reloaded.state, { active: true, conversation: "conv-reloaded" });
		const reloadedTicket = await postApproval(port, realmToken, "conv-reloaded");
		expect(calls).toContain(`reloaded_probe:approval:${reloadedTicket}`);
		await reloadedSession.leave();
		await activeSession.leave();
	});

	it("handles a pre-reload global realm whose sessions lack setCodemodeNativePolicy without throwing or leaking global codemode policy", async () => {
		const home = path.join(tmp, "home");
		const agentDir = path.join(tmp, "agent");
		const ws = path.join(tmp, "ws");
		const shim = path.join(tmp, "agy-legacy-shim");
		fs.mkdirSync(path.join(agentDir, "antigravity-bridge"), { recursive: true });
		fs.mkdirSync(home, { recursive: true });
		fs.mkdirSync(ws, { recursive: true });
		fs.writeFileSync(
			path.join(agentDir, "antigravity-bridge", "config.json"),
			JSON.stringify({ engine: "acp", bridgeTools: "codemode", codemodeNativeTools: "deny", approvals: { gateMode: "off" } }),
		);
		fs.writeFileSync(
			shim,
			[
				"#!/bin/sh",
				'if [ "$1" = "--version" ]; then echo "1.6.7"; exit 0; fi',
				"exit 1",
				"",
			].join("\n"),
			{ mode: 0o755 },
		);
		// Wrap join() to omit setCodemodeNativePolicy, matching a previous release's in-memory realm.
		const realRealm = ompRealm();
		const origJoin = realRealm.join.bind(realRealm);
		const joinSpy = vi.spyOn(realRealm, "join").mockImplementation((port) => {
			const session = origJoin(port);
			return {
				attachSideReads: session.attachSideReads,
				attachBridge: session.attachBridge,
				claim: session.claim,
				leave: session.leave,
			};
		});
		const legacyGlobalSpy = vi.spyOn(realRealm, "setCodemodeNativePolicy");
		const homedirSpy = vi.spyOn(os, "homedir").mockReturnValue(home);
		const prevBin = process.env.AGY_BIN;
		const prevEngine = process.env.AGY_ENGINE;
		process.env.AGY_BIN = shim;
		process.env.AGY_ENGINE = "acp";
		__setHostForTests("omp");
		const handlers = new Map<string, Array<(event: unknown, ctx: unknown) => Promise<void> | void>>();
		const pi = new Proxy(
			{
				pi: {},
				registerProvider: () => {},
				registerTool: () => {},
				registerCommand: () => {},
				registerMessageRenderer: () => {},
				getAllTools: () => [],
				getActiveTools: () => ["codemode", "read", "write", "edit", "bash"],
				getCommands: () => [],
				on: (name: string, fn: (event: unknown, ctx: unknown) => Promise<void> | void) => {
					const list = handlers.get(name) ?? [];
					list.push(fn);
					handlers.set(name, list);
				},
			},
			{
				get(target, prop, receiver) {
					if (prop in target) return Reflect.get(target, prop, receiver);
					return () => {};
				},
			},
		) as unknown as ExtensionAPI;
		try {
			await extensionFactory(pi);
			for (const fn of handlers.get("session_start") ?? []) {
				await fn({}, {
					cwd: ws,
					hasUI: false,
					model: { provider: "antigravity" },
					isProjectTrusted: () => false,
					getSystemPrompt: () => "",
					sessionManager: { getSessionId: () => "sid-legacy", getEntries: () => [] },
				});
			}
			// Allow deferred prewarm to attempt staging hooks under codemode deny.
			await new Promise((r) => setTimeout(r, 80));
			expect(legacyGlobalSpy).not.toHaveBeenCalled();
			expect(realRealm.codemodeNativePolicy()).toBeNull();
		} finally {
			for (const fn of handlers.get("session_shutdown") ?? []) await fn({}, { cwd: ws, hasUI: false });
			legacyGlobalSpy.mockRestore();
			joinSpy.mockRestore();
			homedirSpy.mockRestore();
			if (prevBin === undefined) delete process.env.AGY_BIN;
			else process.env.AGY_BIN = prevBin;
			if (prevEngine === undefined) delete process.env.AGY_ENGINE;
			else process.env.AGY_ENGINE = prevEngine;
		}
	});
});

describe("per-realm names", () => {
	it("tags per-pid paths with the thread id inside a worker realm", () => {
		expect(pidTag()).toBe(String(process.pid));
		__setThreadForTests({ isMainThread: false, threadId: 3 });
		expect(pidTag()).toBe(`${process.pid}-t3`);
		expect(path.basename(bridgeMcpConfigDir())).toBe(`agy-mcp-${process.pid}-t3`);
		expect(path.basename(approvalHookScriptPath())).toBe(`approval-hook-${process.pid}-t3.js`);
	});

	it("sweeps a dead process's realm dirs, worker-tagged ones included, and keeps this process's", () => {
		const base = path.join(tmp, "bridge");
		for (const name of ["agy-mcp-4194001", "agy-mcp-4194001-t2", `agy-mcp-${process.pid}-t2`]) {
			fs.mkdirSync(path.join(base, name), { recursive: true });
		}
		sweepStaleBridgeDirs(base, (pid) => pid === process.pid);
		expect(fs.readdirSync(base)).toEqual([`agy-mcp-${process.pid}-t2`]);
	});

	it("attributes a worker-tagged legacy gate group to its process", () => {
		const ws = path.join(tmp, "ws");
		fs.mkdirSync(path.join(ws, ".agents"), { recursive: true });
		const group = (script: string) => ({ PreToolUse: [{ hooks: [{ type: "command", command: `node ${script}` }] }] });
		const hooks = path.join(ws, ".agents", "hooks.json");
		fs.writeFileSync(
			hooks,
			JSON.stringify({
				"pi-bridge-gate-4194001-t2": group("/x/approval-hook-4194001-t2.js"),
				"pi-bridge-gate-1-t2": group("/x/approval-hook-1-t2.js"),
			}),
		);
		expect(sweepWorkspaceGateGroups(ws)).toBe(1);
		expect(Object.keys(JSON.parse(fs.readFileSync(hooks, "utf8")))).toEqual(["pi-bridge-gate-1-t2"]);
	});
});

describe("sessionKindOf", () => {
	it("treats a context without ctx.agent (pi) as the main session", () => {
		expect(sessionKindOf({ hasUI: true })).toBe("main");
		expect(sessionKindOf({ agent: { kind: "main" } })).toBe("main");
		expect(sessionKindOf({ agent: { kind: "sub" } })).toBe("sub");
	});
});

describe("createOmpOneshots", () => {
	it("forwards foreign route metadata to the ACP fallback on ephemeral nested calls", async () => {
		__setHostForTests("omp");
		const routes: Array<BridgeRoute | undefined> = [];
		const fallback: BridgeStreamSimple = (_m, _c, _o, route) => {
			routes.push(route);
			return createAssistantMessageEventStream();
		};
		const oneshots = createOmpOneshots(true, fallback, {
			engine: "acp",
			bin: "agy",
			leanAgent: false,
			attachSideReads: () => undefined,
			tools: () => [],
			entries: [],
			store: new SessionStore(),
			log: () => {},
		});
		expect(oneshots).toBeDefined();
		const realm = ompRealm();
		const session = realm.join({
			kind: "main",
			sessionId: () => "sid-parent",
			streamSimple: fallback,
			oneshot: oneshots!.streamSimple,
			hasActiveTurn: () => true,
			conversationId: () => "conv-parent",
		});
		try {
			realm.streamSimple(model, context, { cacheRetention: "none", sessionId: "sid-foreign" });
			realm.streamSimple(model, context, { cacheRetention: "none" });
			realm.streamSimple(model, context, { cacheRetention: "none", sessionId: "sid-parent" });
			expect(routes).toEqual([{ foreign: true }, { foreign: true }, { foreign: false }]);
		} finally {
			await oneshots!.close();
			await session.leave();
		}
	});

	it("routes foreign nested completions on stream-json to fallback while a parent turn is parked", async () => {
		__setHostForTests("omp");
		const fallbackRoutes: Array<BridgeRoute | undefined> = [];
		const fallback: BridgeStreamSimple = (_m, _c, _o, route) => {
			fallbackRoutes.push(route);
			return createAssistantMessageEventStream();
		};
		let parked = true;
		const oneshots = createOmpOneshots(true, fallback, {
			engine: "stream-json",
			bin: "agy",
			leanAgent: false,
			attachSideReads: () => undefined,
			tools: () => [],
			entries: [],
			store: new SessionStore(),
			log: () => {},
			hasPendingPark: () => parked,
		});
		expect(oneshots).toBeDefined();
		const realm = ompRealm();
		const session = realm.join({
			kind: "main",
			sessionId: () => "sid-parent",
			streamSimple: fallback,
			oneshot: oneshots!.streamSimple,
			hasActiveTurn: () => parked,
			conversationId: () => "conv-parent",
		});
		try {
			realm.streamSimple(model, context, { cacheRetention: "none", sessionId: "sid-foreign" });
			realm.streamSimple(model, context, { cacheRetention: "none" });
			expect(fallbackRoutes).toEqual([{ foreign: true }, { foreign: true }]);
			// Unparked foreign and same-session ephemeral calls stay on OneshotDriver, not fallback.
			parked = false;
			const aborted = AbortSignal.abort();
			realm.streamSimple(model, context, { cacheRetention: "none", sessionId: "sid-foreign", signal: aborted });
			realm.streamSimple(model, context, { cacheRetention: "none", sessionId: "sid-parent", signal: aborted });
			expect(fallbackRoutes).toEqual([{ foreign: true }, { foreign: true }]);
		} finally {
			await oneshots!.close();
			await session.leave();
		}
	});
});

describe("OMP worker-realm ACP prewarm guard", () => {
	it("skips session_start ACP prewarm in OMP worker-thread subagent realms", async () => {
		const home = path.join(tmp, "home");
		const agentDir = path.join(tmp, "agent");
		const ws = path.join(tmp, "ws");
		const spawnLog = path.join(tmp, "agy-spawns.log");
		const shim = path.join(tmp, "agy-shim");
		fs.mkdirSync(path.join(agentDir, "antigravity-bridge"), { recursive: true });
		fs.mkdirSync(home, { recursive: true });
		fs.mkdirSync(ws, { recursive: true });
		fs.writeFileSync(
			path.join(agentDir, "antigravity-bridge", "config.json"),
			JSON.stringify({ engine: "acp", bridgeTools: "none", approvals: { gateMode: "off" } }),
		);
		fs.writeFileSync(
			shim,
			[
				"#!/bin/sh",
				`echo "$@" >> "${spawnLog}"`,
				'if [ "$1" = "--version" ]; then echo "1.6.7"; exit 0; fi',
				"exit 1",
				"",
			].join("\n"),
			{ mode: 0o755 },
		);
		const homedirSpy = vi.spyOn(os, "homedir").mockReturnValue(home);
		const prevBin = process.env.AGY_BIN;
		const prevEngine = process.env.AGY_ENGINE;
		process.env.AGY_BIN = shim;
		process.env.AGY_ENGINE = "acp";
		__setHostForTests("omp");
		__setThreadForTests({ isMainThread: false, threadId: 7 });
		const handlers = new Map<string, Array<(event: unknown, ctx: unknown) => Promise<void> | void>>();
		const pi = new Proxy(
			{
				pi: {},
				registerProvider: () => {},
				registerTool: () => {},
				registerCommand: () => {},
				registerMessageRenderer: () => {},
				getAllTools: () => [],
				getActiveTools: () => [],
				getCommands: () => [],
				on: (name: string, fn: (event: unknown, ctx: unknown) => Promise<void> | void) => {
					const list = handlers.get(name) ?? [];
					list.push(fn);
					handlers.set(name, list);
				},
			},
			{
				get(target, prop, receiver) {
					if (prop in target) return Reflect.get(target, prop, receiver);
					return () => {};
				},
			},
		) as unknown as ExtensionAPI;
		try {
			await extensionFactory(pi);
			const prewarmStartLines = fs.existsSync(spawnLog) ? fs.readFileSync(spawnLog, "utf8").split("\n").filter(Boolean) : [];
			for (const fn of handlers.get("session_start") ?? []) {
				await fn({}, { cwd: ws, hasUI: false, model: { provider: "antigravity" }, sessionManager: { getSessionId: () => "sid-worker", getEntries: () => [] } });
			}
			await new Promise((r) => setTimeout(r, 50));
			const afterLines = fs.existsSync(spawnLog) ? fs.readFileSync(spawnLog, "utf8").split("\n").filter(Boolean) : [];
			const acpSpawns = afterLines.slice(prewarmStartLines.length).filter((line) => line.startsWith("acp"));
			expect(acpSpawns).toEqual([]);
		} finally {
			for (const fn of handlers.get("session_shutdown") ?? []) await fn({}, { cwd: ws, hasUI: false });
			homedirSpy.mockRestore();
			if (prevBin === undefined) delete process.env.AGY_BIN;
			else process.env.AGY_BIN = prevBin;
			if (prevEngine === undefined) delete process.env.AGY_ENGINE;
			else process.env.AGY_ENGINE = prevEngine;
		}
	});
});

describe("OMP worker subagent and legacy continuation routing with pending parks", () => {
	function makeFakeDriver(reply: string) {
		const runCalls: DriverTurnRequest[] = [];
		let reentryCalls = 0;
		let liveHandle: TurnHandle | null = null;
		let finishLive!: () => void;
		const driver: TurnDriver = {
			get state() {
				return liveHandle ? "running" : "idle";
			},
			get activeHandle() {
				return liveHandle;
			},
			onTurnEnd: undefined,
			async run(req) {
				runCalls.push(req);
				let emitted = false;
				const outcome: TurnOutcome = {
					status: "OK",
					conversationId: req.conversationId ?? `conv-${runCalls.length}`,
					response: reply,
					finished: true,
					aborted: false,
				};
				return {
					id: `turn-${runCalls.length}`,
					async next() {
						if (emitted) return null;
						emitted = true;
						return { type: "text", delta: reply };
					},
					pushExternal() {},
					outcome: Promise.resolve(outcome),
				};
			},
			reentry() {
				reentryCalls += 1;
				return liveHandle;
			},
			kickIdle() {},
			snapshot(): DriverSnapshot {
				return {
					state: liveHandle ? "running" : "idle",
					stats: { spawns: 1, turns: runCalls.length, reused: 0, recycles: 0, recycleReasons: {} },
					lifecycle: [],
				};
			},
			async close() {},
		};
		const installLive = () => {
			let done = false;
			let emitted = false;
			let wake: (() => void) | undefined;
			const outcome = new Promise<TurnOutcome>((resolve) => {
				finishLive = () => {
					done = true;
					liveHandle = null;
					wake?.();
					resolve({ status: "OK", conversationId: "conv-parent", response: reply, finished: true, aborted: false });
				};
			});
			liveHandle = {
				id: "live-parent",
				async next() {
					if (!done) await new Promise<void>((r) => { wake = r; });
					if (!emitted) {
						emitted = true;
						return { type: "text", delta: reply };
					}
					return null;
				},
				pushExternal() {},
				outcome,
			};
		};
		return { driver, runCalls, getReentryCalls: () => reentryCalls, installLive, finishLive: () => finishLive() };
	}

	async function drainStream(stream: ReturnType<ReturnType<typeof createStreamSimple>>) {
		for await (const ev of stream) {
			if (ev.type === "done") return ev.message;
			if (ev.type === "error") return ev.error;
		}
		throw new Error("stream ended without terminal event");
	}

	it("does not mistake a tool-bearing OMP worker subagent for a nested completion while parent holds a live pending park", async () => {
		__setHostForTests("omp");
		const fake = makeFakeDriver("worker reply");
		fake.installLive();
		const roundTrips = new ToolRoundTrips(fake.driver);
		const ac = new AbortController();
		const park = roundTrips.onToolCall("park-1", "wait", {}, ac.signal);
		park.catch(() => {});
		expect(roundTrips.pendingIds).toEqual(["park-1"]);

		// Model FIFO serialization: driver.run() waits until the live parent handle settles.
		let parentReleased!: () => void;
		const parentGate = new Promise<void>((r) => {
			parentReleased = r;
		});
		const baseRun = fake.driver.run.bind(fake.driver);
		fake.driver.run = async (req) => {
			if (fake.driver.activeHandle) await parentGate;
			return baseRun(req);
		};

		let isolatedCreated = 0;
		const streamSimple = createStreamSimple({
			entries: [{ id: "gemini-flash", full: "gemini-flash" }],
			store: new SessionStore(path.join(tmp, "sessions.json")),
			driver: fake.driver,
			acpDriver: fake.driver,
			engine: "acp",
			roundTrips,
			createIsolatedDriver: () => {
				isolatedCreated += 1;
				return fake.driver;
			},
		});
		const workerContext = normalizeContext({
			messages: [{ role: "user", content: "inspect the diff", timestamp: 0 }],
			tools: [{ name: "read", description: "read", parameters: { type: "object", properties: {} } as never }],
		});
		const workerPending = drainStream(
			streamSimple(
				model,
				workerContext,
				{ cwd: tmp, sessionId: "sid-worker-subagent", getToolContext: () => ({}) } as never,
				{ foreign: true },
			),
		);
		// Worker is queued behind the live parent, NOT rejected with nested-completion-tools-unsupported.
		await Promise.resolve();
		await Promise.resolve();
		expect(isolatedCreated).toBe(0);
		expect(roundTrips.pendingIds).toEqual(["park-1"]);

		// Parent yields the driver (e.g. after escalation/handoff); worker runs on the main driver.
		fake.finishLive();
		parentReleased();
		const msg = await workerPending;
		expect(msg.stopReason).toBe("stop");
		expect(isolatedCreated).toBe(0);
		expect(fake.runCalls).toHaveLength(1);
		expect(roundTrips.pendingIds).toEqual(["park-1"]);
		ac.abort();
	});

	it("lets a legacy no-sessionId toolResult continuation re-enter under OMP while explicit ephemeral calls never consume parks", async () => {
		__setHostForTests("omp");
		const fake = makeFakeDriver("parent continued");
		fake.installLive();
		const roundTrips = new ToolRoundTrips(fake.driver);
		const ac = new AbortController();
		const park = roundTrips.onToolCall("park-legacy", "bash", {}, ac.signal);
		park.catch(() => {});
		const streamSimple = createStreamSimple({
			entries: [{ id: "gemini-flash", full: "gemini-flash" }],
			store: new SessionStore(path.join(tmp, "sessions.json")),
			driver: fake.driver,
			acpDriver: fake.driver,
			engine: "acp",
			roundTrips,
			createIsolatedDriver: () => fake.driver,
		});
		const toolResultContext = normalizeContext({
			messages: [
				{
					role: "toolResult",
					toolCallId: "park-legacy",
					toolName: "bash",
					content: [{ type: "text", text: "ok" }],
					isError: false,
					timestamp: 0,
				},
			],
		});
		// Explicit disableContinuation stays ephemeral and does NOT resolve the park
		// (fails with no user message instead of re-entering the parked turn).
		const warmup = await drainStream(
			streamSimple(model, toolResultContext, { cwd: tmp, disableContinuation: true } as never),
		);
		expect(warmup.stopReason).toBe("error");
		expect(roundTrips.pendingIds).toEqual(["park-legacy"]);
		expect(fake.getReentryCalls()).toBe(0);

		// Same-sessionId OMP summary (no tools, no getToolContext, carries sessionId) stays ephemeral and never consumes the park.
		const summary = await drainStream(
			streamSimple(model, toolResultContext, { cwd: tmp, sessionId: "sid-parent" } as never),
		);
		expect(summary.stopReason).toBe("error");
		expect(roundTrips.pendingIds).toEqual(["park-legacy"]);
		expect(fake.getReentryCalls()).toBe(0);

		// Legacy no-sessionId continuation (no tools, no getToolContext, no explicit ephemeral flag) re-enters.
		const pending = drainStream(streamSimple(model, toolResultContext, { cwd: tmp } as never, { foreign: true }));
		setTimeout(() => fake.finishLive(), 10);
		const continued = await pending;
		ac.abort();
		expect(continued.stopReason).toBe("stop");
		expect(fake.getReentryCalls()).toBe(1);
	});
});
