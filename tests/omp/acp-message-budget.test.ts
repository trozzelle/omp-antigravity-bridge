// ACP message budget: agy 1.5.22 cuts one session/prompt message past ~191k
// bytes of prose, and the cut takes the trailing question with it. The bridge
// therefore keeps prompt text plus context block inside
// ACP_MESSAGE_BUDGET_BYTES (UTF-8 bytes, so CJK costs 3 per char) and shrinks
// only what it owns, the history, never the user's own message:
//
//   - sync handoff: owed history (or a session-load rebuild) that no longer
//     fits falls back to the digest flow and latches the session; a prompt of
//     the user's own with no history owed ships as written, with a warning.
//   - digest flow: the digest is byte-fitted beside its prompt; prompt text
//     (system prompt and late results included) that fills the message ships
//     alone, warns (never on an ephemeral call) and still advances the
//     watermark.
//   - a park and its continuation keep the latch and the digest-shaped settle.
//
// Harness: fake ACP driver + real SessionStore. A script can park its turn on
// a bridge call through the real ToolRoundTrips (the next pass re-enters the
// live handle), and the rebuild input the provider returns from a
// session/load failure is recorded. As in AcpDriver, run() returns the handle
// first and the session-load hook fires afterwards.

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setImmediate as nextMacrotask } from "node:timers/promises";
import { afterAll, test } from "vitest";
import {
	normalizeContext,
	type Api,
	type AssistantMessageEventStream,
	type Message,
	type Model,
	type SimpleStreamOptions,
	type TranscriptContext,
	type Usage,
} from "@earendil-works/pi-ai";
import { AcpHistorySync, MessageBudgetError } from "../../src/acp/history-sync.js";
import { measurePromptFrame, OUTBOUND_FRAME_BUDGET_BYTES } from "../../src/acp/frame-pack.js";
import { ACP_MESSAGE_BUDGET_BYTES } from "../../src/acp/message-budget.js";
import { historyCheckpoint, projectHistory } from "../../src/history-projection.js";
import { ToolRoundTrips, acpDigest, buildContextDigestResult, createStreamSimple, rotateSessionOnCompaction } from "../../src/provider.js";
import { __setHostForTests } from "../../src/omp/host.js";
import { SessionStore, type AgySession } from "../../src/sessions.js";
import type { StreamDriver, DriverTurnRequest } from "../../src/driver.js";
import type { DriverActivity, TurnHandle, TurnOutcome } from "../../src/driver-types.js";

// loadConfig() reads <agent dir>/antigravity-bridge/config.json: point it at an
// empty temp dir so a developer's real config cannot leak into these tests.
const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
const fakeAgentRoot = fs.mkdtempSync(path.join(os.tmpdir(), "agy-budget-home-"));
process.env.PI_CODING_AGENT_DIR = path.join(fakeAgentRoot, ".pi", "agent");
afterAll(() => {
	if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
	fs.rmSync(fakeAgentRoot, { recursive: true, force: true });
});

const model: Model<Api> = {
	id: "gemini-flash",
	name: "Gemini 3.8 Flash",
	api: "agy-bridge" as Api,
	provider: "antigravity",
	baseUrl: "agy-bridge://antigravity",
	reasoning: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 1_000_000,
	maxTokens: 65_536,
};

function zeroUsage(): Usage {
	return {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
}

function user(content: string, ts = 1000): Message {
	return { role: "user", content, timestamp: ts };
}

function ownTurn(text: string, ts = 2000): Message {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: "agy-bridge" as never,
		provider: "antigravity",
		model: model.id,
		usage: zeroUsage(),
		stopReason: "stop",
		timestamp: ts,
	};
}

function foreignTurn(text: string, ts: number): Message {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: "openai-completions" as never,
		provider: "openai",
		model: "gpt-x",
		usage: zeroUsage(),
		stopReason: "stop",
		timestamp: ts,
	};
}

/** The assistant message a parked turn leaves behind: a toolUse on one bridge call. */
function toolUseTurn(callId: string, ts: number): Message {
	return {
		role: "assistant",
		content: [{ type: "toolCall", id: callId, name: "bash", arguments: {} }],
		api: "agy-bridge" as never,
		provider: "antigravity",
		model: model.id,
		usage: zeroUsage(),
		stopReason: "toolUse",
		timestamp: ts,
	};
}

/** pi's answer to that call: the toolResult that turns the next pass into a continuation. */
function toolOutput(callId: string, text: string, ts: number): Message {
	return { role: "toolResult", toolCallId: callId, toolName: "bash", content: [{ type: "text", text }], isError: false, timestamp: ts };
}

/** The rebuild input onSessionLoadFailed hands the driver to swap in for the
 *  recreated conversation. */
interface LoadFailSwap {
	prompt: string;
	contextBlock?: { uri: string; text: string };
	images?: Array<{ data: string; mimeType: string }>;
}

interface TurnScript {
	conversationId: string;
	response?: string;
	activities?: DriverActivity[];
	/** Fire onSessionLoadFailed after run() returns, before any activity or
	 *  the outcome (AcpDriver's order); what it returns (the rebuild input the
	 *  fresh conversation would receive) lands on the harness's
	 *  loadFailInputs. */
	fireLoadFail?: boolean;
	/** Park the turn on a bridge call with this id through the real
	 *  ToolRoundTrips: the pass ends in toolUse, the handle stays live for the
	 *  continuation (reentry), and its outcome settles once pi's toolResult
	 *  resolves the call. */
	park?: string;
	/** End the turn with an error before its prompt reaches agy (a model
	 *  selection failure, an abort during setup), after the session bound. */
	failBeforePrompt?: boolean;
}

function makeFakeDriver(
	scripts: TurnScript[],
	requests: DriverTurnRequest[],
	loadFailInputs: Array<LoadFailSwap | undefined>,
	parkCall: (callId: string) => Promise<unknown>,
): StreamDriver {
	let idx = 0;
	// The parked turn until its outcome settles: what a live agy turn waiting
	// on pi's tool reports through activeHandle, reentry and snapshot.
	let parked: { handle: TurnHandle; conversationId: string } | null = null;
	const driver = {
		get activeHandle() {
			return parked?.handle ?? null;
		},
		kickIdle: () => {},
		reentry: () => parked?.handle ?? null,
		snapshot: () => ({ state: "ready", conversationId: parked?.conversationId, stats: {} }),
		run: async (opts: DriverTurnRequest) => {
			requests.push(opts);
			const script = scripts[Math.min(idx, scripts.length - 1)]!;
			idx += 1;
			// AcpDriver returns the handle before session setup runs, so the
			// session-load hook fires only after the provider's await of run(),
			// and the (fresh, after a failed load) session binds after it.
			const started = (script.fireLoadFail ? nextMacrotask() : Promise.resolve()).then(async () => {
				if (script.fireLoadFail) {
					const swap = opts.onSessionLoadFailed?.({ sessionId: script.conversationId, error: "session/load failed (fake)" });
					loadFailInputs.push(swap || undefined);
				}
				await opts.onSessionBound?.({ sessionId: script.conversationId, reused: false, fresh: script.conversationId !== opts.conversationId });
			});
			const outcome: TurnOutcome = script.failBeforePrompt
				? {
						status: "ERROR",
						error: "ACP model selection failed (fake)",
						response: "",
						finished: true,
						aborted: false,
						conversationId: script.conversationId,
						modelOutputSeen: false,
						sawResult: false,
						promptAttempted: false,
						promptTerminal: false,
					}
				: {
						status: "OK",
						response: script.response ?? "ok",
						finished: true,
						aborted: false,
						conversationId: script.conversationId,
						modelOutputSeen: true,
						sawResult: true,
						promptAttempted: true,
						promptTerminal: true,
					};
			const activities = script.failBeforePrompt ? [] : [...(script.activities ?? [])];
			let settles: Promise<TurnOutcome> = Promise.resolve(outcome);
			const handle: TurnHandle = {
				id: `fake-turn-${idx}`,
				get outcome() {
					return settles;
				},
				next: async () => {
					await started;
					return activities.shift() ?? null;
				},
				// The bridge's inbox: ToolRoundTrips.onToolCall injects its bridge_call here.
				pushExternal: (activity) => {
					activities.push(activity);
				},
			};
			if (script.park) parked = { handle, conversationId: script.conversationId };
			// Chained before any next() call, so a park's bridge call is in the
			// inbox before the first activity read resolves.
			settles = started.then(() =>
				script.park
					? parkCall(script.park)
							.then(() => outcome)
							.finally(() => {
								parked = null;
							})
					: outcome,
			);
			return handle;
		},
	};
	return driver as unknown as StreamDriver;
}

function withEnv(values: Record<string, string>, fn: () => Promise<void>): Promise<void> {
	const prev: Record<string, string | undefined> = {};
	for (const [k, v] of Object.entries(values)) {
		prev[k] = process.env[k];
		process.env[k] = v;
	}
	return fn().finally(() => {
		for (const [k, v] of Object.entries(prev)) {
			if (v === undefined) delete process.env[k];
			else process.env[k] = v;
		}
	});
}

type StreamSimple = (model: Model<Api>, context: TranscriptContext, options?: SimpleStreamOptions) => AssistantMessageEventStream;

interface Harness {
	requests: DriverTurnRequest[];
	logs: Array<{ event: string; data?: unknown; level?: string }>;
	/** What each onSessionLoadFailed call returned, in call order: the rebuild
	 *  input the recreated conversation would receive. */
	loadFailInputs: Array<LoadFailSwap | undefined>;
	roundTrips: ToolRoundTrips;
	store: SessionStore;
	dir: string;
	stream: StreamSimple;
}

function harness(scripts: TurnScript[]): Harness {
	const requests: DriverTurnRequest[] = [];
	const loadFailInputs: Array<LoadFailSwap | undefined> = [];
	const logs: Harness["logs"] = [];
	// The driver parks its bridge call through the round-trips built on it.
	const driver = makeFakeDriver(scripts, requests, loadFailInputs, (callId) => roundTrips.onToolCall(callId, "bash", {}, new AbortController().signal));
	const roundTrips = new ToolRoundTrips(driver);
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-budget-"));
	const store = new SessionStore(path.join(dir, "sessions.json"));
	const stream = createStreamSimple({
		entries: [{ id: model.id, full: "gemini-3.8-flash" }],
		store,
		driver,
		acpDriver: driver,
		engine: "acp",
		roundTrips,
		log: (event, data, level) => logs.push({ event, data, level }),
	});
	return { requests, logs, loadFailInputs, roundTrips, store, dir, stream };
}

/** One provider pass; resolves to the stop reason it ended with ("stop",
 *  "toolUse" for a park, "error"). `options` are extra call options, e.g.
 *  cacheRetention "none" for an ephemeral call. */
async function runTurn(h: Harness, messages: Message[], systemPrompt?: string, options: Record<string, unknown> = {}): Promise<string | undefined> {
	const ctx: TranscriptContext = normalizeContext({ systemPrompt, messages });
	// cwd is a bridge-private option that pi's SimpleStreamOptions does not declare.
	const callOptions = { cwd: h.dir, sessionId: "s-1", ...options } as unknown as SimpleStreamOptions;
	let reason: string | undefined;
	for await (const ev of h.stream(model, ctx, callOptions)) if (ev.type === "done" || ev.type === "error") reason = ev.reason;
	// A park ends the stream before the provider persists the binding: let that land.
	if (reason === "toolUse") await nextMacrotask();
	return reason;
}

async function readRecord(h: Harness): Promise<AgySession> {
	await h.store.flush();
	const all: Record<string, AgySession> = JSON.parse(fs.readFileSync(path.join(h.dir, "sessions.json"), "utf8"));
	return all[Object.keys(all)[0]!]!;
}

function cleanup(h: Harness): void {
	// A test that ends on a parked turn leaves its bridge call pending; resolving it clears the park timers.
	for (const id of h.roundTrips.pendingIds) h.roundTrips.resolve(id, "", false);
	fs.rmSync(h.dir, { recursive: true, force: true });
}

/** Data payloads of the logs with this event, from log index `from` on. The
 *  provider's log data is untyped: the caller names the shape it reads. */
function logged<T>(h: Harness, event: string, from = 0): T[] {
	const data: unknown[] = h.logs.slice(from).filter((l) => l.event === event).map((l) => l.data);
	return data as T[];
}

/** One ACP message in UTF-8 bytes: the prompt text plus its context block. */
const messageBytes = (req: { prompt: string; contextBlock?: { text: string } } | undefined): number =>
	Buffer.byteLength(req?.prompt ?? "", "utf8") + Buffer.byteLength(req?.contextBlock?.text ?? "", "utf8");
const fits = (req: { prompt: string; contextBlock?: { text: string } } | undefined): boolean =>
	messageBytes(req) <= ACP_MESSAGE_BUDGET_BYTES;

test("an over-budget history falls back to the digest flow and latches the session", async () => {
	await withEnv({ AGY_HANDOFF: "sync", AGY_SYSTEM_PROMPT: "off" }, async () => {
		// A history that cannot fit one message must never ship whole (the
		// checkpoint would claim what agy never read) nor fail the turn: the
		// digest flow carries it within the budget.
		const h = harness([{ conversationId: "conv-x" }, { conversationId: "conv-x" }]);
		try {
			const first = [user("y".repeat(ACP_MESSAGE_BUDGET_BYTES), 1), ownTurn("r", 2), user("question", 3)];
			await runTurn(h, first, "");
			assert.ok(!h.logs.some((l) => l.event === "turn-error"), "the turn was not failed");
			assert.equal(logged<{ latched?: boolean }>(h, "sync-budget-fallback")[0]?.latched, true, "the history overflow latches");
			assert.equal(h.requests.length, 1, "the digest flow dispatched");
			const req = h.requests[0]!;
			assert.ok(req.prompt.endsWith("question"), "the question stays last");
			assert.ok(req.contextBlock?.text.includes("[truncated]"), "the history rides the digest, newest first");
			assert.ok(fits(req), "the message fits the budget");
			assert.equal((await readRecord(h)).sync?.digestFallback, true, "the latch persists");

			await runTurn(h, [...first, ownTurn("ok", 4), user("next", 5)], "");
			assert.equal(h.logs.filter((l) => l.event === "sync-plan").length, 1, "the latched session stays on the digest flow");
		} finally {
			cleanup(h);
		}
	});
});

test("a prompt of the user's own with no history owed ships on sync with a warning, and the session stays on sync", async () => {
	await withEnv({ AGY_HANDOFF: "sync", AGY_SYSTEM_PROMPT: "off" }, async () => {
		// The user's own text is not the bridge's to cut: it ships, the user is
		// warned, and the checkpoint covers it, so no later turn owes it again.
		const h = harness([{ conversationId: "conv-x" }, { conversationId: "conv-x" }]);
		try {
			const big = "y".repeat(ACP_MESSAGE_BUDGET_BYTES + 1);
			const first = [user(big, 1)];
			await runTurn(h, first, "");
			const over = logged<{ bytes: number }>(h, "acp-message-over-budget");
			assert.deepEqual(over, [{ bytes: big.length, budget: ACP_MESSAGE_BUDGET_BYTES }], "the user is warned once");
			assert.equal(logged(h, "sync-budget-fallback").length, 0, "no fallback for the user's own prompt");
			assert.equal(h.requests[0]!.prompt, big, "the prompt shipped as written");
			assert.equal(h.requests[0]!.contextBlock, undefined, "no history was owed");
			const record = await readRecord(h);
			assert.ok(record.sync?.checkpoint, "the sync checkpoint covers the turn");
			assert.ok(!record.sync?.digestFallback, "the session is not latched");

			await runTurn(h, [...first, ownTurn("ok", 2), user("next", 3)], "");
			const plans = logged<{ kind: string }>(h, "sync-plan");
			assert.equal(plans.length, 2, "the next turn plans sync again");
			assert.notEqual(plans[1]!.kind, "rebuild", "and continues the conversation");
			assert.ok(!(h.requests[1]!.contextBlock?.text ?? "").includes("yyyy"), "the oversized message is not owed again");
			assert.equal(logged(h, "sync-budget-fallback").length, 0, "nothing overflows later");
		} finally {
			cleanup(h);
		}
	});
});

test("an oversized prompt with history owed latches on its own turn", async () => {
	await withEnv({ AGY_HANDOFF: "sync", AGY_SYSTEM_PROMPT: "off" }, async () => {
		// History plus the prompt cannot ship in one message, and every later
		// rebuild owes that prompt as history: latch now rather than one turn
		// later with a record that lost its checkpoint in between.
		const h = harness([{ conversationId: "conv-x" }, { conversationId: "conv-x" }]);
		try {
			const first = [user("hello", 1), ownTurn("ok", 2), user("y".repeat(ACP_MESSAGE_BUDGET_BYTES + 1), 3)];
			await runTurn(h, first, "");
			const levels = h.logs.filter((l) => l.event === "sync-budget-fallback").map((l) => l.level);
			assert.deepEqual(levels, ["warn"], "the overflow falls back once, with a warning");
			assert.equal(logged<{ latched?: boolean }>(h, "sync-budget-fallback")[0]?.latched, true, "and latches");
			assert.equal((await readRecord(h)).sync?.digestFallback, true, "the latch persists on the first record");

			await runTurn(h, [...first, ownTurn("ok", 4), user("next", 5)], "");
			assert.equal(logged(h, "sync-plan").length, 1, "the next turn stays on the digest flow");
			assert.equal(logged(h, "sync-budget-fallback").length, 1, "and never rediscovers the overflow");
		} finally {
			cleanup(h);
		}
	});
});

test("under OMP a developer notice after the prompt keeps the prompt out of the owed history", async () => {
	// OMP appends developer notices after the user's message; the provider's
	// trailing run counts them as current input, and sync must agree, or the
	// prompt ships twice and can latch the session even when it fits alone.
	__setHostForTests("omp");
	try {
		await withEnv({ AGY_HANDOFF: "sync", AGY_SYSTEM_PROMPT: "off" }, async () => {
			const h = harness([{ conversationId: "conv-x" }]);
			try {
				const big = "y".repeat(ACP_MESSAGE_BUDGET_BYTES / 2 + 1);
				const notice = { role: "developer", content: [{ type: "text", text: "Background job finished." }], timestamp: 2 } as unknown as Message;
				// An agent-loop turn: OMP one-shot calls come without getToolContext.
				await runTurn(h, [user(big, 1), notice], "", { getToolContext: () => undefined });
				assert.equal(logged(h, "sync-plan").length, 1, "the turn ran on sync");
				assert.equal(logged(h, "sync-budget-fallback").length, 0, "the prompt is not counted twice");
				const req = h.requests[0]!;
				assert.equal(req.contextBlock, undefined, "no history is owed");
				assert.ok(req.prompt.includes(big) && req.prompt.endsWith("Background job finished."), "prompt and notice ship as the current input");
				assert.ok(!(await readRecord(h)).sync?.digestFallback, "the session stays on sync");
			} finally {
				cleanup(h);
			}
		});
	} finally {
		__setHostForTests(undefined);
	}
});

const chunkSize = Math.ceil(ACP_MESSAGE_BUDGET_BYTES / 4);
const bigReply = (n: number) => `${n}${"r".repeat(chunkSize)} end-of-reply-${n}`;
const bigReplyTurn = (n: number): TurnScript => ({
	conversationId: "conv-1",
	response: bigReply(n),
	activities: [{ type: "text", delta: bigReply(n) }],
});

/** A session that outgrew one ACP message without ever overflowing one: warm
 *  sync turns ship small deltas, so only a rebuild owes all four chunks
 *  plus framing. Runs three warm turns (the three bigReplyTurns), then a fourth
 *  whose script is the harness's next one; resolves to the transcript that
 *  fourth turn sent and the reason it stopped with. */
async function outgrowOneMessage(h: Harness, systemPrompt = ""): Promise<{ transcript: Message[]; reason: string | undefined }> {
	const transcript: Message[] = [user(`u1 ${"a".repeat(chunkSize)}`, 1)];
	let reason = await runTurn(h, transcript, systemPrompt);
	for (let n = 1; n <= 3; n++) {
		transcript.push(ownTurn(bigReply(n), 10 * n), user(`u${n + 1}`, 10 * n + 1));
		reason = await runTurn(h, transcript, systemPrompt);
	}
	return { transcript, reason };
}

test("a load failure whose rebuild overflows ships the fresh digest and latches", async () => {
	await withEnv({ AGY_HANDOFF: "sync", AGY_SYSTEM_PROMPT: "off" }, async () => {
		// Warm turns ship small deltas, so a session can outgrow one message
		// without any overflow until session/load fails and the rebuild owes the
		// whole history. That rebuild must not fail every turn from then on.
		const h = harness([bigReplyTurn(1), bigReplyTurn(2), bigReplyTurn(3), { conversationId: "conv-fresh", fireLoadFail: true }, { conversationId: "conv-fresh" }]);
		try {
			const { transcript } = await outgrowOneMessage(h);
			const sent = transcript.length;
			assert.ok(!h.logs.some((l) => l.event === "turn-error"), "no turn failed");
			assert.equal(logged<{ path?: string }>(h, "sync-budget-fallback")[0]?.path, "session-load", "the rebuild overflowed");
			const record = await readRecord(h);
			assert.equal(record.conversationId, "conv-fresh", "the fresh conversation is bound");
			assert.equal(record.sync?.digestFallback, true, "the latch persists");
			assert.equal(record.sync?.invalidReason, "history-over-budget", "the record is invalidated, so no checkpoint claims the history");
			const settle = logged<{ settled: string; reason?: string }>(h, "sync-settle").at(-1);
			assert.deepEqual(settle && { settled: settle.settled, reason: settle.reason }, { settled: "invalidated", reason: "history-over-budget" }, "the fallback settles as such, not as a contract violation");

			// What the fresh conversation actually received: the as-if-fresh
			// digest of the history, newest first, inside one message.
			assert.equal(h.loadFailInputs.length, 1, "session/load failed once");
			const swap = h.loadFailInputs[0];
			assert.ok(swap?.contextBlock, "the fresh conversation gets a digest block");
			assert.equal(swap.contextBlock.uri, `urn:pi-bridge:context-digest/fresh/${sent}`, "the block is the fresh digest of this turn");
			assert.ok(swap.contextBlock.text.endsWith(" end-of-reply-3"), "the newest history rides the digest");
			assert.ok(!swap.contextBlock.text.includes("a".repeat(1_000)), "the oldest history (u1) is what the budget cut");
			assert.ok(swap.prompt.endsWith("u4"), "the fresh prompt still ends with the user's message");
			assert.ok(fits(swap), `the swapped message fits the budget (${messageBytes(swap)} bytes)`);

			transcript.push(ownTurn("ok", 100), user("next", 101));
			await runTurn(h, transcript, "");
			assert.equal(h.logs.filter((l) => l.event === "sync-plan").length, 4, "the next turn runs the digest flow");
		} finally {
			cleanup(h);
		}
	});
});

/** Every session record the store holds on disk, by key. */
async function storedRecords(h: Harness): Promise<Record<string, AgySession>> {
	await h.store.flush();
	const file = path.join(h.dir, "sessions.json");
	return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : {};
}

const SYS = "SYS-MARKER rules";

test("a load-failure fallback whose turn fails before its prompt leaves no binding, and the retry starts fresh", async () => {
	await withEnv({ AGY_HANDOFF: "sync", AGY_SYSTEM_PROMPT: "on" }, async () => {
		// The fresh conversation bound during setup never got its prompt (a
		// model selection failure here). Latching the session onto it would send
		// every later turn there with no system prompt and a bound digest that
		// leaves out agy's own earlier turns, until compaction.
		const h = harness([
			bigReplyTurn(1),
			bigReplyTurn(2),
			bigReplyTurn(3),
			{ conversationId: "conv-fresh", fireLoadFail: true, failBeforePrompt: true },
			{ conversationId: "conv-new" },
		]);
		try {
			const { transcript, reason } = await outgrowOneMessage(h, SYS);
			assert.equal(reason, "error", "the fourth turn failed");
			assert.equal(logged<{ path?: string }>(h, "sync-budget-fallback")[0]?.path, "session-load", "its rebuild overflowed");
			assert.deepEqual(await storedRecords(h), {}, "no record binds the never-prompted conversation");

			// pi retries the same message.
			assert.equal(await runTurn(h, transcript, SYS), "stop");
			const req = h.requests.at(-1)!;
			assert.equal(req.conversationId, null, "the retry opens a fresh conversation");
			assert.ok(req.prompt.includes("SYS-MARKER"), "with the system prompt");
			assert.ok(req.contextBlock?.text.includes("end-of-reply-3"), "and an unbound digest that carries agy's own turns");
			assert.ok(fits(req), `inside one message (${messageBytes(req)} bytes)`);
			const record = await readRecord(h);
			assert.equal(record.conversationId, "conv-new", "the conversation that got the prompt is bound");
			assert.equal(record.sync?.digestFallback, true, "and latched");
		} finally {
			cleanup(h);
		}
	});
});

test("a load-failure fallback keeps its fresh conversation once the prompt reached it", async () => {
	await withEnv({ AGY_HANDOFF: "sync", AGY_SYSTEM_PROMPT: "off" }, async () => {
		const h = harness([bigReplyTurn(1), bigReplyTurn(2), bigReplyTurn(3), { conversationId: "conv-fresh", fireLoadFail: true }]);
		try {
			await outgrowOneMessage(h);
			const swap = h.loadFailInputs[0];
			assert.ok(swap?.contextBlock, "the fresh conversation got a digest");
			assert.ok(Buffer.byteLength(swap.contextBlock.text, "utf8") > 60_000, "the digest is all it knows, so it is not held to the per-turn cap");
			assert.ok(fits(swap), `inside one message (${messageBytes(swap)} bytes)`);
			assert.equal((await readRecord(h)).conversationId, "conv-fresh");
		} finally {
			cleanup(h);
		}
	});
});

test("a dispatch fallback over a rebuild opens a fresh conversation instead of the recorded one", async () => {
	await withEnv({ AGY_HANDOFF: "sync", AGY_SYSTEM_PROMPT: "on" }, async () => {
		// Turn 1 binds conv-F during setup and fails before its prompt, so the
		// record is invalidated and the next plan rebuilds instead of resuming
		// conv-F. When that rebuild overflows, the digest flow must not resume
		// conv-F either: it never received anything.
		const h = harness([{ conversationId: "conv-F", failBeforePrompt: true }, { conversationId: "conv-new" }]);
		try {
			const u1 = user(`u1 ${"a".repeat(ACP_MESSAGE_BUDGET_BYTES - 40_000)}`, 1);
			assert.equal(await runTurn(h, [u1], SYS), "error");
			const first = await readRecord(h);
			assert.equal(first.conversationId, "conv-F");
			assert.equal(first.sync?.invalidReason, "unconfirmed-turn", "the failed turn invalidated the record");

			assert.equal(await runTurn(h, [u1, user(`u2 ${"b".repeat(40_000)}`, 2)], SYS), "stop");
			assert.equal(logged<{ path?: string }>(h, "sync-budget-fallback")[0]?.path, "dispatch", "the rebuild overflowed at dispatch");
			const req = h.requests.at(-1)!;
			assert.equal(req.conversationId, null, "the turn opens a fresh conversation");
			assert.ok(req.prompt.includes("SYS-MARKER"), "with the system prompt");
			const record = await readRecord(h);
			assert.equal(record.conversationId, "conv-new", "the fresh conversation is bound");
			assert.equal(record.sync?.digestFallback, true, "and latched");
		} finally {
			cleanup(h);
		}
	});
});

test("a lone prompt past the 3 MiB outbound frame budget fails visibly instead of shipping", async () => {
	await withEnv({ AGY_HANDOFF: "sync", AGY_SYSTEM_PROMPT: "off" }, async () => {
		const h = harness([{ conversationId: "conv-big" }]);
		try {
			const huge = "x".repeat(3_200_000);
			assert.equal(await runTurn(h, [user(huge, 1)], ""), "error", "a text-only frame past 3 MiB is refused instead of silently truncated");
			assert.equal(h.requests.length, 0, "the oversized frame was not dispatched");
			const errLog = logged<{ error?: string }>(h, "turn-error").at(-1);
			assert.ok((errLog?.error ?? "").includes("outbound frame budget"), `expected frame-budget error, got ${errLog?.error}`);
		} finally {
			cleanup(h);
		}
	});
});

test("prompt text that fits the budget but leaves no room for a digest ships without one and without a warning", async () => {
	await withEnv({ AGY_HANDOFF: "digest", AGY_SYSTEM_PROMPT: "off" }, async () => {
		const h = harness([{ conversationId: "conv-1" }]);
		try {
			const prompt = "p".repeat(ACP_MESSAGE_BUDGET_BYTES - Math.floor(framing / 2));
			await runTurn(h, [foreignTurn("earlier", 1), user(prompt, 2)], "");
			const req = h.requests[0]!;
			const bytes = Buffer.byteLength(req.prompt, "utf8");
			assert.ok(bytes > ACP_MESSAGE_BUDGET_BYTES - framing && bytes <= ACP_MESSAGE_BUDGET_BYTES, `the prompt fits, the framing does not (${bytes} bytes)`);
			assert.equal(req.contextBlock, undefined, "no digest");
			assert.deepEqual(logged(h, "acp-message-over-budget"), [], "no warning for a message agy reads whole");
		} finally {
			cleanup(h);
		}
	});
});

test("digest mode on ACP shrinks the digest to fit the prompt into one message", async () => {
	await withEnv({ AGY_HANDOFF: "digest", AGY_SYSTEM_PROMPT: "off" }, async () => {
		// The history is many mid-size entries: the digest packs whole entries,
		// newest first, so only the room the prompt leaves (~10k of the 24k
		// cap) decides how many ship. A few huge entries would be dropped whole
		// by the packing and never exercise the room.
		const foreignTurns = (from: number): Message[] => Array.from({ length: 30 }, (_, i) => foreignTurn("h".repeat(1_000), from + i));
		const h = harness([{ conversationId: "conv-1" }, { conversationId: "conv-1" }]);
		try {
			const promptSize = ACP_MESSAGE_BUDGET_BYTES - 11_000;
			const first = [...foreignTurns(1), user(`q ${"p".repeat(promptSize)}`, 31)];
			await runTurn(h, first, "");
			const fresh = h.requests[0]!;
			assert.ok(fresh.contextBlock, "a digest still ships");
			assert.ok(fits(fresh), `the fresh message fits the budget (${messageBytes(fresh)} bytes)`);
			assert.ok(Buffer.byteLength(fresh.contextBlock.text, "utf8") > 8_000, "the room is used, not starved");

			// The bound turn: its delta digest and its as-if-fresh variant get the
			// same room beside the new prompt.
			await runTurn(h, [...first, ownTurn("ok", 32), ...foreignTurns(33), user(`d ${"e".repeat(promptSize)}`, 63)], "");
			const bound = h.requests[1]!;
			assert.equal(bound.conversationId, "conv-1", "the second turn is bound");
			assert.ok(bound.contextBlock, "the bound turn ships the foreign delta");
			assert.ok(fits(bound), `the bound message fits the budget (${messageBytes(bound)} bytes)`);
			assert.ok(bound.fallback?.contextBlock, "the bound turn carries the as-if-fresh digest");
			assert.ok(fits(bound.fallback), `the as-if-fresh variant fits the budget too (${messageBytes(bound.fallback)} bytes)`);
		} finally {
			cleanup(h);
		}
	});
});

test("digest mode on ACP counts bytes: a multibyte digest is cut to fit beside its prompt", async () => {
	await withEnv({ AGY_HANDOFF: "digest", AGY_SYSTEM_PROMPT: "off" }, async () => {
		// A 24k-character CJK digest needs about 70k bytes. Leave only 56k.
		const promptSize = ACP_MESSAGE_BUDGET_BYTES - 56_000;
		const cjk = "漢".repeat(1_000);
		const cjkHistory = (from: number): Message[] => Array.from({ length: 40 }, (_, i) => (i % 2 === 0 ? user(cjk, from + i) : foreignTurn(cjk, from + i)));
		const h = harness([{ conversationId: "conv-1" }, { conversationId: "conv-1" }]);
		try {
			const first = [...cjkHistory(1), user(`q ${"p".repeat(promptSize)}`, 41)];
			await runTurn(h, first, "");
			const fresh = h.requests[0]!;
			assert.ok(fresh.contextBlock, "a digest still ships");
			assert.ok(fresh.contextBlock.text.includes("漢漢漢"), "the multibyte history is what rides the block");
			assert.ok(messageBytes(fresh) <= ACP_MESSAGE_BUDGET_BYTES, `the fresh message fits in bytes (${messageBytes(fresh)})`);
			assert.ok(Buffer.byteLength(fresh.contextBlock.text, "utf8") > 30_000, "the room is used, not starved");

			// The bound turn: its delta digest and its as-if-fresh variant both fit.
			await runTurn(h, [...first, ...cjkHistory(42), user(`d ${"e".repeat(promptSize)}`, 82)], "");
			const bound = h.requests[1]!;
			assert.equal(bound.conversationId, "conv-1", "the second turn is bound");
			assert.ok(bound.contextBlock, "the bound turn ships the foreign delta");
			assert.ok(messageBytes(bound) <= ACP_MESSAGE_BUDGET_BYTES, `the bound message fits in bytes (${messageBytes(bound)})`);
			assert.ok(bound.fallback?.contextBlock, "the bound turn carries the as-if-fresh digest");
			assert.ok(messageBytes(bound.fallback) <= ACP_MESSAGE_BUDGET_BYTES, `the as-if-fresh variant fits in bytes (${messageBytes(bound.fallback)})`);
		} finally {
			cleanup(h);
		}
	});
});

test("the over-budget warning counts UTF-8 bytes: a CJK prompt under the char budget still warns", async () => {
	await withEnv({ AGY_HANDOFF: "digest", AGY_SYSTEM_PROMPT: "off" }, async () => {
		const h = harness([{ conversationId: "conv-1" }]);
		try {
			const big = "漢".repeat(Math.floor(ACP_MESSAGE_BUDGET_BYTES / 3) + 1);
			await runTurn(h, [user(big, 1)], "");
			const over = h.logs.find((l) => l.event === "acp-message-over-budget");
			assert.equal(over?.level, "warn", "the user is warned");
			assert.deepEqual(over?.data, { bytes: Buffer.byteLength(big), budget: ACP_MESSAGE_BUDGET_BYTES });
		} finally {
			cleanup(h);
		}
	});
});

test("an over-budget prompt of the user's own warns and advances the watermark, so the next turn does not re-ship it", async () => {
	await withEnv({ AGY_HANDOFF: "digest", AGY_SYSTEM_PROMPT: "off" }, async () => {
		// A prompt that fills the message leaves the digest no room: it is
		// skipped on purpose and the prompt ships alone. Holding the watermark for
		// that skip would offer the same message again, as an "[earlier user
		// message]" digest block, on the following turn.
		const h = harness([{ conversationId: "conv-1" }]);
		try {
			const first = [user("hello", 1)];
			await runTurn(h, first, "");

			const big = "z".repeat(ACP_MESSAGE_BUDGET_BYTES + 1);
			const second = [...first, ownTurn("hi", 2), user(big, 3)];
			await runTurn(h, second, "");
			const oversized = h.requests[1]!;
			assert.equal(oversized.conversationId, "conv-1", "the turn rides the bound conversation");
			assert.equal(oversized.contextBlock, undefined, "no digest beside a prompt that fills the message");
			const over = h.logs.filter((l) => l.event === "acp-message-over-budget");
			assert.equal(over.length, 1, "the user is warned once");
			assert.equal(over[0]!.level, "warn");
			assert.deepEqual(over[0]!.data, { bytes: Buffer.byteLength(big, "utf8"), budget: ACP_MESSAGE_BUDGET_BYTES });
			assert.equal((await readRecord(h)).lastMessageCount, second.length, "the watermark advanced past the shipped message");

			await runTurn(h, [...second, ownTurn("reply", 4), user("next", 5)], "");
			const next = h.requests[2]!;
			assert.ok(!(next.contextBlock?.text ?? "").includes("zzzz"), "the oversized message is not re-shipped as a digest block");
			assert.equal(h.logs.filter((l) => l.event === "acp-message-over-budget").length, 1, "a short prompt does not warn again");
		} finally {
			cleanup(h);
		}
	});
});

test("an ephemeral call never warns about an over-budget message", async () => {
	await withEnv({ AGY_HANDOFF: "digest", AGY_SYSTEM_PROMPT: "off" }, async () => {
		// pi's compaction and branch-summary calls (cacheRetention "none") and
		// cache-warming replays (disableContinuation) carry the material the
		// bridge serialized; the warning is for a user's own prompt.
		const h = harness([{ conversationId: "conv-e" }]);
		try {
			const big = [user("y".repeat(ACP_MESSAGE_BUDGET_BYTES + 1), 1)];
			await runTurn(h, big, "", { cacheRetention: "none" });
			await runTurn(h, big, "", { disableContinuation: true });
			assert.equal(h.requests.length, 2, "both calls shipped");
			assert.ok(!h.logs.some((l) => l.event === "acp-message-over-budget"), "ephemeral calls never warn");

			await runTurn(h, big, "");
			assert.equal(h.logs.filter((l) => l.event === "acp-message-over-budget").length, 1, "the same message from the session itself does");
		} finally {
			cleanup(h);
		}
	});
});

test("a first fallback turn that parks keeps the digest latch on its record", async () => {
	await withEnv({ AGY_HANDOFF: "sync", AGY_SYSTEM_PROMPT: "off" }, async () => {
		// With no record yet, the dispatch latch has nowhere to persist; the
		// digest settle writes it, but a turn that parks writes the binding
		// first. That record must carry the latch, or the next turn plans sync
		// again and re-discovers the same overflow.
		const h = harness([{ conversationId: "conv-x", park: "call-1" }, { conversationId: "conv-x" }]);
		try {
			const first = [user("y".repeat(ACP_MESSAGE_BUDGET_BYTES), 1), ownTurn("r", 2), user("question", 3)];
			assert.equal(await runTurn(h, first, ""), "toolUse", "the turn parked on its bridge call");
			assert.equal(logged<{ latched?: boolean }>(h, "sync-budget-fallback")[0]?.latched, true, "the history overflow latched");
			const parked = await readRecord(h);
			assert.equal(parked.conversationId, "conv-x", "the park persisted the binding");
			assert.equal(parked.sync?.digestFallback, true, "the latch rides the park-time record");

			// pi runs the tool and re-enters; the next fresh turn stays on digest.
			const resumed = [...first, toolUseTurn("call-1", 4), toolOutput("call-1", "done", 5)];
			assert.equal(await runTurn(h, resumed, ""), "stop", "the continuation settled");
			await runTurn(h, [...resumed, ownTurn("ok", 6), user("next", 7)], "");
			assert.equal(h.requests[1]!.conversationId, "conv-x", "the digest flow reuses the parked binding");
			assert.equal(h.logs.filter((l) => l.event === "sync-plan").length, 1, "the latched session never plans sync again");
		} finally {
			cleanup(h);
		}
	});
});

test("a load failure whose fresh digest turn parks settles its continuation on the digest flow", async () => {
	await withEnv({ AGY_HANDOFF: "sync", AGY_SYSTEM_PROMPT: "off" }, async () => {
		// The fallen-back turn ran digest-shaped: agy's fresh conversation got a
		// digest, not the history. Its continuation must settle that way too; a
		// sync terminal would checkpoint the whole transcript as delivered.
		const h = harness([bigReplyTurn(1), bigReplyTurn(2), bigReplyTurn(3), { conversationId: "conv-fresh", fireLoadFail: true, park: "call-1" }]);
		try {
			const { transcript, reason } = await outgrowOneMessage(h);
			assert.equal(reason, "toolUse", "the fresh-digest turn parked on its bridge call");
			assert.equal(logged<{ path?: string }>(h, "sync-budget-fallback")[0]?.path, "session-load", "the rebuild overflowed");
			const parked = await readRecord(h);
			assert.equal(parked.conversationId, "conv-fresh", "the park persisted the fresh binding");
			assert.equal(parked.sync?.digestFallback, true, "the latch rides the park-time record");
			assert.ok(parked.sync?.invalidReason, "the park-time record is invalidated");

			const resumed = [...transcript, toolUseTurn("call-1", 100), toolOutput("call-1", "done", 101)];
			const before = h.logs.length;
			assert.equal(await runTurn(h, resumed, ""), "stop", "the continuation settled");
			assert.ok(!logged<{ settled?: string }>(h, "sync-settle", before).some((d) => d.settled === "terminal"), "the continuation never settles as a sync terminal");
			const record = await readRecord(h);
			assert.equal(record.sync?.digestFallback, true, "the latch survives the continuation");
			assert.ok(record.sync?.invalidReason, "the record stays invalidated");
			assert.notDeepEqual(record.sync?.checkpoint, historyCheckpoint(projectHistory(resumed)), "no checkpoint claims the history the fresh conversation never received");
		} finally {
			cleanup(h);
		}
	});
});

test("a system prompt that fills the message warns with the whole message's size and skips the digest", async () => {
	await withEnv({ AGY_HANDOFF: "digest", AGY_SYSTEM_PROMPT: "on" }, async () => {
		// The user's text is short; the system prompt sent with it on a fresh
		// conversation fills the message, so the digest has no room. The warning
		// must fire on what agy receives, not on the user's text alone.
		const h = harness([{ conversationId: "conv-1" }]);
		try {
			await runTurn(h, [foreignTurn("earlier", 1), user("hi", 2)], "S".repeat(ACP_MESSAGE_BUDGET_BYTES));
			const req = h.requests[0]!;
			assert.ok(req.prompt.includes("SSSS") && req.prompt.endsWith("hi"), "the system prompt and the question ship");
			assert.equal(req.contextBlock, undefined, "no digest beside a full message");
			assert.deepEqual(
				logged(h, "acp-message-over-budget"),
				[{ bytes: Buffer.byteLength(req.prompt, "utf8"), budget: ACP_MESSAGE_BUDGET_BYTES }],
				"the warning measures the composed message",
			);
		} finally {
			cleanup(h);
		}
	});
});

test("compaction clears the digest latch, and the next turn plans sync again", async () => {
	await withEnv({ AGY_HANDOFF: "sync", AGY_SYSTEM_PROMPT: "off" }, async () => {
		const h = harness([{ conversationId: "conv-x" }, { conversationId: "conv-y" }]);
		try {
			await runTurn(h, [user("y".repeat(ACP_MESSAGE_BUDGET_BYTES), 1), ownTurn("r", 2), user("question", 3)], "");
			assert.equal((await readRecord(h)).sync?.digestFallback, true, "the overflow latched");
			const key = Object.keys(JSON.parse(fs.readFileSync(path.join(h.dir, "sessions.json"), "utf8")))[0]!;
			assert.equal(rotateSessionOnCompaction(h.store, key), "conv-x", "compaction rotates the latched record");

			await runTurn(h, [user("summary of the earlier work", 10), user("after", 11)], "");
			assert.equal(logged(h, "sync-plan").length, 2, "sync plans again after compaction");
			assert.equal(logged(h, "sync-budget-fallback").length, 1, "the compacted history fits");
			const record = await readRecord(h);
			assert.equal(record.conversationId, "conv-y");
			assert.ok(record.sync?.checkpoint && !record.sync.digestFallback, "the new record carries a checkpoint and no latch");
		} finally {
			cleanup(h);
		}
	});
});

const framing = Buffer.byteLength(acpDigest.block(""), "utf8");

test("acpDigest.chars: the per-turn cap, shrunk to the bytes the prompt text leaves in one ACP message", () => {
	assert.equal(acpDigest.chars(0, 24_000), 24_000);
	assert.equal(acpDigest.chars(ACP_MESSAGE_BUDGET_BYTES - 6_000, 24_000), 6_000 - framing);
	assert.equal(acpDigest.chars(ACP_MESSAGE_BUDGET_BYTES - framing, 24_000), null);
	assert.equal(acpDigest.chars(10_000, ACP_MESSAGE_BUDGET_BYTES), ACP_MESSAGE_BUDGET_BYTES - 10_000 - framing);
});

test("acpDigest.builder: a multibyte digest is rebuilt until its bytes fit the message", () => {
	// 3 UTF-8 bytes per char: a char budget equal to the byte room would
	// ship about three times the bytes agy reads.
	const msgs = Array.from({ length: 12 }, (_, i) => user(`${i} ${"漢".repeat(8_000)}`));
	const promptBytes = 10_000;
	const maxChars = acpDigest.chars(promptBytes, ACP_MESSAGE_BUDGET_BYTES)!;
	const naive = buildContextDigestResult(msgs, 0, { bound: false, maxChars, end: msgs.length }).text;
	assert.equal(acpDigest.fits(naive, promptBytes), false, "the char budget alone overshoots");
	const fitted = acpDigest.builder(promptBytes)(msgs, 0, { bound: false, maxChars, end: msgs.length }).text;
	assert.ok(fitted.includes("11 漢"), "the newest message survives");
	assert.ok(acpDigest.fits(fitted, promptBytes), "the rebuilt digest fits");
	assert.ok(Buffer.byteLength(fitted, "utf8") > (ACP_MESSAGE_BUDGET_BYTES - promptBytes - framing) / 2, "the room is used, not starved");
});

test("acpDigest.builder shrinks from the text it built when whole entries leave it under the cap", () => {
	// /handoff's cap is the whole budget. Entries are packed whole, so the
	// built text sits well under the char cap: a retry that scales the cap
	// keeps rebuilding the same three entries (86.5k bytes against 85.7k of
	// room) and the digest is dropped.
	const msgs = Array.from({ length: 12 }, (_, i) => user(`${i} ${"漢".repeat(9_600)}`));
	const promptBytes = ACP_MESSAGE_BUDGET_BYTES - 86_000;
	const maxChars = acpDigest.chars(promptBytes, ACP_MESSAGE_BUDGET_BYTES)!;
	const fitted = acpDigest.builder(promptBytes)(msgs, 0, { bound: false, maxChars, end: msgs.length }).text;
	assert.ok(acpDigest.fits(fitted, promptBytes), `the digest fits (${Buffer.byteLength(fitted, "utf8")} bytes)`);
	assert.ok(fitted.includes("11 漢"), "the newest message survives");
});

test("sync accepts 160,000 UTF-8 bytes of history plus prompt and refuses 160,001", () => {
	const sync = new AcpHistorySync([user("漢".repeat(50_000), 1), ownTurn("ok", 2), user("question", 3)]);
	const history = sync.inputFor({ prompt: "question" }).contextBlock!;
	const prompt = "p".repeat(160_000 - Buffer.byteLength(history.text));
	const exact = sync.inputFor({ prompt });
	assert.equal(exact.prompt, prompt);
	assert.equal(exact.contextBlock?.text, history.text);
	assert.throws(() => sync.inputFor({ prompt: `${prompt}!` }), MessageBudgetError);
});

test("sync inputFor refuses owed history past the message budget, counted in UTF-8 bytes", () => {
	const owing = (first: string) => new AcpHistorySync([user(first, 1), ownTurn("ok", 2), user("question", 3)], undefined);
	assert.ok(owing("small").inputFor({ prompt: "question" }).contextBlock, "small history ships as a block");
	assert.throws(() => owing("x".repeat(ACP_MESSAGE_BUDGET_BYTES)).inputFor({ prompt: "question" }), MessageBudgetError);
	// Under the budget in chars, three times over it in bytes.
	assert.throws(() => owing("漢".repeat(ACP_MESSAGE_BUDGET_BYTES / 2)).inputFor({ prompt: "question" }), MessageBudgetError);
});

test("sync inputFor ships a prompt of the user's own past the budget when no history is owed", () => {
	const input = new AcpHistorySync([user("hello", 1)], undefined).inputFor({ prompt: "x".repeat(ACP_MESSAGE_BUDGET_BYTES + 1) });
	assert.equal(input.contextBlock, undefined);
	assert.equal(input.prompt.length, ACP_MESSAGE_BUDGET_BYTES + 1);
});

test("sync inputFor packs history images past the 3 MiB frame budget onto disk instead of failing", () => {
	// The text fits the message budget; the oversized history image is offloaded
	// to a staged file so the frame stays under 3 MiB without silent truncation.
	const stageRoot = fs.mkdtempSync(path.join(os.tmpdir(), "agy-budget-img-"));
	const prevTmpdir = process.env.TMPDIR;
	process.env.TMPDIR = stageRoot;
	try {
		const shot: Message = {
			role: "user",
			content: [{ type: "text", text: "see this" }, { type: "image", data: "A".repeat(3 * 1024 * 1024), mimeType: "image/png" }],
			timestamp: 1,
		};
		const sync = new AcpHistorySync([shot, ownTurn("ok", 2), user("question", 3)], undefined);
		const input = sync.inputFor({ prompt: "question" });
		assert.equal(input.images, undefined, "the oversized history image was offloaded from inline blocks");
		assert.ok(input.contextBlock?.text.includes("stagedPath"), "history points at the staged image file");
		assert.ok(measurePromptFrame(input) <= OUTBOUND_FRAME_BUDGET_BYTES, "packed frame fits the 3 MiB outbound budget");
	} finally {
		if (prevTmpdir === undefined) delete process.env.TMPDIR;
		else process.env.TMPDIR = prevTmpdir;
		fs.rmSync(stageRoot, { recursive: true, force: true });
	}
});
