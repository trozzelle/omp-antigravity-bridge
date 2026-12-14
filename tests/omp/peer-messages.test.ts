// OMP's agent messaging (IRC) delivers another agent's note as a role `user`
// message in OMP's own template. agy must see it labeled as a peer's note,
// never as the user's words: in the prompt, in the digest, and above all as a
// mid-turn steer, which the bridge frames as "the user sent this message ...
// it supersedes the current plan".
// Run: npm test

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Api, Message, Model, SimpleStreamOptions } from "@earendil-works/pi-ai";
import { ToolRoundTrips, createStreamSimple } from "../../src/provider.js";
import { SessionStore } from "../../src/sessions.js";
import type { DriverActivity, DriverTurnRequest, StreamDriver } from "../../src/driver.js";
import type { TurnDriver } from "../../src/driver-types.js";
import { __setHostForTests } from "../../src/omp/host.js";
import { compactOmpUserMessageText } from "../../src/omp/context.js";
import { isOmpPeerMessage, ompLabelPeerMessage, ompSteerCarryText } from "../../src/omp/peer-messages.js";
import { OMP_SYSTEM_PROMPT, OMP_TOOLS, ompContext } from "./fixtures/omp-context.js";

// OMP 19.5/19.6 prompts/system/irc-incoming.md, rendered.
const PEER = [
	"<irc>",
	"Incoming IRC message from agent `0-HANGAR`:",
	"",
	"Cleared our completed packaging scratch (~8.3 GB).",
	"",
	"",
	'If response expected, reply via `write` (`path: "agent://0-HANGAR"`, `content: "…"`); may finish current step first. No one replies on your behalf.',
	"</irc>",
].join("\n");
// prompts/steering/parent-irc.md, rendered.
const PARENT = '[Wait interrupted by message]\n<irc from="parent" agent="0-Main">\nStop after the parser; skip the docs.\n</irc>';
const REMINDER = "<system-reminder>\nToday: 2026-12-14; current working directory: '/work'. Do not repeat this information in your reply.\n</system-reminder>";

beforeEach(() => __setHostForTests("omp"));
afterEach(() => __setHostForTests(undefined));

describe("labeling a peer message", () => {
	it("says another session sent it and that it is not the user's request", () => {
		const out = ompLabelPeerMessage(PEER);
		expect(out.startsWith("[omp] This message comes from another agent session (`0-HANGAR`), not from the user.")).toBe(true);
		expect(out.endsWith(PEER)).toBe(true);
		expect(isOmpPeerMessage(out)).toBe(true);
	});

	it("names the parent agent for a subagent's steering message", () => {
		const out = ompLabelPeerMessage(PARENT);
		expect(out).toContain("your parent agent (`0-Main`)");
		expect(out).toContain("not from the user");
	});

	it("finds the message behind OMP's system reminder", () => {
		const out = compactOmpUserMessageText(`${REMINDER}\n${PEER}`);
		expect(out.startsWith("[omp] This message comes from another agent session")).toBe(true);
		expect(out).toContain(REMINDER);
	});

	it("labels once, and leaves the user's own text alone", () => {
		const once = compactOmpUserMessageText(PEER);
		expect(compactOmpUserMessageText(once)).toBe(once);
		expect(compactOmpUserMessageText("Quote: <irc> is a tag")).toBe("Quote: <irc> is a tag");
	});

	it("does nothing under pi", () => {
		__setHostForTests("pi");
		expect(compactOmpUserMessageText(PEER)).toBe(PEER);
	});
});

describe("the text a steer carries", () => {
	const frame = (t: string) => `USER-FRAME:${t}`;

	it("frames only the user's messages and appends peer messages with their own label", () => {
		const peer = { text: ompLabelPeerMessage(PEER), images: [] };
		const out = ompSteerCarryText([{ text: "fix the tests", images: [] }, peer], frame);
		expect(out).toBe(`USER-FRAME:fix the tests\n\n${peer.text}`);
	});

	it("does not present a peer-only steer as the user's", () => {
		const peer = { text: ompLabelPeerMessage(PEER), images: [] };
		expect(ompSteerCarryText([peer], frame)).toBe(peer.text);
	});
});

// --- a peer message landing while agy is parked on a bridge call (ACP) -------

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

class LiveDriver {
	runCalls = 0;
	#handle() {
		return {
			id: "fake-turn",
			outcome: Promise.resolve({ status: "OK" as const, response: "ok", finished: true, aborted: false, conversationId: "conv-b" }),
			next: async (): Promise<DriverActivity | null> => null,
			pushExternal: (_a: DriverActivity) => {},
		};
	}
	get activeHandle() {
		return this.#handle();
	}
	kickIdle(): void {}
	reentry() {
		return this.#handle();
	}
	async run(_opts: DriverTurnRequest) {
		this.runCalls += 1;
		return this.#handle();
	}
}

const SID = "01a2c0de-0000-7000-8000-00000000peer";

async function carriedTexts(steer: Message): Promise<string[]> {
	const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "agy-peer-"));
	try {
		const store = new SessionStore(path.join(cwd, "sessions.json"));
		store.set(`sid:${SID}@acp`, { conversationId: "conv-b", lastStepIdx: -1, lastMessageCount: 1 });
		const d = new LiveDriver();
		const rt = new ToolRoundTrips(d as unknown as StreamDriver, undefined, { escalateAfterMs: 5_000 });
		const parked = rt.onToolCall("c1", "bash", {}, new AbortController().signal);
		const streamSimple = createStreamSimple({
			entries: [{ full: "gemini-3.6-flash", id: "gemini-flash" }],
			store,
			driver: d as unknown as StreamDriver,
			acpDriver: d as unknown as TurnDriver,
			engine: "acp",
			roundTrips: rt,
		});
		const toolResult = { role: "toolResult", toolCallId: "c1", content: [{ type: "text", text: "pushed" }], isError: false, timestamp: 1 };
		const context = ompContext({ systemPrompt: OMP_SYSTEM_PROMPT, tools: OMP_TOOLS, messages: [toolResult, steer] });
		for await (const _ of streamSimple(model, context, { cwd, sessionId: SID, getToolContext: () => ({}) } as unknown as SimpleStreamOptions)) {
			// drain
		}
		await store.flush();
		const response = (await parked) as { content: Array<{ type: string; text?: string }> };
		return response.content.filter((b) => b.type === "text").map((b) => b.text ?? "");
	} finally {
		fs.rmSync(cwd, { recursive: true, force: true });
	}
}

describe("a peer message that lands while agy is parked on a bridge call", () => {
	it("rides the tool result labeled as a peer's note, not as the user's message", async () => {
		const texts = await carriedTexts({ role: "user", attribution: "agent", content: [{ type: "text", text: PEER }], timestamp: 2 } as unknown as Message);
		expect(texts[0]).toBe("pushed");
		expect(texts[1]).toContain("another agent session (`0-HANGAR`), not from the user");
		expect(texts[1]).not.toContain("The user sent this message");
		expect(texts[1]).not.toContain("supersedes the current plan");
	});

	it("keeps the user's own steer framed as before", async () => {
		const texts = await carriedTexts({ role: "user", content: [{ type: "text", text: "stop and fix the tests" }], timestamp: 2 } as unknown as Message);
		expect(texts[1]).toContain("The user sent this message while the tool ran; it supersedes the current plan.");
		expect(texts[1]).toContain("stop and fix the tests");
	});
});
