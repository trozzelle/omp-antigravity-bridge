import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { normalizeContext, type Message, type SimpleStreamOptions, type Tool } from "@earendil-works/pi-ai";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	COMPACTION_RESUME_PROMPT,
	ToolRoundTrips,
	acpDigest,
	buildContextDigest,
	compactionFingerprint,
	createStreamSimple,
	findLastCompactionIdx,
} from "../../src/provider.js";
import { SessionStore } from "../../src/sessions.js";
import { __setHostForTests } from "../../src/omp/host.js";
import { contextTools } from "../../src/omp/context.js";
import { ACP_MESSAGE_BUDGET_BYTES } from "../../src/acp/message-budget.js";
import {
	FakeDriver,
	OMP_SYSTEM_PROMPT,
	OMP_TOOLS,
	model,
	ompAssistant,
	ompContext,
	ompToolResult,
	ompUser,
	tmpStorePath,
} from "./fixtures/omp-context.js";

beforeEach(() => __setHostForTests("omp"));
afterEach(() => __setHostForTests(undefined));

const SID = "01a1ffd6-3a1e-7080-bdf2-f2f7143a3fe9";
const LIVE_KEY = `sid:${SID}@acp`;
const SUMMARY = '## Goal\nReply with "PONG" to complete a basic ping check.\n\n## Next Steps\n1. Await next instruction';

/** OMP renders compaction summaries as role user via these templates
 *  (packages/agent/src/compaction/prompts/*-summary-context.md). */
const compactionText = (summary: string) =>
	`Prior model work/tool state available.\nMUST build on prior work; NEVER duplicate prior work.\n\n<summary>\n${summary}\n</summary>`;
const handoffText = (summary: string) =>
	[
		"Context replaced. The <handoff> below is a handoff document a prior instance of you wrote from the full conversation. It is your own working memory, not user input.",
		"- First person inside it refers to you (the prior instance).",
		'- "Next Steps" is your own resumed plan; re-check it against the latest user message before acting.',
		"- The handoff already exists and is complete: NEVER write another handoff document unless the user explicitly asks.",
		"MUST build on prior work; NEVER duplicate prior work.",
		"",
		"<handoff>",
		summary,
		"</handoff>",
	].join("\n");
const branchText = (summary: string) => `Branch-return summary:\n\n<summary>\n${summary}\n</summary>`;
const summaryMessage = (text: string) => ({ ...ompUser(text), attribution: "agent", historyRewriteAt: 1_795_293_650_000 });

type TurnOptions = SimpleStreamOptions & { cwd: string; getToolContext?: () => object };

/** One turn against a store whose live key is already bound (unless `bound` is false). */
async function turn(
	context: ReturnType<typeof ompContext>,
	options: TurnOptions,
	bound = true,
	engine: "acp" | "stream-json" = "acp",
) {
	const store = new SessionStore(tmpStorePath());
	const key = engine === "acp" ? LIVE_KEY : `sid:${SID}`;
	if (bound) store.set(key, { conversationId: "conv-live", lastStepIdx: -1, lastMessageCount: 1 });
	const driver = new FakeDriver("conv-fresh");
	const logs: string[] = [];
	const streamSimple = createStreamSimple({
		entries: [{ full: "gemini-3.6-flash", id: "gemini-flash" }],
		store,
		acpDriver: engine === "acp" ? driver : undefined,
		driver,
		roundTrips: new ToolRoundTrips(driver),
		engine,
		log: (event) => logs.push(event),
	});
	await streamSimple(model, context, options).result();
	return { store, request: driver.requests[0], logs };
}

const agentOptions = (sessionId: string): TurnOptions => ({ sessionId, cwd: process.cwd(), getToolContext: () => ({}) });
const summarizerCall = () =>
	ompContext({
		systemPrompt: ["You are a summarization assistant. Summarize the conversation for another model."],
		messages: [ompUser("<conversation>\nReply with exactly: PONG\n</conversation>\n\nYou MUST summarize the conversation above.")],
	});

describe("OMP one-shot calls never bind the session's agy conversation", () => {
	it("runs a compaction summarizer call in a fresh conversation and leaves the binding alone", async () => {
		const { store, request } = await turn(summarizerCall(), { sessionId: SID, cwd: process.cwd() });
		expect(request?.conversationId).toBeNull();
		expect(store.get(LIVE_KEY)?.conversationId).toBe("conv-live");
	});

	it("still resumes the bound conversation on an agent-loop turn", async () => {
		const context = ompContext({ tools: OMP_TOOLS, messages: [ompUser("Reply with exactly: PONG3")] });
		const { request } = await turn(context, agentOptions(SID));
		expect(request?.conversationId).toBe("conv-live");
	});

	it("keeps /btw side turns ephemeral", async () => {
		const sideId = `${SID}:side:15d741fa4ca556e9`;
		const context = ompContext({ tools: OMP_TOOLS, messages: [ompUser("quick question")] });
		const { store, request } = await turn(context, agentOptions(sideId));
		expect(request?.conversationId).toBeNull();
		expect(store.get(`sid:${sideId}@acp`)).toBeNull();
	});

	it("leaves pi's tool-less calls bound (heuristic is OMP-only)", async () => {
		__setHostForTests("pi");
		const { request } = await turn(summarizerCall(), { sessionId: SID, cwd: process.cwd() });
		expect(request?.conversationId).toBe("conv-live");
	});
});

describe("OMP one-shot calls ship their system prompt with /agy system-prompt off", () => {
	const saved = process.env.AGY_SYSTEM_PROMPT;
	beforeEach(() => {
		process.env.AGY_SYSTEM_PROMPT = "off";
	});
	afterEach(() => {
		if (saved === undefined) delete process.env.AGY_SYSTEM_PROMPT;
		else process.env.AGY_SYSTEM_PROMPT = saved;
	});
	const TITLE_INSTRUCTIONS = "Generate a short title for the conversation. Reply with <title>...</title> only.";
	const titleCall = () =>
		ompContext({ systemPrompt: [TITLE_INSTRUCTIONS], messages: [ompUser("<user>\nWhy is my dock not enumerating?\n</user>")] });

	it("sends a title call's instructions to agy", async () => {
		const { request } = await turn(titleCall(), { sessionId: SID, cwd: process.cwd() });
		expect(request?.prompt).toContain(TITLE_INSTRUCTIONS);
	});

	it("still leaves the system prompt out of a fresh agent-loop turn", async () => {
		const context = ompContext({ systemPrompt: [TITLE_INSTRUCTIONS], tools: OMP_TOOLS, messages: [ompUser("hello")] });
		const { request } = await turn(context, agentOptions(SID), false);
		expect(request?.conversationId).toBeNull();
		expect(request?.prompt).not.toContain(TITLE_INSTRUCTIONS);
	});

	it("also sends a title call's instructions on stream-json", async () => {
		const prevRoot = process.env.AGY_AGENTS_ROOT;
		const agentsRoot = fs.mkdtempSync(path.join(os.tmpdir(), "omp-oneshot-agents-"));
		process.env.AGY_AGENTS_ROOT = agentsRoot;
		try {
			const { request } = await turn(titleCall(), { sessionId: SID, cwd: process.cwd() }, true, "stream-json");
			expect(request?.agent).toBeTruthy();
			const agentFile = path.join(agentsRoot, request!.agent!, "agent.md");
			expect(fs.readFileSync(agentFile, "utf8")).toContain(TITLE_INSTRUCTIONS);
		} finally {
			if (prevRoot === undefined) delete process.env.AGY_AGENTS_ROOT;
			else process.env.AGY_AGENTS_ROOT = prevRoot;
			fs.rmSync(agentsRoot, { recursive: true, force: true });
		}
	});

	it("keeps systemPrompt off for pi tool-less calls and OMP /btw side turns", async () => {
		const sideId = `${SID}:side:15d741fa4ca556e9`;
		const side = ompContext({ systemPrompt: [TITLE_INSTRUCTIONS], tools: OMP_TOOLS, messages: [ompUser("quick question")] });
		const sideRes = await turn(side, agentOptions(sideId), false);
		expect(sideRes.request?.prompt).not.toContain(TITLE_INSTRUCTIONS);

		__setHostForTests("pi");
		const piRes = await turn(titleCall(), { sessionId: SID, cwd: process.cwd() }, false);
		expect(piRes.request?.prompt).not.toContain(TITLE_INSTRUCTIONS);
	});
});

describe("OMP compaction summaries in the digest", () => {
	it("isolates the compaction summary body and ships it once", () => {
		const messages = ompContext({
			messages: [summaryMessage(compactionText(SUMMARY)), ompAssistant("PONG", "anthropic"), ompUser("Reply with exactly: PONG3")],
		}).messages;
		expect(findLastCompactionIdx(messages)).toBe(0);
		expect(buildContextDigest(messages, 0)).toBe(`[pi compaction summary]\n${SUMMARY}\n\n[assistant turn from anthropic]\nPONG`);
		expect(buildContextDigest(messages, 0, { seenSummaryId: compactionFingerprint(messages[0]) })).toBe(
			"[assistant turn from anthropic]\nPONG",
		);
	});

	it("unwraps a handoff summary", () => {
		const messages = ompContext({ messages: [summaryMessage(handoffText(SUMMARY)), ompUser("continue")] }).messages;
		expect(buildContextDigest(messages, 0)).toBe(`[pi compaction summary]\n${SUMMARY}`);
	});

	it("does not treat a branch summary as a compaction", () => {
		const messages = ompContext({ messages: [summaryMessage(branchText(SUMMARY)), ompUser("continue")] }).messages;
		expect(findLastCompactionIdx(messages)).toBe(-1);
		expect(buildContextDigest(messages, 0)).toBe(`[earlier user message]\n${branchText(SUMMARY)}`);
	});

	it("resumes into a fresh conversation after compaction mid-tool-loop", async () => {
		const context = ompContext({
			tools: OMP_TOOLS,
			messages: [summaryMessage(compactionText(SUMMARY)), ompAssistant("Running the tests."), ompToolResult("call-1", "bash", "2 passed")],
		});
		const { request } = await turn(context, agentOptions(SID), false);
		expect(request?.prompt).toBe(COMPACTION_RESUME_PROMPT);
		expect(request?.contextBlock?.text).toContain(`[pi compaction summary]\n${SUMMARY}`);
	});

	it("ignores OMP's template text under pi", () => {
		__setHostForTests("pi");
		const messages = ompContext({ messages: [summaryMessage(compactionText(SUMMARY)), ompUser("continue")] }).messages;
		expect(findLastCompactionIdx(messages)).toBe(-1);
	});
});

describe("OMP calls and the ACP message budget warning", () => {
	it("does not warn about a compaction call whose material is over the message budget", async () => {
		const material = ompContext({
			systemPrompt: ["You are a summarization assistant. Summarize the conversation for another model."],
			messages: [ompUser(`<conversation>\n${"x".repeat(ACP_MESSAGE_BUDGET_BYTES + 10_000)}\n</conversation>\n\nYou MUST summarize the conversation above.`)],
		});
		const { logs } = await turn(material, { sessionId: SID, cwd: process.cwd() });
		expect(logs).not.toContain("acp-message-over-budget");
	});

	it("warns about an agent-loop message over the message budget", async () => {
		const big = ompContext({ systemPrompt: OMP_SYSTEM_PROMPT, tools: OMP_TOOLS, messages: [ompUser("y".repeat(ACP_MESSAGE_BUDGET_BYTES + 10))] });
		const { logs } = await turn(big, agentOptions(SID));
		expect(logs).toContain("acp-message-over-budget");
	});
});

describe("OMP /handoff digest budget on ACP", () => {
	// Enough exchanges to fill the whole ACP message, not just the per-turn cap.
	const longSession = () =>
		ompContext({
			systemPrompt: OMP_SYSTEM_PROMPT,
			tools: OMP_TOOLS,
			messages: [
				...Array.from({ length: 60 }, (_, i) => [ompUser(`step ${i}: ${"u".repeat(500)}`), ompAssistant(`done ${i}: ${"a".repeat(2500)}`)]).flat(),
				ompUser("Write a handoff document. Start with ## Goal."),
			],
		});
	const sideId = `${SID}:side:15d741fa4ca556e9`;
	const framing = Buffer.byteLength(acpDigest.block(""), "utf8");
	const blockBytes = (request: { contextBlock?: { text: string } } | undefined) => Buffer.byteLength(request?.contextBlock?.text ?? "", "utf8");

	it("gives a handoff call the whole-message budget, prompt text included", async () => {
		const { request } = await turn(longSession(), { ...agentOptions(sideId), toolChoice: "none" }, false);
		expect(blockBytes(request) - framing).toBeGreaterThan(ACP_MESSAGE_BUDGET_BYTES - 10_000);
		expect(blockBytes(request) + Buffer.byteLength(request?.prompt ?? "", "utf8")).toBeLessThanOrEqual(ACP_MESSAGE_BUDGET_BYTES);
	});

	it("keeps the regular cap for a /btw side turn", async () => {
		const { request } = await turn(longSession(), agentOptions(sideId), false);
		expect(blockBytes(request) - framing).toBeLessThanOrEqual(24_000);
	});

	it("keeps the regular cap for a tool-less toolChoice none call (runEphemeralTurn({ tools: false }))", async () => {
		const toolless = { ...longSession(), tools: [] };
		const { request } = await turn(toolless, { sessionId: SID, cwd: process.cwd(), toolChoice: "none" }, false);
		expect(blockBytes(request) - framing).toBeLessThanOrEqual(24_000);
	});

	it("keeps the regular cap for the same call under pi", async () => {
		__setHostForTests("pi");
		// pi reads tools from the transcript's system message, so the call looks
		// like a handoff in every way but the host.
		const piContext = normalizeContext({
			systemPrompt: "You are helpful.",
			messages: longSession().messages as Message[],
			tools: OMP_TOOLS as unknown as Tool[],
		});
		expect(contextTools(piContext).length).toBeGreaterThan(0);
		const { request } = await turn(piContext, { ...agentOptions(sideId), toolChoice: "none", cacheRetention: "none" }, false);
		expect(blockBytes(request) - framing).toBeLessThanOrEqual(24_000);
	});
});
