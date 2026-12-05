import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, test } from "vitest";
import { normalizeContext, type Api, type Model, type SimpleStreamOptions } from "@earendil-works/pi-ai";
import { mapNativeToShadow } from "../../src/approval-gate.js";
import type { DriverTurnRequest, StreamDriver, TurnOutcome } from "../../src/driver.js";
import { ompApprovalToolCall } from "../../src/omp/approval-tool.js";
import { ToolRoundTrips, createStreamSimple } from "../../src/provider.js";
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
