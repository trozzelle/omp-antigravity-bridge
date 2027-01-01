import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { normalizeContext, type Api, type AssistantMessage, type Model, type SimpleStreamOptions } from "@earendil-works/pi-ai";
import type { DriverSnapshot, DriverTurnRequest, TurnDriver, TurnHandle, TurnOutcome } from "../../src/driver-types.ts";
import { createOmpOneshots } from "../../src/omp/extension.ts";
import { __setHostForTests } from "../../src/omp/host.ts";
import {
	forcedToolChoiceName,
	parseStructuredToolArgs,
	resolveOmpStructuredTool,
	structuredToolPromptNote,
} from "../../src/omp/structured-tool.ts";
import { createStreamSimple, ToolRoundTrips } from "../../src/provider.ts";
import { __resetRealmForTests, bridgeRealm } from "../../src/runtime.ts";
import { SessionStore } from "../../src/sessions.ts";
import { warnToastText } from "../../src/warn-toast.ts";

const model: Model<Api> = {
	id: "gemini-4-hydrogen",
	name: "Gemini 4 Hydrogen",
	api: "agy-bridge",
	provider: "antigravity",
	baseUrl: "agy-bridge://antigravity",
	reasoning: true,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 1_000_000,
	maxTokens: 65_536,
};

const RESPOND_TOOL = {
	name: "respond",
	description: "Install the widget spec for this job.",
	parameters: {
		type: "object",
		properties: {
			skip: { type: "string" },
			title: { type: "string" },
		},
	},
};

function makeFakeDriver(reply: string) {
	const runCalls: DriverTurnRequest[] = [];
	const closed: string[] = [];
	let liveHandle: TurnHandle | null = null;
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
				usage: { input_tokens: 120, output_tokens: 40, total_tokens: 160 },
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
		async close(reason) {
			closed.push(reason);
		},
	};
	const installLive = () => {
		liveHandle = {
			id: "live-parent",
			async next() {
				return null;
			},
			pushExternal() {},
			outcome: new Promise<TurnOutcome>(() => {}),
		};
	};
	return { driver, runCalls, closed, installLive };
}

async function drain(stream: ReturnType<ReturnType<typeof createStreamSimple>>): Promise<AssistantMessage> {
	for await (const ev of stream) {
		if (ev.type === "done") return ev.message;
		if (ev.type === "error") return ev.error;
	}
	throw new Error("stream ended without terminal event");
}

afterEach(async () => {
	__setHostForTests(undefined);
	await __resetRealmForTests();
});

describe("OMP forced single-tool structured output helpers", () => {
	it("extracts forced tool names across ToolChoice variants", () => {
		expect(forcedToolChoiceName({ type: "tool", name: "respond" })).toBe("respond");
		expect(forcedToolChoiceName({ type: "function", name: "respond" })).toBe("respond");
		expect(forcedToolChoiceName({ type: "function", function: { name: "respond" } })).toBe("respond");
		expect(forcedToolChoiceName("auto")).toBeUndefined();
		expect(forcedToolChoiceName("none")).toBeUndefined();
		expect(forcedToolChoiceName("required")).toBeUndefined();
		expect(forcedToolChoiceName({ type: "computer" })).toBeUndefined();
	});

	it("parses raw, fenced, and prose-wrapped JSON objects and rejects non-objects", () => {
		expect(parseStructuredToolArgs('{"skip":"no numeric metric"}')).toEqual({ skip: "no numeric metric" });
		expect(parseStructuredToolArgs('```json\n{"title":"rsync-git","rules":[]}\n```')).toEqual({
			title: "rsync-git",
			rules: [],
		});
		expect(parseStructuredToolArgs('Here is the spec:\n{"title":"a {b} c"}\nDone.')).toEqual({
			title: "a {b} c",
		});
		expect(parseStructuredToolArgs("[1, 2, 3]")).toBeNull();
		expect(parseStructuredToolArgs('"just a string"')).toBeNull();
		expect(parseStructuredToolArgs("no json here")).toBeNull();
	});

	it("resolves only OMP foreign non-agent-loop single-tool forced requests", () => {
		const ctx = normalizeContext({
			messages: [{ role: "user", content: "author widget", timestamp: 0 }],
			tools: [RESPOND_TOOL as never],
		});
		__setHostForTests("pi");
		expect(resolveOmpStructuredTool(ctx, { toolChoice: { type: "tool", name: "respond" } }, { foreign: true })).toBeUndefined();

		__setHostForTests("omp");
		expect(resolveOmpStructuredTool(ctx, { toolChoice: { type: "tool", name: "respond" } }, { foreign: true })).toEqual(RESPOND_TOOL);
		expect(resolveOmpStructuredTool(ctx, { toolChoice: { type: "tool", name: "respond" } }, { foreign: false })).toBeUndefined();
		expect(resolveOmpStructuredTool(ctx, { toolChoice: "auto" }, { foreign: true })).toBeUndefined();
		expect(
			resolveOmpStructuredTool(
				ctx,
				{ toolChoice: { type: "tool", name: "respond" }, getToolContext: () => ({}) },
				{ foreign: true },
			),
		).toBeUndefined();
		expect(
			resolveOmpStructuredTool(
				normalizeContext({
					messages: [{ role: "user", content: "hi", timestamp: 0 }],
					tools: [RESPOND_TOOL as never, { name: "other", description: "x", parameters: {} } as never],
				}),
				{ toolChoice: { type: "tool", name: "respond" } },
				{ foreign: true },
			),
		).toBeUndefined();
	});

	it("builds a concise prompt note carrying the tool name and schema", () => {
		const note = structuredToolPromptNote(RESPOND_TOOL);
		expect(note).toContain('tool "respond"');
		expect(note).toContain('"skip"');
		expect(note).toContain("JSON Schema:");
	});
});

describe("isolated structured-tool execution in provider", () => {
	it("runs OMP job_widget forced respond tool on the sealed isolated driver while parent is parked and emits a toolCall", async () => {
		__setHostForTests("omp");
		const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "omp-structured-"));
		const parent = makeFakeDriver("parent");
		parent.installLive();
		const iso = makeFakeDriver('```json\n{"skip":"file sync only"}\n```');
		const roundTrips = new ToolRoundTrips(parent.driver);
		const ac = new AbortController();
		const park = roundTrips.onToolCall("park-rsync", "bash", {}, ac.signal);
		park.catch(() => {});
		const logs: Array<{ event: string; data: unknown; level?: string }> = [];
		const streamSimple = createStreamSimple({
			entries: [{ id: "gemini-4-hydrogen", full: "gemini-4-hydrogen", efforts: ["low", "medium", "high", "xhigh"] }],
			store: new SessionStore(path.join(tmp, "sessions.json")),
			driver: parent.driver,
			acpDriver: parent.driver,
			engine: "acp",
			roundTrips,
			createIsolatedDriver: () => iso.driver,
			log: (event, data, level) => logs.push({ event, data, level }),
		});
		try {
			const ctx = normalizeContext({
				systemPrompt: "You design live status widgets.",
				messages: [{ role: "user", content: "job: rsync-git", timestamp: 0 }],
				tools: [RESPOND_TOOL as never],
			});
			const msg = await drain(
				streamSimple(
					model,
					ctx,
					{ cwd: tmp, toolChoice: { type: "tool", name: "respond" }, disableReasoning: true } as unknown as SimpleStreamOptions,
					{ foreign: true },
				),
			);
			expect(msg.stopReason).toBe("toolUse");
			expect(msg.content).toEqual([
				{
					type: "toolCall",
					id: expect.stringMatching(/^wrap-\d+$/),
					name: "respond",
					arguments: { skip: "file sync only" },
				},
			]);
			expect(parent.runCalls).toHaveLength(0);
			expect(iso.runCalls).toHaveLength(1);
			expect(iso.runCalls[0]!.prompt).toContain('tool "respond"');
			expect(iso.runCalls[0]!.prompt).toContain("JSON Schema:");
			expect(iso.closed).toEqual(["shutdown"]);
			expect(roundTrips.pendingIds).toEqual(["park-rsync"]);
			expect(logs.filter((l) => l.event === "turn-error")).toEqual([]);
		} finally {
			ac.abort();
			fs.rmSync(tmp, { recursive: true, force: true });
		}
	});

	it("also isolates forced single-tool structured calls when parent is idle so main driver and session store stay untouched", async () => {
		__setHostForTests("omp");
		const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "omp-structured-idle-"));
		const parent = makeFakeDriver("parent");
		const iso = makeFakeDriver('{"title":"rsync-git","rules":[],"blocks":[]}');
		const store = new SessionStore(path.join(tmp, "sessions.json"));
		const roundTrips = new ToolRoundTrips(parent.driver);
		const streamSimple = createStreamSimple({
			entries: [{ id: "gemini-4-hydrogen", full: "gemini-4-hydrogen", efforts: ["low", "medium", "high", "xhigh"] }],
			store,
			driver: parent.driver,
			acpDriver: parent.driver,
			engine: "acp",
			roundTrips,
			createIsolatedDriver: () => iso.driver,
		});
		try {
			const ctx = normalizeContext({
				messages: [{ role: "user", content: "job: rsync-git", timestamp: 0 }],
				tools: [RESPOND_TOOL as never],
			});
			const msg = await drain(
				streamSimple(
					model,
					ctx,
					{ cwd: tmp, toolChoice: { type: "tool", name: "respond" } } as unknown as SimpleStreamOptions,
					{ foreign: true },
				),
			);
			expect(msg.stopReason).toBe("toolUse");
			expect(msg.content[0]).toMatchObject({
				type: "toolCall",
				name: "respond",
				arguments: { title: "rsync-git", rules: [], blocks: [] },
			});
			expect(parent.runCalls).toHaveLength(0);
			expect(iso.runCalls).toHaveLength(1);
			expect(store.size).toBe(0);
		} finally {
			fs.rmSync(tmp, { recursive: true, force: true });
		}
	});

	it("falls back cleanly to plain text stop when the isolated reply is not a JSON object", async () => {
		__setHostForTests("omp");
		const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "omp-structured-text-"));
		const parent = makeFakeDriver("parent");
		parent.installLive();
		const iso = makeFakeDriver("Sorry, I could not determine a metric.");
		const roundTrips = new ToolRoundTrips(parent.driver);
		const ac = new AbortController();
		const park = roundTrips.onToolCall("park-text", "bash", {}, ac.signal);
		park.catch(() => {});
		const streamSimple = createStreamSimple({
			entries: [{ id: "gemini-4-hydrogen", full: "gemini-4-hydrogen", efforts: ["low", "medium", "high", "xhigh"] }],
			store: new SessionStore(path.join(tmp, "sessions.json")),
			driver: parent.driver,
			acpDriver: parent.driver,
			engine: "acp",
			roundTrips,
			createIsolatedDriver: () => iso.driver,
		});
		try {
			const ctx = normalizeContext({
				messages: [{ role: "user", content: "job: rsync-git", timestamp: 0 }],
				tools: [RESPOND_TOOL as never],
			});
			const msg = await drain(
				streamSimple(
					model,
					ctx,
					{ cwd: tmp, toolChoice: { type: "tool", name: "respond" } } as unknown as SimpleStreamOptions,
					{ foreign: true },
				),
			);
			expect(msg.stopReason).toBe("stop");
			expect(msg.content).toEqual([{ type: "text", text: "Sorry, I could not determine a metric." }]);
		} finally {
			ac.abort();
			fs.rmSync(tmp, { recursive: true, force: true });
		}
	});

	it("still refuses multi-tool nested completions while parent is parked", async () => {
		__setHostForTests("omp");
		const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "omp-structured-multi-"));
		const parent = makeFakeDriver("parent");
		parent.installLive();
		const iso = makeFakeDriver("{}");
		const roundTrips = new ToolRoundTrips(parent.driver);
		const ac = new AbortController();
		const park = roundTrips.onToolCall("park-multi", "bash", {}, ac.signal);
		park.catch(() => {});
		const streamSimple = createStreamSimple({
			entries: [{ id: "gemini-4-hydrogen", full: "gemini-4-hydrogen", efforts: ["low", "medium", "high", "xhigh"] }],
			store: new SessionStore(path.join(tmp, "sessions.json")),
			driver: parent.driver,
			acpDriver: parent.driver,
			engine: "acp",
			roundTrips,
			createIsolatedDriver: () => iso.driver,
		});
		try {
			const ctx = normalizeContext({
				messages: [{ role: "user", content: "run tools", timestamp: 0 }],
				tools: [RESPOND_TOOL as never, { name: "bash", description: "run", parameters: {} } as never],
			});
			const msg = await drain(
				streamSimple(
					model,
					ctx,
					{ cwd: tmp, toolChoice: { type: "tool", name: "respond" } } as unknown as SimpleStreamOptions,
					{ foreign: true },
				),
			);
			expect(msg.stopReason).toBe("error");
			expect(msg.errorMessage).toContain("Nested Antigravity completion cannot run with tools");
			expect(iso.runCalls).toHaveLength(0);
			expect(warnToastText("turn-error", { reason: "nested-completion-tools-unsupported" })).toBeNull();
		} finally {
			ac.abort();
			fs.rmSync(tmp, { recursive: true, force: true });
		}
	});

	it("routes cacheRetention: none structured-tool calls on stream-json through fallback rather than OneshotDriver", async () => {
		__setHostForTests("omp");
		const routes: Array<{ foreign?: boolean } | undefined> = [];
		const parent = makeFakeDriver("parent");
		const fallback: ReturnType<typeof createStreamSimple> = (_m, _c, _o, route) => {
			routes.push(route);
			return createStreamSimple({
				entries: [],
				store: new SessionStore(),
				driver: parent.driver,
				roundTrips: new ToolRoundTrips(parent.driver),
			})(_m, _c, { ..._o, signal: AbortSignal.abort() }, route);
		};
		const oneshots = createOmpOneshots(true, fallback, {
			engine: "stream-json",
			bin: "agy",
			leanAgent: false,
			attachSideReads: () => undefined,
			tools: () => [],
			entries: [],
			store: new SessionStore(),
			log: () => {},
			hasPendingPark: () => false,
		});
		const realm = bridgeRealm();
		const session = realm.join({
			kind: "main",
			sessionId: () => "sid-main",
			streamSimple: fallback,
			oneshot: oneshots!.streamSimple,
			hasActiveTurn: () => false,
			conversationId: () => undefined,
		});
		try {
			const ctx = normalizeContext({
				messages: [{ role: "user", content: "author widget", timestamp: 0 }],
				tools: [RESPOND_TOOL as never],
			});
			realm.streamSimple(model, ctx, {
				cacheRetention: "none",
				toolChoice: { type: "tool", name: "respond" },
			} as unknown as SimpleStreamOptions);
			expect(routes).toEqual([{ foreign: true }]);
		} finally {
			await oneshots!.close();
			await session.leave();
		}
	});
});
