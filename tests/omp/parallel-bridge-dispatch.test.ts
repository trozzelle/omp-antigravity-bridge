// Parallel bridged tool calls (agy 1.6.2 runs up to 16 parallel-safe calls in
// one turn): multiple tools/call requests enter ToolRoundTrips.onToolCall at
// once while drainTurn emits one toolUse per streamSimple pass. Queued siblings
// sitting in turn.buffer must not arm their per-tool escalation clock before
// dispatch, must fail cleanly (settling any pre-dispatch escalation as failed
// without recording an unconsumable tombstone) if the turn closes before they
// are popped, and must be skipped if they already died while queued.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Api, AssistantMessage, Message, Model, SimpleStreamOptions, TranscriptContext } from "@earendil-works/pi-ai";
import {
	ToolRoundTrips,
	createStreamSimple,
	type BridgeCallResultShape,
	type BridgeEscalation,
} from "../../src/provider.js";
import { SessionStore } from "../../src/sessions.js";
import type { DriverActivity, TurnDriver, TurnHandle, TurnOutcome } from "../../src/driver-types.js";
import { __setHostForTests } from "../../src/omp/host.js";
import { OMP_TOOLS } from "./fixtures/omp-context.js";

const MODEL = {
	id: "gemini-4-hydrogen",
	name: "Gemini 4 Hydrogen",
	api: "antigravity",
	provider: "antigravity",
	baseUrl: "local://agy",
	reasoning: true,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 1_000_000,
	maxTokens: 65_536,
} as unknown as Model<Api>;

interface ActiveSlot {
	buffer: DriverActivity[];
	wake: Array<() => void>;
	closed: boolean;
	outcome: Promise<TurnOutcome>;
	resolveOutcome: (o: TurnOutcome) => void;
	push: (a: DriverActivity) => void;
	next: () => Promise<DriverActivity | null>;
}

class QueuedTurnDriver implements TurnDriver {
	onTurnEnd: ((outcome: TurnOutcome) => void) | undefined = undefined;
	#active: ActiveSlot | null = null;
	#onRun?: (h: TurnHandle) => void;

	constructor(onRun?: (h: TurnHandle) => void) {
		this.#onRun = onRun;
	}

	#makeHandle(a: ActiveSlot): TurnHandle {
		// Mirror AcpDriver and StreamDriver: allocate a fresh TurnHandle wrapper
		// on every run()/reentry()/activeHandle read while sharing one outcome
		// promise per ActiveTurn.
		return {
			id: "turn-parallel",
			outcome: a.outcome,
			next: a.next,
			pushExternal: a.push,
		};
	}

	get state() {
		return this.#active ? ("running" as const) : ("ready" as const);
	}
	get activeHandle(): TurnHandle | null {
		return this.#active && !this.#active.closed ? this.#makeHandle(this.#active) : null;
	}
	snapshot() {
		return {
			engine: "acp" as const,
			state: this.state,
			conversationId: "conv-parallel",
			stats: {
				spawns: 1,
				turns: 1,
				reused: 0,
				recycles: 0,
				recycleReasons: {},
			},
			lifecycle: [],
		};
	}
	kickIdle(): void {}
	reentry(): TurnHandle | null {
		return this.#active && !this.#active.closed ? this.#makeHandle(this.#active) : null;
	}
	async run(): Promise<TurnHandle> {
		const buffer: DriverActivity[] = [];
		let wake: Array<() => void> = [];
		let closed = false;
		let resolveOutcome!: (o: TurnOutcome) => void;
		const outcome = new Promise<TurnOutcome>((r) => {
			resolveOutcome = r;
		});
		const push = (a: DriverActivity) => {
			if (closed) return;
			buffer.push(a);
			const w = wake;
			wake = [];
			for (const fn of w) fn();
		};
		const next = async () => {
			for (;;) {
				if (buffer.length > 0) return buffer.shift()!;
				if (closed) return null;
				await new Promise<void>((r) => wake.push(r));
			}
		};
		const active = {
			buffer,
			get wake() {
				return wake;
			},
			set wake(v) {
				wake = v;
			},
			get closed() {
				return closed;
			},
			set closed(v) {
				closed = v;
			},
			outcome,
			resolveOutcome,
			push,
			next,
		};
		this.#active = active;
		const handle = this.#makeHandle(active);
		setTimeout(() => this.#onRun?.(this.#makeHandle(active)), 0);
		return handle;
	}
	finishTurn(text = "DONE"): void {
		const a = this.#active;
		if (!a || a.closed) return;
		a.push({ type: "text", delta: text });
		a.closed = true;
		const w = a.wake;
		a.wake = [];
		for (const fn of w) fn();
		const out: TurnOutcome = {
			conversationId: "conv-parallel",
			status: "OK",
			response: text,
			finished: true,
			aborted: false,
		};
		this.#active = null;
		a.resolveOutcome(out);
		this.onTurnEnd?.(out);
	}
	async close(_reason?: string, cause?: string): Promise<void> {
		const a = this.#active;
		if (!a || a.closed) return;
		a.closed = true;
		const w = a.wake;
		a.wake = [];
		for (const fn of w) fn();
		const out: TurnOutcome = {
			conversationId: "conv-parallel",
			status: "ERROR",
			response: "",
			error: cause ? `recycled mid-turn (${cause})` : "closed",
			finished: true,
			aborted: false,
		};
		this.#active = null;
		a.resolveOutcome(out);
		this.onTurnEnd?.(out);
	}
}

function ctx(messages: Message[]): TranscriptContext {
	return { messages, tools: OMP_TOOLS } as unknown as TranscriptContext;
}

function userMsg(text: string): Message {
	return { role: "user", content: [{ type: "text", text }], timestamp: Date.now() };
}

function toolResultMsg(toolCallId: string, toolName: string, text: string): Message {
	return {
		role: "toolResult",
		toolCallId,
		toolName,
		content: [{ type: "text", text }],
		isError: false,
		timestamp: Date.now(),
	};
}

async function drainMessage(stream: ReturnType<ReturnType<typeof createStreamSimple>>): Promise<AssistantMessage> {
	let terminal: AssistantMessage | undefined;
	for await (const ev of stream) {
		if (ev.type === "done") terminal = ev.message;
		if (ev.type === "error") terminal = ev.error;
	}
	if (!terminal) throw new Error("stream ended without terminal event");
	return terminal;
}

function toolCallsOf(msg: AssistantMessage): Array<{ id: string; name: string }> {
	return msg.content
		.filter((b): b is Extract<AssistantMessage["content"][number], { type: "toolCall" }> => b.type === "toolCall")
		.map((b) => ({ id: b.id, name: b.name }));
}

const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

let tmpDir: string;
let stores: SessionStore[] = [];

function makeStore(): SessionStore {
	const store = new SessionStore(path.join(tmpDir, "sessions.json"));
	stores.push(store);
	return store;
}

beforeEach(() => {
	__setHostForTests("omp");
	tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-parallel-bridge-"));
	stores = [];
});

afterEach(async () => {
	await Promise.all(stores.map((s) => s.flush()));
	stores = [];
	__setHostForTests(undefined);
	fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe("parallel bridged tool dispatch tracking", () => {
	it("defers per-tool escalation for queued siblings until they are actually dispatched", async () => {
		let call1Promise!: Promise<BridgeCallResultShape | BridgeEscalation>;
		let call2Promise!: Promise<BridgeCallResultShape | BridgeEscalation>;
		let rt!: ToolRoundTrips;

		const driver = new QueuedTurnDriver(() => {
			// Confirm production wrapper behavior: activeHandle returns fresh wrappers.
			expect(driver.activeHandle).not.toBe(driver.activeHandle);
			// agy 1.6.2 launches two parallel bridged calls in the same step:
			// call-1 (task: 350ms window) and call-2 (read: 80ms window).
			call1Promise = rt.onToolCall("call-1", "task", { prompt: "work" }, new AbortController().signal);
			call2Promise = rt.onToolCall("call-2", "read", { path: "a.txt" }, new AbortController().signal);
		});
		rt = new ToolRoundTrips(driver, undefined, {
			escalateAfterMs: (name) => (name === "task" ? 350 : 80),
			preDispatchEscalateMs: 600,
		});
		driver.onTurnEnd = () => rt.failAll("turn ended");

		const store = makeStore();
		const streamSimple = createStreamSimple({
			entries: [{ id: MODEL.id, full: "gemini-4-hydrogen-medium" }],
			store,
			driver,
			acpDriver: driver,
			engine: "acp",
			roundTrips: rt,
		});
		const opts = { cwd: tmpDir, sessionId: "sess-1" } as unknown as SimpleStreamOptions;
		const transcript: Message[] = [userMsg("run both")];

		// Pass 1 dispatches only call-1; call-2 stays queued in turn.buffer.
		const pass1 = await drainMessage(streamSimple(MODEL, ctx(transcript), opts));
		expect(pass1.stopReason).toBe("toolUse");
		expect(toolCallsOf(pass1)).toEqual([{ id: "call-1", name: "task" }]);

		// Wait past call-2's 80ms ordinary-tool threshold while call-1 is still running.
		await wait(120);
		expect(rt.poll("call-1")).toBeUndefined();
		expect(rt.poll("call-2")).toBeUndefined();

		// Finish call-1: pass 2 resolves call-1 directly and now dispatches call-2.
		transcript.push(pass1, toolResultMsg("call-1", "task", "TASK_DONE"));
		const pass2 = await drainMessage(streamSimple(MODEL, ctx(transcript), opts));
		expect(pass2.stopReason).toBe("toolUse");
		expect(toolCallsOf(pass2)).toEqual([{ id: "call-2", name: "read" }]);

		const res1 = (await call1Promise) as BridgeCallResultShape;
		expect("escalated" in res1).toBe(false);
		expect(res1.content[0]?.text).toBe("TASK_DONE");

		// Call-2 resolves quickly after dispatch -> direct HTTP response, no poll handle.
		transcript.push(pass2, toolResultMsg("call-2", "read", "FILE_BODY"));
		const pass3Promise = drainMessage(streamSimple(MODEL, ctx(transcript), opts));
		queueMicrotask(() => driver.finishTurn("ALL_OK"));
		const pass3 = await pass3Promise;
		expect(pass3.stopReason).toBe("stop");

		const res2 = (await call2Promise) as BridgeCallResultShape;
		expect("escalated" in res2).toBe(false);
		expect(res2.content[0]?.text).toBe("FILE_BODY");
		expect(rt.poll("call-2")).toBeUndefined();
	});

	it("fails undispatched escalated siblings on turn close instead of stranding them as running", async () => {
		let call1Promise!: Promise<BridgeCallResultShape | BridgeEscalation>;
		let call2Promise!: Promise<BridgeCallResultShape | BridgeEscalation>;
		let rt!: ToolRoundTrips;

		const driver = new QueuedTurnDriver(() => {
			call1Promise = rt.onToolCall("call-1", "bash", { command: "sleep 10" }, new AbortController().signal);
			call2Promise = rt.onToolCall("call-2", "read", { path: "b.txt" }, new AbortController().signal);
		});
		rt = new ToolRoundTrips(driver, undefined, {
			escalateAfterMs: 15,
			preDispatchEscalateMs: 30,
		});
		driver.onTurnEnd = () => rt.failAll("antigravity turn ended with an unresolved pi tool call");

		const store = makeStore();
		const streamSimple = createStreamSimple({
			entries: [{ id: MODEL.id, full: "gemini-4-hydrogen-medium" }],
			store,
			driver,
			acpDriver: driver,
			engine: "acp",
			roundTrips: rt,
		});
		const opts = { cwd: tmpDir, sessionId: "sess-2" } as unknown as SimpleStreamOptions;
		const pass1 = await drainMessage(streamSimple(MODEL, ctx([userMsg("run both")]), opts));
		expect(toolCallsOf(pass1)).toEqual([{ id: "call-1", name: "bash" }]);

		// Wait long enough for call-1 (dispatched) AND call-2 (queued pre-dispatch
		// HTTP safety cap) to both answer STILL RUNNING.
		expect(await call1Promise).toEqual({ escalated: true, callId: "call-1", name: "bash" });
		expect(await call2Promise).toEqual({ escalated: true, callId: "call-2", name: "read" });
		expect(rt.poll("call-1")?.state).toBe("running");
		expect(rt.poll("call-2")?.state).toBe("running");

		// A poll waiter on call-2 must wake immediately when the turn closes.
		let call2WaiterWoke = false;
		const call2Waiter = rt.waitForSettle("call-2", 5_000).then(() => {
			call2WaiterWoke = true;
		});

		// Turn closes before call-1 finishes (e.g. compaction preempt or turn-end handoff):
		// turn.buffer is lost, so call-2 will never reach OMP.
		await driver.close("recycle", "compaction");
		await call2Waiter;

		// Dispatched call-1 is spared (OMP is still running it).
		expect(rt.poll("call-1")?.state).toBe("running");
		expect(rt.pendingIds).toEqual(["call-1"]);

		// Undispatched call-2 settles as failed immediately and records no tombstone.
		expect(call2WaiterWoke).toBe(true);
		expect(rt.poll("call-2")?.state).toBe("failed");
		expect(rt.poll("call-2")?.reason).toMatch(/unresolved pi tool call/);
		expect(rt.deadIds).toEqual([]);

		// Dispatched call-1 still settles cleanly when OMP finishes it.
		expect(rt.resolve("call-1", "BASH_DONE", false)).toBe(true);
		expect(rt.poll("call-1")?.state).toBe("done");
	});

	it("marks a pre-dispatch escalated sibling dispatched once popped so later turn close spares it", async () => {
		let call1Promise!: Promise<BridgeCallResultShape | BridgeEscalation>;
		let call2Promise!: Promise<BridgeCallResultShape | BridgeEscalation>;
		let rt!: ToolRoundTrips;

		const driver = new QueuedTurnDriver(() => {
			call1Promise = rt.onToolCall("call-1", "bash", {}, new AbortController().signal);
			call2Promise = rt.onToolCall("call-2", "read", {}, new AbortController().signal);
		});
		rt = new ToolRoundTrips(driver, undefined, {
			escalateAfterMs: 15,
			preDispatchEscalateMs: 30,
		});
		driver.onTurnEnd = () => rt.failAll("turn ended");

		const store = makeStore();
		const streamSimple = createStreamSimple({
			entries: [{ id: MODEL.id, full: "gemini-4-hydrogen-medium" }],
			store,
			driver,
			acpDriver: driver,
			engine: "acp",
			roundTrips: rt,
		});
		const opts = { cwd: tmpDir, sessionId: "sess-3" } as unknown as SimpleStreamOptions;
		const transcript: Message[] = [userMsg("run both")];
		const pass1 = await drainMessage(streamSimple(MODEL, ctx(transcript), opts));

		expect(await call1Promise).toEqual({ escalated: true, callId: "call-1", name: "bash" });
		expect(await call2Promise).toEqual({ escalated: true, callId: "call-2", name: "read" });

		// Turn stays open: call-1 finishes and pass 2 dispatches call-2 to OMP.
		transcript.push(pass1, toolResultMsg("call-1", "bash", "DONE_1"));
		const pass2 = await drainMessage(streamSimple(MODEL, ctx(transcript), opts));
		expect(toolCallsOf(pass2)).toEqual([{ id: "call-2", name: "read" }]);

		// Now the turn closes while OMP is actively executing call-2 -> must be spared!
		await driver.close("recycle", "compaction");
		expect(rt.poll("call-2")?.state).toBe("running");
		expect(rt.resolve("call-2", "DONE_2", false)).toBe(true);
		expect(rt.poll("call-2")?.state).toBe("done");
		expect(rt.poll("call-2")?.text).toBe("DONE_2");
	});

	it("skips a queued sibling whose HTTP client aborted before dispatch and records no tombstone", async () => {
		const abort2 = new AbortController();
		let call1Promise!: Promise<BridgeCallResultShape | BridgeEscalation>;
		let call2Settled!: Promise<string>;
		let rt!: ToolRoundTrips;

		const driver = new QueuedTurnDriver(() => {
			call1Promise = rt.onToolCall("call-1", "read", { path: "a.txt" }, new AbortController().signal);
			call2Settled = rt.onToolCall("call-2", "read", { path: "b.txt" }, abort2.signal).then(
				() => "resolved",
				() => "rejected",
			);
		});
		rt = new ToolRoundTrips(driver, undefined, { escalateAfterMs: 5_000 });
		driver.onTurnEnd = () => rt.failAll("turn ended");

		const store = makeStore();
		const streamSimple = createStreamSimple({
			entries: [{ id: MODEL.id, full: "gemini-4-hydrogen-medium" }],
			store,
			driver,
			acpDriver: driver,
			engine: "acp",
			roundTrips: rt,
		});
		const opts = { cwd: tmpDir, sessionId: "sess-4" } as unknown as SimpleStreamOptions;
		const transcript: Message[] = [userMsg("run both")];
		const pass1 = await drainMessage(streamSimple(MODEL, ctx(transcript), opts));
		expect(toolCallsOf(pass1)).toEqual([{ id: "call-1", name: "read" }]);

		// Call-2 aborts while still queued in turn.buffer behind call-1.
		abort2.abort();
		expect(await call2Settled).toBe("rejected");
		expect(rt.deadIds).toEqual([]);

		// Pass 2 resolves call-1, drains and skips stale call-2, and finishes cleanly.
		transcript.push(pass1, toolResultMsg("call-1", "read", "A_BODY"));
		const pass2Promise = drainMessage(streamSimple(MODEL, ctx(transcript), opts));
		queueMicrotask(() => driver.finishTurn("ONLY_A"));
		const pass2 = await pass2Promise;
		expect(pass2.stopReason).toBe("stop");
		expect(toolCallsOf(pass2)).toEqual([]);
		expect(((await call1Promise) as BridgeCallResultShape).content[0]?.text).toBe("A_BODY");
	});

	it("dropPending without includeEscalated drops undispatched escalated entries while sparing dispatched ones", async () => {
		let call1Promise!: Promise<BridgeCallResultShape | BridgeEscalation>;
		let call2Promise!: Promise<BridgeCallResultShape | BridgeEscalation>;
		let rt!: ToolRoundTrips;

		const driver = new QueuedTurnDriver(() => {
			call1Promise = rt.onToolCall("call-1", "bash", {}, new AbortController().signal);
			call2Promise = rt.onToolCall("call-2", "read", {}, new AbortController().signal);
		});
		rt = new ToolRoundTrips(driver, undefined, {
			escalateAfterMs: 15,
			preDispatchEscalateMs: 30,
		});

		const store = makeStore();
		const streamSimple = createStreamSimple({
			entries: [{ id: MODEL.id, full: "gemini-4-hydrogen-medium" }],
			store,
			driver,
			acpDriver: driver,
			engine: "acp",
			roundTrips: rt,
		});
		const opts = { cwd: tmpDir, sessionId: "sess-5" } as unknown as SimpleStreamOptions;
		await drainMessage(streamSimple(MODEL, ctx([userMsg("run both")]), opts));

		expect(await call1Promise).toEqual({ escalated: true, callId: "call-1", name: "bash" });
		expect(await call2Promise).toEqual({ escalated: true, callId: "call-2", name: "read" });

		expect(rt.dropPending("agent end")).toBe(1);
		expect(rt.poll("call-1")?.state).toBe("running");
		expect(rt.poll("call-2")).toBeUndefined();
		expect(rt.pendingIds).toEqual(["call-1"]);

		// Clean up call-1 timer.
		rt.dropPending("cleanup", { includeEscalated: true });
	});

	it("arms the shorter per-tool escalation clock once a queued sibling is dispatched", async () => {
		let call1Promise!: Promise<BridgeCallResultShape | BridgeEscalation>;
		let call2Promise!: Promise<BridgeCallResultShape | BridgeEscalation>;
		let rt!: ToolRoundTrips;

		const driver = new QueuedTurnDriver(() => {
			call1Promise = rt.onToolCall("call-1", "task", {}, new AbortController().signal);
			call2Promise = rt.onToolCall("call-2", "read", {}, new AbortController().signal);
		});
		rt = new ToolRoundTrips(driver, undefined, {
			escalateAfterMs: (name) => (name === "task" ? 400 : 40),
			preDispatchEscalateMs: 800,
		});
		driver.onTurnEnd = () => rt.failAll("turn ended");

		const store = makeStore();
		const streamSimple = createStreamSimple({
			entries: [{ id: MODEL.id, full: "gemini-4-hydrogen-medium" }],
			store,
			driver,
			acpDriver: driver,
			engine: "acp",
			roundTrips: rt,
		});
		const opts = { cwd: tmpDir, sessionId: "sess-6" } as unknown as SimpleStreamOptions;
		const transcript: Message[] = [userMsg("run both")];

		const pass1 = await drainMessage(streamSimple(MODEL, ctx(transcript), opts));
		expect(toolCallsOf(pass1)).toEqual([{ id: "call-1", name: "task" }]);

		// Stay past call-2's 40ms per-tool clock while queued: still unescalated.
		await wait(70);
		expect(rt.poll("call-2")).toBeUndefined();

		// Dispatch call-2, then stall past its 40ms post-dispatch window (well
		// below the 800ms pre-dispatch safety cap): call-2 must escalate now.
		transcript.push(pass1, toolResultMsg("call-1", "task", "TASK_OK"));
		const pass2 = await drainMessage(streamSimple(MODEL, ctx(transcript), opts));
		expect(toolCallsOf(pass2)).toEqual([{ id: "call-2", name: "read" }]);
		expect(((await call1Promise) as BridgeCallResultShape).content[0]?.text).toBe("TASK_OK");

		const started = Date.now();
		expect(await call2Promise).toEqual({ escalated: true, callId: "call-2", name: "read" });
		expect(Date.now() - started).toBeLessThan(400);
		expect(rt.poll("call-2")?.state).toBe("running");

		rt.dropPending("cleanup", { includeEscalated: true });
	});
});
