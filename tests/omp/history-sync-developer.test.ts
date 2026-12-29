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
			assert.equal(recon.plan.reason, "new-user-during-turn", `${label}: reason must be new-user-during-turn`);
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
				assert.equal(stallSettle?.reason, "unconfirmed-turn", `mid-park developer notice must fail closed to unconfirmed-turn, logs=${JSON.stringify(h.logs)}`);

				if (position === "post-toolResult") {
					// Post-toolResult developer tail is user-like (resume === false), so
					// OMP's immediate auto-retry rebuilds fresh instead of re-injecting
					// duplicate history into warm conv-1.
					const retry = await runTurn(h, contMessages);
					assert.equal(retry.stopReason, "stop");
					const retryReq = h.requests[2]!;
					assert.equal(retryReq.conversationId, null, "retry must rebuild into a fresh conversation instead of reusing conv-1");
					const combined = `${retryReq.contextText ?? ""}\n${retryReq.prompt}`;
					assert.ok(combined.includes("Background bash job 42 finished."), "developer notice must be preserved on rebuild");
					assert.ok(combined.includes("beta contents"), "tool result must be preserved on rebuild");
				} else {
					// Pre-toolResult developer entry: invalidation prevents a warm
					// clean-stall retry from checkpointing past the undelivered notice,
					// so the next user turn rebuilds fresh and re-ships it in history.
					const next = await runTurn(h, [...contMessages, ownTurn("recovered", 6), ompUser("next question")]);
					assert.equal(next.stopReason, "stop");
					const rebuildReq = h.requests[2]!;
					assert.equal(rebuildReq.conversationId, null, "next turn must rebuild fresh instead of checkpointing past developer notice");
					assert.ok(rebuildReq.contextText?.includes("Background bash job 42 finished."), "developer notice must be re-shipped in rebuild history");
					assert.ok(rebuildReq.contextText?.includes("beta contents"), "tool result must be preserved in rebuild history");
				}
			});
		});
	}
});
