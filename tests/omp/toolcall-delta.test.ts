import { createAssistantMessageEventStream, type AssistantMessageEvent } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import { TurnDiffContext, createExecGitOps } from "../../src/diff-render.js";
import { StreamDriver, type DriverActivity } from "../../src/driver.js";
import { ToolRoundTrips, WrapperReplay, consumeActivity, type BlockState } from "../../src/provider.js";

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
	};
}

function captureEvents(activity: DriverActivity): AssistantMessageEvent[] {
	const stream = createAssistantMessageEventStream();
	const events: AssistantMessageEvent[] = [];
	const push = stream.push.bind(stream);
	stream.push = (event: AssistantMessageEvent) => {
		events.push(event);
		push(event);
	};
	const outcome = consumeActivity(stream, newBlocks(), activity, new TurnDiffContext(createExecGitOps()), "/w", {
		replay: new WrapperReplay(),
		roundTrips: new ToolRoundTrips(new StreamDriver()),
		nativeActive: (tool) => tool === "read" || tool === "antigravity",
	});
	expect(outcome).toBe("parked");
	return events;
}

function assertToolCallDeltaSequence(events: AssistantMessageEvent[]): {
	delta: Extract<AssistantMessageEvent, { type: "toolcall_delta" }>;
	end: Extract<AssistantMessageEvent, { type: "toolcall_end" }>;
} {
	const tail = events.slice(-4);
	expect(tail.map((e) => e.type)).toEqual(["toolcall_start", "toolcall_delta", "toolcall_end", "done"]);
	const start = tail[0] as Extract<AssistantMessageEvent, { type: "toolcall_start" }>;
	const delta = tail[1] as Extract<AssistantMessageEvent, { type: "toolcall_delta" }>;
	const end = tail[2] as Extract<AssistantMessageEvent, { type: "toolcall_end" }>;
	expect(delta.contentIndex).toBe(start.contentIndex);
	expect(delta.contentIndex).toBe(end.contentIndex);
	expect(JSON.parse(delta.delta)).toEqual(end.toolCall.arguments);
	return { delta, end };
}

describe("emitToolUse toolcall_delta emission", () => {
	it("emits toolcall_delta with serialized JSON args for bridged edit calls", () => {
		const args = {
			input: "[.config/design.md#8040]\nPUT 1.=1:\n+updated line",
		};
		const events = captureEvents({
			type: "bridge_call",
			callId: "edit-1",
			name: "edit",
			args,
		});
		expect(events.map((e) => e.type)).toEqual(["toolcall_start", "toolcall_delta", "toolcall_end", "done"]);
		const { delta } = assertToolCallDeltaSequence(events);
		expect(delta.delta).toBe(JSON.stringify(args));
	});

	it("emits toolcall_delta for native re-exec and wrapper replay calls", () => {
		const reexecEvents = captureEvents({
			type: "tool_done",
			stepId: 1,
			name: "read_file",
			args: { Path: "/w/foo.ts" },
			output: "body",
		});
		const { end: reexecEnd } = assertToolCallDeltaSequence(reexecEvents);
		expect(reexecEnd.toolCall.name).toBe("read");

		const wrapEvents = captureEvents({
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
