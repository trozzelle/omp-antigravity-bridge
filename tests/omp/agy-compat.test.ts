import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, test } from "vitest";
import { normalizeContext, type Api, type Model, type SimpleStreamOptions } from "@earendil-works/pi-ai";
import http from "node:http";
import { spawn } from "node:child_process";
import { mapNativeToShadow } from "../../src/approval-gate.js";
import { hookScriptSource } from "../../src/approval-hook.js";
import { AcpConnection } from "../../src/acp/connection.js";
import type { DriverTurnRequest, StreamDriver, TurnOutcome } from "../../src/driver.js";
import { ompApprovalToolCall } from "../../src/omp/approval-tool.js";
import {
	SYSTEM_PROMPT_PREAMBLE,
	SYSTEM_PROMPT_UPDATE_PREAMBLE,
	TOOL_PRIORITY_NOTE,
	ToolRoundTrips,
	buildFullPrompt,
	createStreamSimple,
	hashSysPrompt,
	planSystemPrompt,
} from "../../src/provider.js";
import { SessionStore } from "../../src/sessions.js";
describe("agy 1.5.22+ edit_file multi-edit approval mapping", () => {
	test("maps edit_file Edits arrays (including deletion hunks) onto shadow edit entries", () => {
		const mapped = mapNativeToShadow("edit_file", {
			Path: "/w/app.ts",
			Edits: [
				{ Target: "const a = 1;", Replacement: "const a = 2;" },
				{ Target: "console.log(a);\n", Replacement: "" },
			],
		});
		assert.deepEqual(mapped, {
			shadow: "edit",
			input: {
				path: "/w/app.ts",
				edits: [
					{ oldText: "const a = 1;", newText: "const a = 2;" },
					{ oldText: "console.log(a);\n", newText: "" },
				],
			},
		});

		const ompCall = ompApprovalToolCall("edit_file", mapped!.input, "ticket-1");
		assert.deepEqual(ompCall.args.edits, mapped!.input.edits);
	});

	test("fails closed when edit_file Edits is empty, null alone, malformed, or carries no change text", () => {
		assert.equal(mapNativeToShadow("edit_file", { Path: "/w/app.ts", Edits: [] }), null);
		assert.equal(mapNativeToShadow("edit_file", { Path: "/w/app.ts", Edits: null }), null);
		assert.equal(mapNativeToShadow("edit_file", { Path: "/w/app.ts", Edits: [{}, "junk"] }), null);
		assert.equal(mapNativeToShadow("edit_file", { Path: "/w/app.ts", Edits: "not-an-array" }), null);
	});

	test("keeps single-edit edit_file mapping when Edits is absent or explicitly null", () => {
		assert.deepEqual(
			mapNativeToShadow("edit_file", { Path: "/w/app.ts", Target: "old", Replacement: "new" }),
			{ shadow: "edit", input: { path: "/w/app.ts", edits: [{ oldText: "old", newText: "new" }] } },
		);
		assert.deepEqual(
			mapNativeToShadow("edit_file", { Path: "/w/app.ts", Target: "old", Replacement: "new", Edits: null }),
			{ shadow: "edit", input: { path: "/w/app.ts", edits: [{ oldText: "old", newText: "new" }] } },
		);
	});
});

const testModel: Model<Api> = {
	id: "gemini-flash",
	name: "Gemini Flash",
	api: "agy-bridge" as Api,
	provider: "antigravity",
	baseUrl: "agy-bridge://antigravity",
	reasoning: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 1_000_000,
	maxTokens: 65_536,
};

async function runStreamTurn(
	streamSimple: ReturnType<typeof createStreamSimple>,
	cwd: string,
	prompt: string,
): Promise<{ type: string; message?: string }> {
	const stream = streamSimple(
		testModel,
		normalizeContext({ messages: [{ role: "user", content: prompt, timestamp: Date.now() }] }),
		{ cwd } as unknown as SimpleStreamOptions,
	);
	let last: { type: string; message?: string } = { type: "none" };
	for await (const ev of stream) {
		if (ev.type === "done" || ev.type === "error") {
			const evt = ev as { message?: { errorMessage?: string }; error?: { errorMessage?: string } };
			last = { type: ev.type, message: (evt.error ?? evt.message)?.errorMessage };
		}
	}
	return last;
}

describe("agy 1.5.20+ stream-json missing conversation recovery", () => {
	test("clears stale binding on conversation-not-found error so the next turn starts fresh", async () => {
		const scripted: TurnOutcome[] = [
			{
				status: "OK",
				response: "ok",
				finished: true,
				aborted: false,
				conversationId: "conv-stale",
				modelOutputSeen: true,
				sawResult: true,
			},
			{
				status: "ERROR",
				response: "",
				error: 'conversation "conv-stale" not found',
				finished: true,
				aborted: false,
				conversationId: "conv-stale",
				modelOutputSeen: false,
				sawResult: true,
			},
			{
				status: "OK",
				response: "recovered",
				finished: true,
				aborted: false,
				conversationId: "conv-fresh",
				modelOutputSeen: true,
				sawResult: true,
			},
		];
		let idx = 0;
		const seen: DriverTurnRequest[] = [];
		const driver = {
			run: async (opts: DriverTurnRequest) => {
				seen.push(opts);
				const outcome = scripted[Math.min(idx++, scripted.length - 1)];
				return {
					id: `turn-${idx}`,
					outcome: Promise.resolve(outcome),
					next: async () => null,
					pushExternal: () => {},
				};
			},
		} as unknown as StreamDriver;
		const logged: Array<{ event: string; data: unknown }> = [];
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-compat-"));
		try {
			const store = new SessionStore(path.join(dir, "sessions.json"));
			const streamSimple = createStreamSimple({
				entries: [{ id: "gemini-flash", full: "gemini-3.6-flash" }],
				store,
				driver,
				roundTrips: new ToolRoundTrips(driver),
				log: (event, data) => logged.push({ event, data }),
			});
			const t1 = await runStreamTurn(streamSimple, dir, "one");
			assert.equal(t1.type, "done");
			const t2 = await runStreamTurn(streamSimple, dir, "two");
			assert.equal(t2.type, "error");
			assert.match(t2.message ?? "", /fresh conversation/);
			assert.equal(seen[1]?.conversationId, "conv-stale");
			const t3 = await runStreamTurn(streamSimple, dir, "three");
			assert.equal(t3.type, "done");
			assert.equal(seen[2]?.conversationId ?? null, null);
			assert.ok(
				logged.some(
					(e) =>
						e.event === "turn-error" &&
						(e.data as { reason?: string; conversation?: string })?.reason === "conversation-not-found" &&
						(e.data as { conversation?: string })?.conversation === "conv-stale",
				),
			);
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	test("clears stale binding on stderr-only non-zero exit (conversationId undefined, sawResult false)", async () => {
		const scripted: TurnOutcome[] = [
			{
				status: "OK",
				response: "ok",
				finished: true,
				aborted: false,
				conversationId: "conv-stderr",
				modelOutputSeen: true,
				sawResult: true,
			},
			{
				status: "ERROR",
				response: "",
				error: 'error: conversation "conv-stderr" not found',
				finished: true,
				aborted: false,
				conversationId: undefined,
				modelOutputSeen: false,
				sawResult: false,
			},
			{
				status: "OK",
				response: "recovered",
				finished: true,
				aborted: false,
				conversationId: "conv-fresh",
				modelOutputSeen: true,
				sawResult: true,
			},
		];
		let idx = 0;
		const seen: DriverTurnRequest[] = [];
		const logged: Array<{ event: string; data: unknown }> = [];
		const driver = {
			run: async (opts: DriverTurnRequest) => {
				seen.push(opts);
				const outcome = scripted[Math.min(idx++, scripted.length - 1)];
				return {
					id: `turn-${idx}`,
					outcome: Promise.resolve(outcome),
					next: async () => null,
					pushExternal: () => {},
				};
			},
		} as unknown as StreamDriver;
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-compat-"));
		try {
			const store = new SessionStore(path.join(dir, "sessions.json"));
			const streamSimple = createStreamSimple({
				entries: [{ id: "gemini-flash", full: "gemini-3.6-flash" }],
				store,
				driver,
				roundTrips: new ToolRoundTrips(driver),
				log: (event, data) => logged.push({ event, data }),
			});
			await runStreamTurn(streamSimple, dir, "one");
			const t2 = await runStreamTurn(streamSimple, dir, "two");
			assert.equal(t2.type, "error");
			assert.match(t2.message ?? "", /fresh conversation/);
			await runStreamTurn(streamSimple, dir, "three");
			assert.equal(seen[2]?.conversationId ?? null, null);
			assert.ok(
				logged.some(
					(e) =>
						e.event === "turn-error" &&
						(e.data as { reason?: string; conversation?: string })?.reason === "conversation-not-found" &&
						(e.data as { conversation?: string })?.conversation === "conv-stderr",
				),
			);
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	test("keeps binding when model output was seen before an error mentioning conversation not found", async () => {
		const scripted: TurnOutcome[] = [
			{
				status: "OK",
				response: "ok",
				finished: true,
				aborted: false,
				conversationId: "conv-live",
				modelOutputSeen: true,
				sawResult: true,
			},
			{
				status: "ERROR",
				response: "partial",
				error: 'conversation "other" not found',
				finished: true,
				aborted: false,
				conversationId: "conv-live",
				modelOutputSeen: true,
				sawResult: true,
			},
			{
				status: "OK",
				response: "still bound",
				finished: true,
				aborted: false,
				conversationId: "conv-live",
				modelOutputSeen: true,
				sawResult: true,
			},
		];
		let idx = 0;
		const seen: DriverTurnRequest[] = [];
		const driver = {
			run: async (opts: DriverTurnRequest) => {
				seen.push(opts);
				const outcome = scripted[Math.min(idx++, scripted.length - 1)];
				return {
					id: `turn-${idx}`,
					outcome: Promise.resolve(outcome),
					next: async () => null,
					pushExternal: () => {},
				};
			},
		} as unknown as StreamDriver;
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-compat-"));
		try {
			const store = new SessionStore(path.join(dir, "sessions.json"));
			const streamSimple = createStreamSimple({
				entries: [{ id: "gemini-flash", full: "gemini-3.6-flash" }],
				store,
				driver,
				roundTrips: new ToolRoundTrips(driver),
			});
			await runStreamTurn(streamSimple, dir, "one");
			await runStreamTurn(streamSimple, dir, "two");
			await runStreamTurn(streamSimple, dir, "three");
			assert.equal(seen[2]?.conversationId, "conv-live");
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("upstream 1.21.0+ mid-session system prompt updates under OMP", () => {
	test("planSystemPrompt treats OMP reduced-to-empty prompt ('') as a valid baseline and update target", () => {
		const emptyHash = hashSysPrompt("");
		const fresh = planSystemPrompt({
			enabled: true,
			engineIsAcp: true,
			current: "",
			bound: false,
			storedHash: undefined,
			storedUpdates: undefined,
			plain: true,
		});
		assert.deepEqual(fresh, { ship: "fresh", capped: false, claimHash: emptyHash, claimUpdates: 0 });

		const unchanged = planSystemPrompt({
			enabled: true,
			engineIsAcp: true,
			current: "",
			bound: true,
			storedHash: emptyHash,
			storedUpdates: 0,
			plain: true,
		});
		assert.equal(unchanged.ship, null);

		const enteredPlan = planSystemPrompt({
			enabled: true,
			engineIsAcp: true,
			current: "Plan mode instructions",
			bound: true,
			storedHash: emptyHash,
			storedUpdates: 0,
			plain: true,
		});
		assert.equal(enteredPlan.ship, "update");
		assert.equal(enteredPlan.claimUpdates, 1);

		const leftPlan = planSystemPrompt({
			enabled: true,
			engineIsAcp: true,
			current: "",
			bound: true,
			storedHash: enteredPlan.claimHash,
			storedUpdates: 1,
			plain: true,
		});
		assert.equal(leftPlan.ship, "update");
		assert.equal(leftPlan.claimHash, emptyHash);
		assert.equal(leftPlan.claimUpdates, 2);
	});

	test("buildFullPrompt combines sendEmptySystemPrompt and sysPromptUpdate cleanly (including lean mode)", () => {
		const fresh = buildFullPrompt("", "", "hello", { sendEmptySystemPrompt: true });
		assert.ok(fresh.startsWith(SYSTEM_PROMPT_PREAMBLE));
		assert.ok(fresh.includes(TOOL_PRIORITY_NOTE));

		const updated = buildFullPrompt("", "", "hello", { sendEmptySystemPrompt: true, sysPromptUpdate: true });
		assert.ok(updated.startsWith(SYSTEM_PROMPT_UPDATE_PREAMBLE));
		assert.ok(updated.includes(TOOL_PRIORITY_NOTE));

		// Under lean mode (notes empty), a fresh empty prompt ships nothing,
		// while a mid-session update back to empty still supersedes prior rules
		// without quadruple newlines.
		assert.equal(buildFullPrompt("", "", "hello", { lean: true, sendEmptySystemPrompt: true }), "hello");
		const leanReset = buildFullPrompt("", "", "hello", { lean: true, sendEmptySystemPrompt: true, sysPromptUpdate: true });
		assert.equal(leanReset, `${SYSTEM_PROMPT_UPDATE_PREAMBLE}\n\n[END SYSTEM PROMPT]\n\n---\n\nhello`);
	});
});

describe("agy 1.5.25+ PreToolUse approval hook fail-closed contract", () => {
	test("wraps script execution in a top-level fail-closed catch and rejects unrecognized decisions", async () => {
		const server = http.createServer((req, res) => {
			if (req.method === "POST" && req.url === "/approval") {
				res.writeHead(200, { "content-type": "application/json" });
				res.end(JSON.stringify({ ticket: "t1" }));
				return;
			}
			if (req.method === "GET" && req.url === "/approval/t1") {
				res.writeHead(200, { "content-type": "application/json" });
				res.end(JSON.stringify({ status: "done", decision: "bogus" }));
				return;
			}
			res.writeHead(404).end();
		});
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		const { port } = server.address() as { port: number };
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-hook-compat-"));
		try {
			const scriptPath = path.join(dir, "hook.js");
			const src = hookScriptSource({ port, token: "tok", deadlineMs: 5_000 });
			assert.match(src, /catch\s*\{\s*console\.log\(JSON\.stringify\(\{\s*decision:\s*"deny",\s*reason:\s*"approval gate hook error"/);
			fs.writeFileSync(scriptPath, src, "utf8");
			const res = await new Promise<{ status: number | null; stdout: string }>((resolve, reject) => {
				const child = spawn(process.execPath, [scriptPath], { stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
				let stdout = "";
				child.stdout.setEncoding("utf8");
				child.stdout.on("data", (d: string) => (stdout += d));
				child.on("error", reject);
				child.on("close", (status) => resolve({ status, stdout }));
				child.stdin.end(JSON.stringify({ toolCall: { name: "run_command", args: { CommandLine: "echo hi" } } }));
			});
			assert.equal(res.status, 0);
			const parsed = JSON.parse(res.stdout.trim()) as { decision?: string; reason?: string };
			assert.equal(parsed.decision, "deny");
			assert.match(parsed.reason ?? "", /no decision/);
		} finally {
			server.close();
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("agy 1.5.26+ ACP eager MCP server opt-in", () => {
	const fakeServer = path.resolve(process.cwd(), "tests/helpers/fake-acp-server.mjs");

	function readLoggedRequests(logPath: string): Array<{ method?: string; params?: Record<string, unknown> }> {
		if (!fs.existsSync(logPath)) return [];
		return fs
			.readFileSync(logPath, "utf8")
			.split("\n")
			.filter(Boolean)
			.map((line) => JSON.parse(line) as { method?: string; params?: Record<string, unknown> });
	}

	test("sends _meta.antigravity.eagerMcpServers on session/new and session/load for default ACP sessions", async () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-eager-mcp-"));
		const logPath = path.join(dir, "acp.jsonl");
		const conn = new AcpConnection({
			cwd: dir,
			bin: process.execPath,
			binArgs: [fakeServer],
			extraEnv: { ACP_FAKE_SCENARIO: "happy", ACP_FAKE_LOG: logPath },
			log: () => {},
			onUpdate: () => {},
			onExit: () => {},
			mcpServers: () => [
				{ name: "pi-bridge", type: "http", url: "http://127.0.0.1:43210/mcp", headers: [] },
			],
		});
		try {
			await conn.start();
			const created = await conn.newSession(dir);
			await conn.loadSession(created.sessionId, dir);
			const reqs = readLoggedRequests(logPath);
			const newReq = reqs.find((r) => r.method === "session/new");
			const loadReq = reqs.find((r) => r.method === "session/load");
			assert.deepEqual(newReq?.params?._meta, { antigravity: { eagerMcpServers: ["pi-bridge"] } });
			assert.deepEqual(loadReq?.params?._meta, { antigravity: { eagerMcpServers: ["pi-bridge"] } });
		} finally {
			conn.kill();
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	test("omits _meta when leanAgent is enabled or mcpServers is empty", async () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-eager-mcp-omit-"));
		const leanLog = path.join(dir, "lean.jsonl");
		const emptyLog = path.join(dir, "empty.jsonl");
		const fakeGemini = path.join(dir, "gemini-home");
		fs.mkdirSync(path.join(fakeGemini, "config"), { recursive: true });
		fs.writeFileSync(path.join(fakeGemini, "config", "mcp_config.json"), '{"mcpServers":{}}');

		const leanConn = new AcpConnection({
			cwd: dir,
			bin: process.execPath,
			binArgs: [fakeServer],
			isolateHome: { geminiHome: fakeGemini, parentDir: dir },
			leanAgent: { name: "pi-bridge-lean", body: "lean body" },
			extraEnv: { ACP_FAKE_SCENARIO: "happy", ACP_FAKE_LOG: leanLog },
			log: () => {},
			onUpdate: () => {},
			onExit: () => {},
			mcpServers: () => [
				{ name: "pi-bridge", type: "http", url: "http://127.0.0.1:43210/mcp", headers: [] },
			],
		});
		const emptyConn = new AcpConnection({
			cwd: dir,
			bin: process.execPath,
			binArgs: [fakeServer],
			extraEnv: { ACP_FAKE_SCENARIO: "happy", ACP_FAKE_LOG: emptyLog },
			log: () => {},
			onUpdate: () => {},
			onExit: () => {},
			mcpServers: () => [],
		});
		try {
			await leanConn.start();
			const s1 = await leanConn.newSession(dir);
			await leanConn.loadSession(s1.sessionId, dir);
			for (const req of readLoggedRequests(leanLog).filter((r) => r.method === "session/new" || r.method === "session/load")) {
				assert.equal("_meta" in (req.params ?? {}), false);
			}

			await emptyConn.start();
			const s2 = await emptyConn.newSession(dir);
			await emptyConn.loadSession(s2.sessionId, dir);
			for (const req of readLoggedRequests(emptyLog).filter((r) => r.method === "session/new" || r.method === "session/load")) {
				assert.equal("_meta" in (req.params ?? {}), false);
			}
		} finally {
			leanConn.kill();
			emptyConn.kill();
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});
});
