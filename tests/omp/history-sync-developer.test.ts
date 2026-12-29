// OMP regression tests for mid-park `role: "developer"` entries on cleanly
// stalled ACP sync continuations (issue #91 + OMP host notices).
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, test } from "vitest";
import type { Api, Message, Model } from "@earendil-works/pi-ai";
import { AcpHistorySync } from "../../src/acp/history-sync.ts";
import type { DriverActivity, DriverTurnRequest, TurnDriver, TurnHandle, TurnOutcome } from "../../src/driver-types.ts";
import { __setHostForTests } from "../../src/omp/host.ts";
import { createStreamSimple, ToolRoundTrips } from "../../src/provider.ts";
import { SessionStore } from "../../src/sessions.ts";
import { OMP_TOOLS, ompContext, ompDeveloper, ompToolResult, ompUser } from "./fixtures/omp-context.ts";

const TEST_MODEL: Model<Api> = {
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

const STALL_ERROR = "ACP stalled: timed out after 10m with no output";
const dirs: string[] = [];

function ownTurn(text: string, ts: number): Message {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: "agy-bridge",
		provider: "antigravity",
		model: "gemini-4-hydrogen",
		usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
		stopReason: "stop",
		timestamp: ts,
	};
}

function toolUseTurn(id: string, name: string, ts: number): Message {
	return {
		role: "assistant",
		content: [{ type: "toolCall", id, name, arguments: { path: "beta.txt" } }],
		api: "agy-bridge",
		provider: "antigravity",
		model: "gemini-4-hydrogen",
		usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
		stopReason: "toolUse",
		timestamp: ts,
	};
}

afterEach(() => {
	__setHostForTests(undefined);
	for (const d of dirs.splice(0)) {
		fs.rmSync(d, { recursive: true, force: true });
	}
});

async function withEnv<T>(vars: Record<string, string | undefined>, fn: () => Promise<T>): Promise<T> {
	const prev: Record<string, string | undefined> = {};
	for (const [k, v] of Object.entries(vars)) {
		prev[k] = process.env[k];
		if (v === undefined) delete process.env[k];
		else process.env[k] = v;
	}
	try {
		return await fn();
	} finally {
		for (const [k, v] of Object.entries(prev)) {
			if (v === undefined) delete process.env[k];
			else process.env[k] = v;
		}
	}
}

interface FakeStep {
	conversationId: string;
	response?: string;
	failure?: string;
	stalled?: boolean;
	parkCall?: { id: string; name: string; args: Record<string, unknown> };
}

function makeHarness(steps: FakeStep[]) {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-sync-dev-"));
	dirs.push(dir);
	const store = new SessionStore(path.join(dir, "sessions.json"));
	const requests: Array<{ conversationId: string | null; prompt: string; contextText?: string }> = [];
	const logs: Array<{ event: string; data?: unknown }> = [];
	let idx = 0;
	let active: TurnHandle | null = null;
	let trips: ToolRoundTrips | undefined;

	const driver: TurnDriver = {
		get state() {
			return "ready" as const;
		},
		get activeHandle() {
			return active;
		},
		reentry() {
			return active;
		},
		onTurnEnd() {
			return () => {};
		},
		async run(req: DriverTurnRequest): Promise<TurnHandle> {
			const step = steps[idx++];
			if (!step) throw new Error(`unexpected run #${idx}`);
			requests.push({
				conversationId: req.conversationId ?? null,
				prompt: req.prompt,
				contextText: req.contextBlock?.text,
			});
			req.onSessionBound?.({ sessionId: step.conversationId, reused: Boolean(req.conversationId), fresh: !req.conversationId });
			const outcome: TurnOutcome = step.failure
				? {
						conversationId: step.conversationId,
						status: "ERROR",
						response: "",
						error: step.failure,
						finished: true,
						aborted: false,
						promptAttempted: true,
						promptTerminal: true,
						...(step.stalled ? { deadline: "stall" as const } : {}),
					}
				: {
						conversationId: step.conversationId,
						status: "OK",
						response: step.response ?? "",
						finished: true,
						aborted: false,
						promptAttempted: true,
						promptTerminal: true,
					};
			const external: DriverActivity[] = [];
			const activities: DriverActivity[] = step.response && !step.failure ? [{ type: "text", delta: step.response }] : [];
			const handle: TurnHandle = {
				id: `turn-${idx}`,
				async next() {
					const nextEv = external.shift() ?? activities.shift() ?? null;
					if (nextEv === null && active === handle) active = null;
					return nextEv;
				},
				outcome: Promise.resolve(outcome),
				pushExternal(a) {
					external.push(a);
				},
			};
			if (step.parkCall && trips) {
				active = handle;
				void trips.onToolCall(step.parkCall.id, step.parkCall.name, step.parkCall.args, new AbortController().signal);
			}
			return handle;
		},
		kickIdle() {},
		async close() {},
		snapshot() {
			return {
				engine: "acp" as const,
				state: "ready" as const,
				stats: { spawns: 1, turns: idx, reused: 0, recycles: 0, recycleReasons: {} },
				lifecycle: [],
			};
		},
	};
	trips = new ToolRoundTrips(driver);
	const streamSimple = createStreamSimple({
		entries: [{ id: "gemini-4-hydrogen", full: "gemini-4-hydrogen" }],
		store,
		driver,
		acpDriver: driver,
		engine: "acp",
		roundTrips: trips,
		log: (event, data) => logs.push({ event, data }),
	});
	return { dir, store, requests, logs, streamSimple };
}

async function runTurn(h: ReturnType<typeof makeHarness>, messages: unknown[]) {
	const context = ompContext({ systemPrompt: ["sys"], tools: OMP_TOOLS, messages });
	const stream = h.streamSimple(TEST_MODEL, context, { sessionId: "omp-sync-sess" });
	return await stream.result();
}

describe("OMP developer notices on cleanly stalled sync continuations", () => {
	test("AcpHistorySync continuation treats role: developer as new-user-during-turn and rejects clean-stall", () => {
		const isUserLike = (role: string) => role === "user" || role === "developer";
		const turn1 = [ompUser("read alpha") as unknown as Message];
		const sync1 = new AcpHistorySync(turn1, null, { isUserLike });
		sync1.bound("sid:s@acp");
		sync1.dispatching();
		sync1.adoptBinding("conv-1");
		sync1.finish({ ok: true, conversationId: "conv-1", promptAttempted: true, promptTerminal: true }, ownTurn("saw alpha", 2), turn1);
		const rec1 = sync1.record();
		const after1 = { ...rec1, conversationId: rec1.conversationId! };

		const turn2 = [ompUser("read alpha") as unknown as Message, ownTurn("saw alpha", 2), ompUser("read beta") as unknown as Message];
		const sync2 = new AcpHistorySync(turn2, after1, { isUserLike });
		sync2.bound("sid:s@acp");
		sync2.dispatching();
		sync2.adoptBinding("conv-1");
		sync2.park(turn2, toolUseTurn("c1", "read", 4));
		const rec2 = sync2.record();
		const parkedRec = { ...rec2, conversationId: rec2.conversationId! };

		for (const label of ["pre-toolResult", "post-toolResult"] as const) {
			const dev = ompDeveloper("<system-notice>Tool command inventory changed.</system-notice>") as unknown as Message;
			const tr = ompToolResult("c1", "read", "beta contents") as unknown as Message;
			const contMsgs = label === "pre-toolResult"
				? [...turn2, toolUseTurn("c1", "read", 4), dev, tr]
				: [...turn2, toolUseTurn("c1", "read", 4), tr, dev];
			const recon = new AcpHistorySync(contMsgs, parkedRec, { continuation: true, isUserLike });
			assert.equal(recon.plan.kind, "rebuild", `${label}: developer entry must break live-tool-continuation`);
			assert.equal(recon.plan.reason, "new-developer-during-turn", `${label}: reason must be new-developer-during-turn`);
			assert.equal(recon.freshConversation, true);
			recon.bound("sid:s@acp");
			recon.dispatching();
			const settled = recon.finish(
				{ ok: false, stalled: true, conversationId: "conv-1", promptAttempted: true, promptTerminal: true },
				ownTurn("", 6),
				contMsgs,
				"conv-1",
			);
			assert.deepEqual(settled, { settled: "invalidated", reason: "unconfirmed-turn" }, `${label}: stalled continuation must invalidate to unconfirmed-turn, never clean-stall`);
		}
	});

	for (const position of ["post-toolResult", "pre-toolResult"] as const) {
		test(`provider sync clean-stall with mid-park developer notice (${position}) invalidates and rebuilds fresh on retry`, async () => {
			__setHostForTests("omp");
			const h = makeHarness([
				{ conversationId: "conv-1", response: "saw alpha" },
				{ conversationId: "conv-1", failure: STALL_ERROR, stalled: true, parkCall: { id: "c1", name: "read", args: { path: "beta.txt" } } },
				{ conversationId: "conv-2", response: "recovered fresh" },
			]);
			await withEnv({ PI_CODING_AGENT_DIR: h.dir, AGY_HANDOFF: "sync", AGY_SYSTEM_PROMPT: "on" }, async () => {
				const r1 = await runTurn(h, [ompUser("read alpha")]);
				assert.equal(r1.stopReason, "stop");
				const r2 = await runTurn(h, [ompUser("read alpha"), ownTurn("saw alpha", 2), ompUser("read beta")]);
				assert.equal(r2.stopReason, "toolUse", `expected toolUse on turn 2, logs=${JSON.stringify(h.logs)}`);

				const devNotice = ompDeveloper("<system-notice>Background bash job 42 finished.</system-notice>");
				const toolRes = ompToolResult("c1", "read", "beta contents");
				const contMessages = position === "post-toolResult"
					? [ompUser("read alpha"), ownTurn("saw alpha", 2), ompUser("read beta"), toolUseTurn("c1", "read", 4), toolRes, devNotice]
					: [ompUser("read alpha"), ownTurn("saw alpha", 2), ompUser("read beta"), toolUseTurn("c1", "read", 4), devNotice, toolRes];

				const stalled = await runTurn(h, contMessages);
				assert.equal(stalled.stopReason, "error", `expected error on stalled continuation, got ${stalled.stopReason} (${stalled.errorMessage ?? ""}), logs=${JSON.stringify(h.logs)}`);
				const stallSettle = h.logs.filter((l) => l.event === "sync-settle").pop()?.data as { reason?: string } | undefined;
				assert.equal(stallSettle?.reason, "new-developer-during-turn", `mid-park developer notice must invalidate, logs=${JSON.stringify(h.logs)}`);

				// Immediate retry of the IDENTICAL transcript rebuilds fresh in both
				// post-toolResult and pre-toolResult positions, preserving the notice.
				const retry = await runTurn(h, contMessages);
				assert.equal(retry.stopReason, "stop");
				const retryReq = h.requests[2]!;
				assert.equal(retryReq.conversationId, null, "immediate retry must rebuild into a fresh conversation instead of reusing conv-1");
				const combined = `${retryReq.contextText ?? ""}\n${retryReq.prompt}`;
				assert.ok(combined.includes("Background bash job 42 finished."), "developer notice must be preserved on immediate retry");
				assert.ok(combined.includes("beta contents"), "tool result must be preserved on immediate retry");
			});
		});

		test(`provider sync OK continuation with mid-park developer notice (${position}) invalidates instead of checkpointing past it`, async () => {
			__setHostForTests("omp");
			const h = makeHarness([
				{ conversationId: "conv-1", response: "saw alpha" },
				{ conversationId: "conv-1", response: "saw beta", parkCall: { id: "c1", name: "read", args: { path: "beta.txt" } } },
				{ conversationId: "conv-2", response: "rebuilt with notice" },
			]);
			await withEnv({ PI_CODING_AGENT_DIR: h.dir, AGY_HANDOFF: "sync", AGY_SYSTEM_PROMPT: "on" }, async () => {
				assert.equal((await runTurn(h, [ompUser("read alpha")])).stopReason, "stop");
				assert.equal((await runTurn(h, [ompUser("read alpha"), ownTurn("saw alpha", 2), ompUser("read beta")])).stopReason, "toolUse");

				const devNotice = ompDeveloper("<system-notice>Tool command inventory changed.</system-notice>");
				const toolRes = ompToolResult("c1", "read", "beta contents");
				const contMessages = position === "post-toolResult"
					? [ompUser("read alpha"), ownTurn("saw alpha", 2), ompUser("read beta"), toolUseTurn("c1", "read", 4), toolRes, devNotice]
					: [ompUser("read alpha"), ownTurn("saw alpha", 2), ompUser("read beta"), toolUseTurn("c1", "read", 4), devNotice, toolRes];

				const okCont = await runTurn(h, contMessages);
				assert.equal(okCont.stopReason, "stop");
				const okSettle = h.logs.filter((l) => l.event === "sync-settle").pop()?.data as { settled?: string; reason?: string } | undefined;
				assert.equal(okSettle?.settled, "invalidated", "OK continuation must not checkpoint past an undelivered developer notice");
				assert.equal(okSettle?.reason, "new-developer-during-turn");

				// Next turn rebuilds fresh and ships the undelivered developer notice.
				const next = await runTurn(h, [...contMessages, ownTurn("saw beta", 6), ompUser("follow up")]);
				assert.equal(next.stopReason, "stop");
				const nextReq = h.requests[2]!;
				assert.equal(nextReq.conversationId, null, "next turn must rebuild fresh to deliver the missed developer notice");
				assert.ok(nextReq.contextText?.includes("Tool command inventory changed."), "developer notice must ship in rebuild history");
			});
		});
	}

	test("warm stall-retry that re-parks a tool and stalls again invalidates instead of looping clean-stall", async () => {
		__setHostForTests("omp");
		const h = makeHarness([
			{ conversationId: "conv-1", response: "ok1" },
			{ conversationId: "conv-1", failure: STALL_ERROR, stalled: true },
			{ conversationId: "conv-1", failure: STALL_ERROR, stalled: true, parkCall: { id: "c2", name: "read", args: { path: "beta.txt" } } },
			{ conversationId: "conv-2", response: "fresh rebuild" },
		]);
		await withEnv({ PI_CODING_AGENT_DIR: h.dir, AGY_HANDOFF: "sync", AGY_SYSTEM_PROMPT: "on" }, async () => {
			assert.equal((await runTurn(h, [ompUser("task one")])).stopReason, "stop");
			const turn2 = [ompUser("task one"), ownTurn("ok1", 2), ompUser("task two")];
			// First stall on conv-1 records clean-stall.
			assert.equal((await runTurn(h, turn2)).stopReason, "error");
			assert.equal((h.logs.filter((l) => l.event === "sync-settle").pop()?.data as { reason?: string })?.reason, "clean-stall");

			// Warm retry on conv-1 parks tool c2, then stalls on its continuation.
			assert.equal((await runTurn(h, turn2)).stopReason, "toolUse");
			assert.equal(h.requests[2]!.conversationId, "conv-1");
			const contMsgs = [...turn2, toolUseTurn("c2", "read", 4), ompToolResult("c2", "read", "beta contents")];
			assert.equal((await runTurn(h, contMsgs)).stopReason, "error");
			const retrySettle = h.logs.filter((l) => l.event === "sync-settle").pop()?.data as { reason?: string } | undefined;
			assert.equal(retrySettle?.reason, "unconfirmed-turn", "a re-parked stall-retry must invalidate instead of recording clean-stall again");

			// Immediate retry now rebuilds fresh instead of looping warm retries.
			const rebuilt = await runTurn(h, contMsgs);
			assert.equal(rebuilt.stopReason, "stop");
			assert.equal(h.requests[3]!.conversationId, null, "retry after re-parked stall-retry must rebuild fresh");
		});
	});

	test("parked late steered redelivery that stalls on continuation invalidates instead of recording clean-stall", async () => {
		__setHostForTests("omp");
		const h = makeHarness([
			{ conversationId: "conv-1", response: "ok1" },
			{ conversationId: "conv-1", response: "tool done", parkCall: { id: "c1", name: "read", args: { path: "beta.txt" } } },
			{ conversationId: "conv-1", failure: STALL_ERROR, stalled: true, parkCall: { id: "c2", name: "read", args: { path: "gamma.txt" } } },
			{ conversationId: "conv-2", response: "fresh after late stall" },
		]);
		await withEnv({ PI_CODING_AGENT_DIR: h.dir, AGY_HANDOFF: "sync", AGY_SYSTEM_PROMPT: "on" }, async () => {
			assert.equal((await runTurn(h, [ompUser("task one")])).stopReason, "stop");
			const turn2 = [ompUser("task one"), ownTurn("ok1", 2), ompUser("task two")];
			assert.equal((await runTurn(h, turn2)).stopReason, "toolUse");

			// Pre-toolResult steer cannot ride carrier; OK continuation dispatches a
			// late steered redelivery run on conv-1 which parks tool c2.
			const steeredCont = [...turn2, toolUseTurn("c1", "read", 4), ompUser("also read gamma"), ompToolResult("c1", "read", "beta contents")];
			assert.equal((await runTurn(h, steeredCont)).stopReason, "toolUse");

			// Continuation of the parked late redelivery stalls cleanly -> must NOT
			// record clean-stall because noCleanStall survived the tool park.
			const lateCont = [...steeredCont, toolUseTurn("c2", "read", 6), ompToolResult("c2", "read", "gamma contents")];
			assert.equal((await runTurn(h, lateCont)).stopReason, "error");
			const lateSettle = h.logs.filter((l) => l.event === "sync-settle").pop()?.data as { reason?: string } | undefined;
			assert.equal(lateSettle?.reason, "unconfirmed-turn", "a parked late redelivery stalling must not record clean-stall");

			const rebuilt = await runTurn(h, lateCont);
			assert.equal(rebuilt.stopReason, "stop");
			assert.equal(h.requests[3]!.conversationId, null, "retry after stalled late redelivery must rebuild fresh");
		});
	});

	test("over-budget invalidated pre-toolResult retry falls back to a fresh digest containing the developer notice and latest tool result", async () => {
		__setHostForTests("omp");
		const h = makeHarness([
			{ conversationId: "conv-1", response: "saw big" },
			{ conversationId: "conv-1", failure: STALL_ERROR, stalled: true, parkCall: { id: "c1", name: "read", args: { path: "beta.txt" } } },
			{ conversationId: "conv-2", response: "recovered over-budget" },
		]);
		await withEnv({ PI_CODING_AGENT_DIR: h.dir, AGY_HANDOFF: "sync", AGY_SYSTEM_PROMPT: "on" }, async () => {
			// Exceed the 160KB ACP message budget on rebuild so syncTurn falls back
			// to the fresh digest path (`syncFreshFallback = true`) on retry.
			const hugeUser = ompUser("A".repeat(170_000));
			assert.equal((await runTurn(h, [hugeUser])).stopReason, "stop");
			assert.equal((await runTurn(h, [hugeUser, ownTurn("saw big", 2), ompUser("read beta")])).stopReason, "toolUse");

			const devNotice = ompDeveloper("<system-notice>Over-budget notice 99.</system-notice>");
			const toolRes = ompToolResult("c1", "read", "latest beta contents");
			const contMessages = [hugeUser, ownTurn("saw big", 2), ompUser("read beta"), toolUseTurn("c1", "read", 4), devNotice, toolRes];
			assert.equal((await runTurn(h, contMessages)).stopReason, "error");
			assert.equal((h.logs.filter((l) => l.event === "sync-settle").pop()?.data as { reason?: string })?.reason, "new-developer-during-turn");

			const retry = await runTurn(h, contMessages);
			assert.equal(retry.stopReason, "stop");
			assert.equal(h.logs.some((l) => l.event === "sync-budget-fallback"), true, "rebuild should fall back to fresh digest");
			const retryReq = h.requests[2]!;
			assert.equal(retryReq.conversationId, null, "over-budget invalidated retry must open a fresh conversation");
			assert.ok(retryReq.contextText?.includes("Over-budget notice 99."), "fresh digest must include the mid-park developer notice");
			assert.ok(retryReq.contextText?.includes("latest beta contents"), "fresh digest must include the latest tool result");
		});
	});
});
