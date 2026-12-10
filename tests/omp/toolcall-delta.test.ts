import { createAssistantMessageEventStream, type Api, type AssistantMessageEvent, type Model } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import { TurnDiffContext } from "../../src/diff-render.js";
import type { DriverActivity } from "../../src/driver-types.js";
import { ToolRoundTrips, WrapperReplay, consumeActivity, type BlockState } from "../../src/provider.js";

const NOOP_GIT_OPS = { toplevel: () => null, showHead: () => null };

function newBlocks(): BlockState {
	return {
		partial: {
			role: "assistant",
			content: [],
			api: "agy-bridge",
			provider: "antigravity",
			model: "gemini-4-neon",
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "stop",
			timestamp: Date.now(),
		},
		textIdx: null,
		thinkingIdx: null,
		started: true,
		model: {
			id: "gemini-4-neon", name: "Gemini 4 Neon", api: "agy-bridge", provider: "antigravity",
			baseUrl: "local://antigravity", reasoning: true, input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 1_000_000, maxTokens: 65_536,
		} satisfies Model<Api>,
	};
}

async function captureEvents(...activities: DriverActivity[]): Promise<AssistantMessageEvent[]> {
	const stream = createAssistantMessageEventStream();
	const blocks = newBlocks();
	const diffCtx = new TurnDiffContext(NOOP_GIT_OPS);
	const feats = {
		replay: new WrapperReplay(),
		roundTrips: new ToolRoundTrips(() => {
			throw new Error("unexpected driver call");
		}),
		nativeActive: (tool: string) => tool === "read" || tool === "antigravity",
	};
	for (let i = 0; i < activities.length; i++) {
		const outcome = consumeActivity(stream, blocks, activities[i], diffCtx, "/w", feats);
		expect(outcome).toBe(i === activities.length - 1 ? "parked" : "continue");
	}
	const events: AssistantMessageEvent[] = [];
	for await (const event of stream) events.push(event);
	return events;
}

function assertToolCallDeltaSequence(events: AssistantMessageEvent[]): {
	delta: Extract<AssistantMessageEvent, { type: "toolcall_delta" }>;
	end: Extract<AssistantMessageEvent, { type: "toolcall_end" }>;
} {
	const tail = events.slice(-4);
	expect(tail.map((e) => e.type)).toEqual(["toolcall_start", "toolcall_delta", "toolcall_end", "done"]);
	const [start, delta, end] = tail;
	if (start?.type !== "toolcall_start" || delta?.type !== "toolcall_delta" || end?.type !== "toolcall_end") {
		throw new Error("unexpected toolcall event sequence");
	}
	expect(delta.contentIndex).toBe(start.contentIndex);
	expect(delta.contentIndex).toBe(end.contentIndex);
	expect(delta.partial.content[delta.contentIndex]).toBe(end.toolCall);
	expect(delta.delta).toBe(JSON.stringify(end.toolCall.arguments));
	expect(JSON.parse(delta.delta)).toEqual(end.toolCall.arguments);
	return { delta, end };
}

describe("emitToolUse toolcall_delta emission", () => {
	it("emits toolcall_delta with serialized JSON args for bridged edit calls", async () => {
		const args = {
			input: "[.config/design.md#8040]\nPUT 1.=1:\n+updated line",
		};
		const events = await captureEvents({
			type: "bridge_call",
			callId: "edit-1",
			name: "edit",
			args,
		});
		expect(events).toHaveLength(4);
		const { delta } = assertToolCallDeltaSequence(events);
		expect(delta.contentIndex).toBe(0);
		expect(delta.delta).toBe(JSON.stringify(args));
	});

	it("emits {} for empty and nullish bridge_call arguments without diverging from toolCall.arguments", async () => {
		const emptyEvents = await captureEvents({
			type: "bridge_call",
			callId: "empty-1",
			name: "ping",
			args: {},
		});
		const { delta: emptyDelta, end: emptyEnd } = assertToolCallDeltaSequence(emptyEvents);
		expect(emptyDelta.delta).toBe("{}");
		expect(emptyEnd.toolCall.arguments).toEqual({});

		const nullishEvents = await captureEvents({
			type: "bridge_call",
			callId: "nullish-1",
			name: "ping",
			args: undefined as unknown as Record<string, unknown>,
		});
		const { delta: nullishDelta, end: nullishEnd } = assertToolCallDeltaSequence(nullishEvents);
		expect(nullishDelta.delta).toBe("{}");
		expect(nullishEnd.toolCall.arguments).toEqual({});
	});

	it("closes preceding text blocks and aligns contentIndex for toolcall_delta", async () => {
		const events = await captureEvents(
			{ type: "text", delta: "Updating the file." },
			{ type: "bridge_call", callId: "edit-2", name: "edit", args: { input: "[a.ts#1234]\nPUT 1.=1:\n+ok" } },
		);
		expect(events.map((e) => e.type)).toEqual([
			"text_start",
			"text_delta",
			"text_end",
			"toolcall_start",
			"toolcall_delta",
			"toolcall_end",
			"done",
		]);
		const { delta } = assertToolCallDeltaSequence(events);
		expect(delta.contentIndex).toBe(1);
	});

	it("emits toolcall_delta for native re-exec and wrapper replay calls", async () => {
		const reexecEvents = await captureEvents({
			type: "tool_done",
			stepId: 1,
			name: "read_file",
			args: { Path: "/w/foo.ts" },
			output: "body",
		});
		const { end: reexecEnd } = assertToolCallDeltaSequence(reexecEvents);
		expect(reexecEnd.toolCall.name).toBe("read");

		const wrapEvents = await captureEvents({
			type: "tool_done",
			stepId: 2,
			name: "write_to_file",
			args: { path: "/w/out.txt", content: "hi" },
			output: "ok",
		});
		const { end: wrapEnd } = assertToolCallDeltaSequence(wrapEvents);
		expect(wrapEnd.toolCall.name).toBe("antigravity");
	});
});
