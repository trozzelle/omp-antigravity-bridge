// toolChoice "none": the caller runs no tool loop (OMP's /handoff, OMP's
// forced-text turns). A bridge call parked into a toolUse ended the reply
// with no text, so OMP's handoff failed with "produced no content". The
// provider refuses the bridge call in-turn instead, and agy's model answers
// in text.
//
// Run: npm test

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, test } from "vitest";
import { normalizeContext, type Api, type Model, type SimpleStreamOptions } from "@earendil-works/pi-ai";
import {
	ToolRoundTrips,
	TOOLS_DISABLED_NOTE,
	TOOLS_DISABLED_RESULT,
	WrapperReplay,
	createStreamSimple,
	type BridgeCallResultShape,
	type BridgeEscalation,
} from "../src/provider.js";
import type { ApprovalDecision } from "../src/mcp-server.js";
import { SessionStore } from "../src/sessions.js";
import type {
	DriverActivity,
	DriverSnapshot,
	DriverTurnRequest,
	TurnDriver,
	TurnHandle,
	TurnOutcome,
} from "../src/driver-types.js";

const model: Model<Api> = {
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

/** A turn whose model calls a bridge tool through the real round-trip store
 *  (the MCP server's path), then writes `reply` once the call settles. */
class BridgeCallingDriver implements TurnDriver {
	readonly requests: DriverTurnRequest[] = [];
	readonly state = "idle" as const;
	activeHandle: TurnHandle | null = null;
	roundTrips!: ToolRoundTrips;
	bridged?: Promise<BridgeCallResultShape | BridgeEscalation>;

	constructor(protected readonly reply: string) {}

	async run(request: DriverTurnRequest): Promise<TurnHandle> {
		this.requests.push(request);
		const queue: DriverActivity[] = [];
		const outcome: TurnOutcome = { status: "OK", response: this.reply, finished: true, aborted: false, conversationId: "conv-1" };
		const handle: TurnHandle = {
			id: "turn-1",
			outcome: Promise.resolve(outcome),
			next: async () => queue.shift() ?? null,
			pushExternal: (a) => queue.push(a),
		};
		this.activeHandle = handle;
		this.bridged = this.roundTrips.onToolCall("call-1", "read", { path: "README.md" }, new AbortController().signal);
		this.bridged.catch(() => undefined);
		queue.push({ type: "text", delta: this.reply });
		return handle;
	}

	reentry(): TurnHandle | null {
		return null;
	}

	kickIdle(): void {}

	set onTurnEnd(_fn: ((outcome: TurnOutcome) => void) | undefined) {}

	snapshot(): DriverSnapshot {
		return { state: "idle", stats: { spawns: 0, turns: 0, reused: 0, recycles: 0, recycleReasons: {} }, lifecycle: [] };
	}

	async close(): Promise<void> {}
}

const tempStores: Array<{ dir: string; store: SessionStore }> = [];
function tempStore(): SessionStore {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-toolchoice-"));
	const store = new SessionStore(path.join(dir, "sessions.json"));
	tempStores.push({ dir, store });
	return store;
}
afterAll(async () => {
	// Flush first: a pending write would recreate the removed directory.
	for (const { dir, store } of tempStores.splice(0)) {
		await store.flush();
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

async function handoffTurn(toolChoice: SimpleStreamOptions["toolChoice"]) {
	const driver = new BridgeCallingDriver("## Goal\nShip phase 2.");
	const roundTrips = new ToolRoundTrips(driver);
	driver.roundTrips = roundTrips;
	const streamSimple = createStreamSimple({
		entries: [{ full: "gemini-3.6-flash", id: "gemini-flash" }],
		store: tempStore(),
		driver,
		acpDriver: driver,
		engine: "acp",
		roundTrips,
	});
	const context = normalizeContext({
		systemPrompt: undefined,
		messages: [{ role: "user", content: "Write a handoff document.", timestamp: Date.now() }],
	});
	const message = await streamSimple(model, context, {
		cwd: process.cwd(),
		sessionId: "toolchoice-test",
		toolChoice,
	} as SimpleStreamOptions).result();
	return { message, driver, roundTrips };
}

test("toolChoice none: a bridge call is refused in-turn and the reply ends with the model's text", async () => {
	const { message, driver, roundTrips } = await handoffTurn("none");

	assert.equal(message.stopReason, "stop");
	assert.equal(message.content.some((block) => block.type === "toolCall"), false);
	assert.equal(message.content.find((block) => block.type === "text")?.text, "## Goal\nShip phase 2.");
	const refused = (await driver.bridged) as BridgeCallResultShape;
	assert.equal(refused.isError, true);
	assert.equal(refused.content.at(-1)?.text, TOOLS_DISABLED_RESULT);
	assert.deepEqual(roundTrips.pendingIds, []);
	assert.ok(driver.requests[0].prompt.endsWith(TOOLS_DISABLED_NOTE));
});

test("default toolChoice: the same bridge call still parks into a toolUse", async () => {
	const { message, driver, roundTrips } = await handoffTurn(undefined);

	assert.equal(message.stopReason, "toolUse");
	assert.equal(message.content.find((block) => block.type === "toolCall")?.name, "read");
	assert.deepEqual(roundTrips.pendingIds, ["call-1"]);
	assert.equal(driver.requests[0].prompt.includes(TOOLS_DISABLED_NOTE), false);
	roundTrips.failAll("test teardown");
});

/** A turn that replays `activities` then answers `reply`; `onRun` runs once the
 *  handle is live (so `roundTrips.onApproval` can park through activeHandle). */
class ScriptedDriver extends BridgeCallingDriver {
	constructor(
		reply: string,
		private readonly activities: DriverActivity[],
		private readonly onRun?: () => void,
	) {
		super(reply);
	}

	override async run(request: DriverTurnRequest): Promise<TurnHandle> {
		this.requests.push(request);
		const queue: DriverActivity[] = [];
		const outcome: TurnOutcome = { status: "OK", response: this.reply, finished: true, aborted: false, conversationId: "conv-1" };
		const handle: TurnHandle = {
			id: "turn-1",
			outcome: Promise.resolve(outcome),
			next: async () => queue.shift() ?? null,
			pushExternal: (a) => queue.push(a),
		};
		this.activeHandle = handle;
		this.onRun?.();
		queue.push(...this.activities, { type: "text", delta: this.reply });
		return handle;
	}
}

async function scriptedTurn(
	driver: ScriptedDriver,
	roundTrips: ToolRoundTrips,
	toolChoice: SimpleStreamOptions["toolChoice"],
	extra: { replay?: WrapperReplay } = {},
) {
	driver.roundTrips = roundTrips;
	const streamSimple = createStreamSimple({
		entries: [{ full: "gemini-3.6-flash", id: "gemini-flash" }],
		store: tempStore(),
		driver,
		// Replay/re-exec is a stream-json feature: the ACP engine never emits it.
		engine: "stream-json",
		roundTrips,
		replay: extra.replay,
		nativeActive: () => true,
	});
	const context = normalizeContext({
		systemPrompt: undefined,
		messages: [{ role: "user", content: "Write a handoff document.", timestamp: Date.now() }],
	});
	return streamSimple(model, context, {
		cwd: process.cwd(),
		sessionId: "toolchoice-scripted",
		toolChoice,
	} as SimpleStreamOptions).result();
}

/** Approval park double: seeded with the in-flight ticket (production adds it
 *  on the hook POST); records the decision the hook side would receive. */
function approvalParkSpy(ticket: string) {
	const pending = new Set([ticket]);
	const decisions: Array<{ ticket: string; decision: ApprovalDecision }> = [];
	return {
		decisions,
		has: (t: string) => pending.has(t),
		resolve(t: string, decision: ApprovalDecision): boolean {
			if (!pending.delete(t)) return false;
			decisions.push({ ticket: t, decision });
			return true;
		},
	};
}

test("toolChoice none: a parked approval ticket resolves as a deny, never an allow", async () => {
	const ticket = "approval-ticket-1";
	const park = approvalParkSpy(ticket);
	let roundTrips!: ToolRoundTrips;
	const driver = new ScriptedDriver("Handoff text.", [], () =>
		roundTrips.onApproval(ticket, { toolCall: { name: "run_command", args: { CommandLine: "npm test" } } }),
	);
	roundTrips = new ToolRoundTrips(driver);
	roundTrips.approvalPark = park;

	const message = await scriptedTurn(driver, roundTrips, "none");

	assert.equal(message.stopReason, "stop");
	assert.equal(message.content.some((block) => block.type === "toolCall"), false);
	assert.equal(message.content.find((block) => block.type === "text")?.text, "Handoff text.");
	assert.deepEqual(park.decisions, [{ ticket, decision: { allow: false, reason: TOOLS_DISABLED_RESULT } }]);
	assert.deepEqual(roundTrips.pendingIds, []);
});

test("default toolChoice: the same approval ticket parks into a shadow toolUse and stays undecided", async () => {
	const ticket = "approval-ticket-2";
	const park = approvalParkSpy(ticket);
	let roundTrips!: ToolRoundTrips;
	const driver = new ScriptedDriver("unused", [], () =>
		roundTrips.onApproval(ticket, { toolCall: { name: "run_command", args: { CommandLine: "npm test" } } }),
	);
	roundTrips = new ToolRoundTrips(driver);
	roundTrips.approvalPark = park;

	const message = await scriptedTurn(driver, roundTrips, undefined);

	assert.equal(message.stopReason, "toolUse");
	assert.equal(message.content.find((block) => block.type === "toolCall")?.id, ticket);
	assert.equal(park.decisions.length, 0);
	assert.deepEqual(roundTrips.pendingIds, [ticket]);
	roundTrips.failAll("test teardown");
	assert.equal(park.decisions[0]?.decision.allow, false);
});

// A mapped read-only step re-executes as a pi builtin; anything else replays
// through the display-only wrapper. Both end the call with toolUse by default.
const REPLAY_STEPS: Array<{ label: string; step: DriverActivity }> = [
	{ label: "native re-exec", step: { type: "tool_done", name: "view_file", args: { path: "/test.ts" }, output: "file body" } },
	{ label: "wrapper replay", step: { type: "tool_done", name: "run_command", args: { CommandLine: "npm test" }, output: "ok" } },
];

for (const { label, step } of REPLAY_STEPS) {
	test(`toolChoice none: ${label} of a native agy step emits no toolCall and the reply is text`, async () => {
		const replay = new WrapperReplay();
		const driver = new ScriptedDriver("Handoff text.", [step]);
		const roundTrips = new ToolRoundTrips(driver);

		const message = await scriptedTurn(driver, roundTrips, "none", { replay });

		assert.equal(message.stopReason, "stop");
		assert.equal(message.content.some((block) => block.type === "toolCall"), false);
		assert.equal(message.content.find((block) => block.type === "text")?.text, "Handoff text.");
		assert.equal(replay.size, 0);
		assert.deepEqual(roundTrips.pendingIds, []);
	});

	test(`default toolChoice: ${label} of the same native agy step ends the call with a toolUse`, async () => {
		const replay = new WrapperReplay();
		const driver = new ScriptedDriver("Handoff text.", [step]);
		const roundTrips = new ToolRoundTrips(driver);

		const message = await scriptedTurn(driver, roundTrips, undefined, { replay });

		assert.equal(message.stopReason, "toolUse");
		assert.equal(message.content.filter((block) => block.type === "toolCall").length, 1);
		assert.equal(roundTrips.pendingIds.length, 1);
		roundTrips.failAll("test teardown");
	});
}
