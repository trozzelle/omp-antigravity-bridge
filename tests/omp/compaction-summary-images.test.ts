// OMP compaction summaries after OMP 19.5: OMP puts a <system-reminder> block
// in front of the first user message, which after a compaction is the summary,
// and its snapcompact method keeps the middle of the archived history as image
// pages inside that summary. The bridge must still find the summary, and the
// digest that carries it must take its images along. Message shapes follow
// what omp 19.5.1 hands an extension provider (captured 2026-12-13); the text
// is synthetic.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Message } from "@earendil-works/pi-ai";
import { packWithSummaryImages } from "../../src/acp/summary-images.js";
import { OUTBOUND_FRAME_BUDGET_BYTES } from "../../src/acp/frame-pack.js";
import { ACP_MESSAGE_BUDGET_BYTES } from "../../src/acp/message-budget.js";
import { isOmpCompactionSummary, isOmpSummaryText } from "../../src/omp/context.js";
import { __setHostForTests } from "../../src/omp/host.js";
import { ompHandoffBody } from "../../src/omp/oneshot.js";
import {
	STREAM_JSON_PROMPT_CAP,
	ToolRoundTrips,
	buildContextDigestResult,
	compactionFingerprint,
	createStreamSimple,
	findLastCompactionIdx,
	rotateSessionOnCompaction,
} from "../../src/provider.js";
import { SessionStore } from "../../src/sessions.js";
import type { DriverTurnRequest, TurnHandle } from "../../src/driver-types.js";
import { FakeDriver, OMP_TOOLS, model, ompAssistant, ompContext, ompUser, tmpStorePath } from "./fixtures/omp-context.js";

// loadConfig() reads <agent dir>/antigravity-bridge/config.json: an empty temp
// dir keeps a developer's real config out of these tests.
const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
const fakeAgentRoot = fs.mkdtempSync(path.join(os.tmpdir(), "agy-summary-images-home-"));
process.env.PI_CODING_AGENT_DIR = path.join(fakeAgentRoot, ".pi", "agent");
afterAll(() => {
	if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
	fs.rmSync(fakeAgentRoot, { recursive: true, force: true });
});

// Staged pages land under the OS temp dir: an isolated one per test keeps the
// real tmp clean and lets tests look at exactly what was staged.
const realTmpdir = process.env.TMPDIR;
let stageRoot = "";
// Each session's store file sits under the stage root too; its writes are
// async (temp file + rename), so they must land before the root is removed.
const stores: SessionStore[] = [];
beforeEach(() => {
	__setHostForTests("omp");
	stageRoot = fs.mkdtempSync(path.join(os.tmpdir(), "agy-summary-images-stage-"));
	process.env.TMPDIR = stageRoot;
});
afterEach(async () => {
	__setHostForTests(undefined);
	if (realTmpdir === undefined) delete process.env.TMPDIR;
	else process.env.TMPDIR = realTmpdir;
	await Promise.all(stores.splice(0).map((s) => s.flush()));
	fs.rmSync(stageRoot, { recursive: true, force: true });
});
/** Every image file staged under this test's isolated temp dir. */
const stagedFiles = (): string[] =>
	fs
		.readdirSync(stageRoot, { recursive: true, withFileTypes: true })
		.filter((e) => e.isFile() && (e.name.startsWith("pi-bridge-img-") || e.name.startsWith("image-")))
		.map((e) => path.join(e.parentPath, e.name));

const reminder = (date = "2026-12-13") =>
	`<system-reminder>\nToday: ${date}; current working directory: '/work/app'. Do not repeat this information in your reply.\n</system-reminder>`;

const SOFT_SUMMARY =
	"Prior model work/tool state available.\nMUST build on prior work; NEVER duplicate prior work.\n\n<summary>\n## Goal\nShip the parser.\n</summary>";
const HANDOFF_SUMMARY =
	"Context replaced. The <handoff> below is a handoff document a prior instance of you wrote from the full conversation.\n\n<handoff>\n## Goal\nShip the parser.\n</handoff>";
const SNAP_PREAMBLE =
	"Resume prior conversation. Earlier turns archived under HISTORY below, oldest→newest. Read HISTORY fully; continue the live conversation following it.\n\nHISTORY\n===================";
const SNAP_HEAD = `¶user:Build the parser. HEAD-MARKER ${"h".repeat(23_000)}\n-------------- imaged middle below\n`;
const SNAP_TAIL = `-------------- imaged middle above\n${"t".repeat(23_000)} TAIL-MARKER`;

/** Base64 of `bytes` deterministic bytes: an image payload by size only. */
const page = (seed: number, bytes = 64) => Buffer.alloc(bytes, seed).toString("base64");
const PAGES = [1, 2, 3].map((seed) => ({ type: "image", data: page(seed), mimeType: "image/png" }));

/** The first message after an OMP compaction: reminder block, then the summary. */
function summaryMessage(blocks: Array<Record<string, unknown>>, date?: string): Record<string, unknown> {
	return { role: "user", content: [{ type: "text", text: reminder(date) }, ...blocks], attribution: "agent", timestamp: 1_795_293_000_000 };
}
const text = (t: string) => ({ type: "text", text: t });
const snapSummary = (date?: string) => summaryMessage([text(SNAP_PREAMBLE), text(SNAP_HEAD), ...PAGES, text(SNAP_TAIL)], date);

describe("OMP compaction summaries behind the system reminder", () => {
	it.each([
		["summary template", SOFT_SUMMARY],
		["handoff", HANDOFF_SUMMARY],
		["snapcompact archive", SNAP_PREAMBLE],
	])("recognises a %s summary with the reminder in front of it", (_kind, body) => {
		expect(isOmpCompactionSummary(`${reminder()}\n${body}`)).toBe(true);
		expect(isOmpCompactionSummary(body)).toBe(true);
		expect(isOmpSummaryText(`${reminder()}\n${body}`)).toBe(true);
	});

	it("leaves ordinary user text and pi hosts alone", () => {
		expect(isOmpCompactionSummary(`${reminder()}\nPlease resume the work.`)).toBe(false);
		expect(isOmpSummaryText(`${reminder()}\nBranch-return summary:\n<summary>x</summary>`)).toBe(true);
		__setHostForTests("pi");
		expect(isOmpCompactionSummary(`${reminder()}\n${SOFT_SUMMARY}`)).toBe(false);
	});

	it("finds the summary at index 0 and ships it as the summary, not as an old user message", () => {
		const messages = [summaryMessage([text(SOFT_SUMMARY)]), ompAssistant("done"), ompUser("next")] as unknown as Message[];
		expect(findLastCompactionIdx(messages)).toBe(0);
		const res = buildContextDigestResult(messages, 0, { bound: false, end: 2 });
		expect(res.text.startsWith("[pi compaction summary]\n## Goal\nShip the parser.")).toBe(true);
		expect(res.text).not.toContain("system-reminder");
		expect(res.text).not.toContain("[earlier user message]");
		expect(res.windowStart).toBe(1);
	});

	it("keeps the summary fingerprint when only the reminder's date changes", () => {
		const a = compactionFingerprint(snapSummary("2026-12-13") as unknown as Message);
		const b = compactionFingerprint(snapSummary("2026-12-14") as unknown as Message);
		expect(a).toBe(b);
	});
});

describe("snapcompact archive images in the digest", () => {
	const transcript = () => [snapSummary(), ompAssistant("Resumed."), ompUser("What did we archive?")] as unknown as Message[];

	it("carries the archive text, says where the middle is, and returns the pages in order", () => {
		const res = buildContextDigestResult(transcript(), 0, { bound: false, maxChars: 90_000, end: 2 });
		expect(res.text).toContain("continues in 3 image(s) that accompany this message");
		expect(res.text).toContain("HEAD-MARKER");
		expect(res.text).toContain("TAIL-MARKER");
		expect(res.summaryImages?.map((i) => i.data)).toEqual(PAGES.map((p) => p.data));
	});

	it("returns no images once the summary has shipped", () => {
		const messages = transcript();
		const seen = compactionFingerprint(messages[0]!);
		const res = buildContextDigestResult(messages, 0, { bound: false, end: 2, seenSummaryId: seen });
		expect(res.summaryImages).toBeUndefined();
		expect(res.text).not.toContain("HEAD-MARKER");
	});
});

const SID = "01a1ffd6-3a1e-7080-bdf2-f2f7143a3fe9";
const userBytes = (n: number) => `Q${"u".repeat(n - 1)}`;
const bytes = (text: string) => Buffer.byteLength(text, "utf8");
const messageBytes = (r: { prompt: string; contextBlock?: { text: string } }) => bytes(r.prompt) + bytes(r.contextBlock?.text ?? "");

interface TurnSetup {
	engine?: "acp" | "stream-json";
	/** The compaction ran in this process and rotated the binding. */
	rotated?: boolean;
	/** A conversation already bound whose record says this summary shipped. */
	boundShipped?: boolean;
	messages?: unknown[];
	toolChoice?: "none";
	/** Temp dir for staging during the turn; the store is made before it applies. */
	stageTmp?: string;
	/** The live bridge catalog: tool names the engine can call (default: no probe). */
	catalog?: string[];
	systemPrompt?: string[];
	/** Turns (1-based) that park on a bridge call right after the prompt lands. */
	parkTurns?: number[];
}

/** A driver whose chosen turns park on a bridge call, with the conversation bound. */
class ParkingDriver extends FakeDriver {
	constructor(private readonly parkTurns: number[]) {
		super("conv-fresh");
	}
	override async run(request: DriverTurnRequest): Promise<TurnHandle> {
		const handle = await super.run(request);
		if (!this.parkTurns.includes(this.requests.length)) return handle;
		let parked = false;
		return {
			...handle,
			next: async () => (parked ? null : ((parked = true), { type: "bridge_call" as const, callId: "call-1", name: "read", args: {} })),
		};
	}
	override snapshot() {
		return { ...super.snapshot(), conversationId: "conv-fresh" };
	}
}

/** One session across turns: the store, the rotation latch and the driver
 *  live for the whole test; each `turn` is one provider call. */
function session(setup: TurnSetup = {}) {
	const engine = setup.engine ?? "acp";
	const store = new SessionStore(tmpStorePath());
	stores.push(store);
	const key = engine === "acp" ? `sid:${SID}@acp` : `sid:${SID}`;
	const pending = new Set<string>();
	const initial = (setup.messages ?? [snapSummary(), ompAssistant("Resumed."), ompUser("What did we archive?")]) as unknown as Message[];
	if (setup.rotated ?? setup.rotated === undefined) {
		if (!setup.boundShipped) {
			store.set(key, { conversationId: "conv-old", lastStepIdx: -1, lastMessageCount: 4 });
			expect(rotateSessionOnCompaction(store, key, pending)).toBe("conv-old");
		}
	}
	if (setup.boundShipped) {
		store.set(key, {
			conversationId: "conv-old",
			lastStepIdx: -1,
			lastMessageCount: 3,
			digestSummaryId: compactionFingerprint(initial[0]!),
		});
	}
	const driver = setup.parkTurns ? new ParkingDriver(setup.parkTurns) : new FakeDriver("conv-fresh");
	const streamSimple = createStreamSimple({
		entries: [{ full: "gemini-3.6-flash", id: "gemini-flash" }],
		store,
		acpDriver: engine === "acp" ? driver : undefined,
		driver,
		roundTrips: new ToolRoundTrips(driver),
		engine,
		pendingCompactionHandoff: pending,
		...(setup.catalog ? { catalogHasTool: (name: string) => setup.catalog!.includes(name) } : {}),
	});
	const turn = async (messages: unknown[] = initial, opts: { stageTmp?: string; toolChoice?: "none" } = {}) => {
		const context = ompContext({ tools: OMP_TOOLS, messages, ...(setup.systemPrompt ? { systemPrompt: setup.systemPrompt } : {}) });
		const stageTmp = opts.stageTmp ?? setup.stageTmp;
		process.env.TMPDIR = stageTmp ?? stageRoot;
		const toolChoice = opts.toolChoice ?? setup.toolChoice;
		await streamSimple(model, context, {
			sessionId: SID,
			cwd: process.cwd(),
			getToolContext: () => ({}),
			...(toolChoice ? { toolChoice } : {}),
		} as never).result();
		return driver.requests[driver.requests.length - 1]!;
	};
	return { turn, store, key, pending, driver };
}

async function runTurn(setup: TurnSetup = {}) {
	const s = session(setup);
	return { request: await s.turn(), store: s.store, key: s.key };
}

/** Env vars a test sets, undone after it. */
const envRestore: Array<() => void> = [];
function setEnv(name: string, value: string): void {
	const prev = process.env[name];
	process.env[name] = value;
	envRestore.push(() => (prev === undefined ? delete process.env[name] : (process.env[name] = prev)));
}
afterEach(() => {
	for (const undo of envRestore.splice(0)) undo();
});

describe("the first turn after a compaction", () => {
	it("on ACP, opens a fresh conversation with the whole archive: text past the per-turn cap and every page", async () => {
		const { request } = await runTurn();
		expect(request.conversationId).toBeNull();
		expect(request.images?.map((i) => i.data)).toEqual(PAGES.map((p) => p.data));
		const block = request.contextBlock?.text ?? "";
		expect(block).toContain("HEAD-MARKER");
		expect(block).toContain("TAIL-MARKER");
		expect(block.length).toBeGreaterThan(24_000);
		expect(messageBytes(request)).toBeLessThanOrEqual(ACP_MESSAGE_BUDGET_BYTES);
		expect(request.prompt.endsWith("What did we archive?")).toBe(true);
	});

	it("on a resumed session with no binding, ships the whole summary and the turns since the compaction", async () => {
		const { request } = await runTurn({ rotated: false });
		expect(request.conversationId).toBeNull();
		const block = request.contextBlock?.text ?? "";
		expect(block).toContain("TAIL-MARKER");
		expect(block).toContain("Resumed.");
		expect(request.images).toHaveLength(3);
	});

	it("on stream-json, stages the pages and points the prompt at them", async () => {
		const { request } = await runTurn({ engine: "stream-json" });
		const note = /continues in 3 image\(s\), staged in order at:\n((?:- .+\n)+)View them/.exec(request.prompt);
		expect(note).not.toBeNull();
		const paths = note![1]!.trim().split("\n").map((l) => l.slice(2));
		expect(paths.map((p) => fs.readFileSync(p).toString("base64"))).toEqual(PAGES.map((p) => p.data));
	});
});

describe("a fresh conversation behind a compaction under pi", () => {
	it("keeps the per-turn digest cap", async () => {
		__setHostForTests("pi");
		const summary = {
			role: "user",
			content: [{ type: "text", text: `The conversation history before this point was compacted into the following summary:\n\n<summary>\n${"s".repeat(46_000)}\n</summary>` }],
			timestamp: 1,
		};
		const { request } = await runTurn({ rotated: false, messages: [summary, ompAssistant("Resumed."), ompUser("next")] });
		const block = request.contextBlock?.text ?? "";
		expect(block.length).toBeGreaterThan(20_000);
		expect(block.length).toBeLessThan(25_000);
	});
});

describe("snapcompact archives that contain markup", () => {
	const markup = "<details><summary>Example</summary>More</details>";
	const archive = (extra = "") =>
		summaryMessage([text(SNAP_PREAMBLE), text(`¶user:HEAD-MARKER ${markup}\n<handoff>\nnot a wrapper\n</handoff>\n${extra}`), ...PAGES, text(SNAP_TAIL)]);

	it("ships the whole archive, not the text between a `<summary>` or `<handoff>` pair inside it", () => {
		const messages = [archive(), ompAssistant("Resumed."), ompUser("next")] as unknown as Message[];
		const res = buildContextDigestResult(messages, 0, { bound: false, maxChars: 90_000, end: 2 });
		expect(res.text).toContain("Resume prior conversation.");
		expect(res.text).toContain("HEAD-MARKER");
		expect(res.text).toContain(markup);
		expect(res.text).toContain("not a wrapper");
		expect(res.text).toContain("TAIL-MARKER");
	});

	it("does not read a handoff body out of an archive", () => {
		expect(ompHandoffBody(`${reminder()}\n${SNAP_PREAMBLE}\n<handoff>\nx\n</handoff>\ny`)).toBeUndefined();
		expect(ompHandoffBody(`${reminder()}\n${HANDOFF_SUMMARY}`)).toBe("## Goal\nShip the parser.");
	});

	it("fingerprints the whole archive body", () => {
		const a = compactionFingerprint(archive("one") as unknown as Message);
		const b = compactionFingerprint(archive("two") as unknown as Message);
		expect(a).not.toBe(b);
	});
});

describe("summary identity under OMP's provider image limit", () => {
	// OMP drops the oldest pages once later images in the session reach the
	// model's image limit, and appends a note in their place.
	const pruned = () =>
		summaryMessage([text(SNAP_PREAMBLE), text(SNAP_HEAD), ...PAGES.slice(1), text(SNAP_TAIL), text("[1 image omitted: provider image limit]")]);

	it("stays the same summary when a page is pruned", () => {
		expect(compactionFingerprint(pruned() as unknown as Message)).toBe(compactionFingerprint(snapSummary() as unknown as Message));
	});

	it("is not sent again to a conversation that already has it", async () => {
		const s = session({ engine: "stream-json", rotated: true });
		const first = await s.turn([snapSummary(), ompAssistant("Resumed."), ompUser("first")]);
		expect(first.prompt).toContain("HEAD-MARKER");
		const second = await s.turn([pruned(), ompAssistant("Resumed."), ompUser("first"), ompAssistant("Reply one."), ompUser("second")]);
		expect(second.prompt).not.toContain("HEAD-MARKER");
	});

	it("matches an id stored with the page suffix earlier releases wrote", () => {
		const legacy = `${compactionFingerprint(snapSummary() as unknown as Message)}:p3.0123456789abcdef`;
		const res = buildContextDigestResult([snapSummary(), ompAssistant("Resumed."), ompUser("next")] as unknown as Message[], 0, { bound: true, seenSummaryId: legacy, end: 2 });
		expect(res.text).not.toContain("HEAD-MARKER");
	});
});

describe("a digest too small to explain the pages", () => {
	const messages = () => [snapSummary(), ompAssistant("Resumed."), ompUser("next")] as unknown as Message[];

	it("leaves the summary and its pages for a turn with room", () => {
		const res = buildContextDigestResult(messages(), 0, { bound: false, maxChars: 32, end: 2 });
		expect(res.summaryImages).toBeUndefined();
		expect(res.summaryDeferred).toBe(true);
		expect(res.text).not.toContain("[pi compaction summa");
	});

	it("on stream-json, stages nothing and does not record the summary as delivered", async () => {
		// Budget left for the digest: a few characters (a fresh conversation
		// behind a compaction gets the whole prompt under the cap).
		const room = 80;
		const prompt = userBytes(STREAM_JSON_PROMPT_CAP - room);
		const { request, store, key } = await runTurn({
			engine: "stream-json",
			messages: [snapSummary(), ompAssistant("Resumed."), ompUser(prompt)],
		});
		expect(request.prompt).not.toContain("staged in order");
		expect(stagedFiles()).toEqual([]);
		expect(store.get(key)?.digestSummaryId).toBeUndefined();
	});
});

describe("pages the turn cannot read", () => {
	it("stream-json with toolChoice none neither stages them nor announces them", async () => {
		const { request } = await runTurn({ engine: "stream-json", toolChoice: "none" });
		expect(request.prompt).not.toContain("staged in order");
		expect(request.prompt).not.toContain("image(s) that accompany");
		expect(stagedFiles()).toEqual([]);
	});

	it("ACP with toolChoice none marks moved pages omitted instead of pointing at unreadable files", async () => {
		const big = [1, 2].map((seed) => ({ type: "image", data: page(seed, 1_200_000), mimeType: "image/png" }));
		const messages = [summaryMessage([text(SNAP_PREAMBLE), text(SNAP_HEAD), ...big, text(SNAP_TAIL)]), ompAssistant("Resumed."), ompUser("Q?")];
		const { request } = await runTurn({ messages, toolChoice: "none" });
		expect(request.contextBlock?.text).toContain("omitted (no file-reading tool is bridged)");
		expect(request.contextBlock?.text).not.toContain("staged at");
		expect(stagedFiles()).toEqual([]);
	});

	it("a staging failure is reported and the summary is not recorded as delivered", async () => {
		const messages = [snapSummary(), ompAssistant("Resumed."), ompUser("What did we archive?")];
		const first = await runTurn({ engine: "stream-json", messages, stageTmp: path.join(stageRoot, "missing", "dir") });
		expect(first.request.prompt).toContain("could not be delivered");
		expect(first.store.get(first.key)?.digestSummaryId).toBeUndefined();
	});
});

describe("the whole message fits the ACP budget when pages move to disk", () => {
	const bigPages = (n: number) => Array.from({ length: n }, (_, i) => ({ type: "image", data: page(i + 1, 1_200_000), mimeType: "image/png" }));
	const longArchive = (n = 2) =>
		summaryMessage([text(SNAP_PREAMBLE), text(`¶user:HEAD-MARKER ${"h".repeat(60_000)}\n-------------- imaged middle below\n`), ...bigPages(n), text(`-------------- imaged middle above\n${"t".repeat(60_000)} TAIL-MARKER`)]);

	it("counts the list of moved pages against the budget on a fresh conversation", async () => {
		const { request } = await runTurn({ messages: [longArchive(), ompAssistant("Resumed."), ompUser("What did we archive?")] });
		expect(request.contextBlock?.text).toContain("staged at");
		expect(messageBytes(request)).toBeLessThanOrEqual(ACP_MESSAGE_BUDGET_BYTES);
		expect(request.prompt.endsWith("What did we archive?")).toBe(true);
	});

	it("counts it in the variant that replaces a conversation that fails to load, and builds that variant only then", async () => {
		const { request } = await runTurn({
			boundShipped: true,
			messages: [longArchive(), ompAssistant("Resumed.", "other"), ompUser("What did we archive?")],
		});
		// The bound turn carries no summary pages, so nothing staged yet.
		expect(request.images).toBeUndefined();
		expect(stagedFiles()).toEqual([]);
		const fb = request.fallback!;
		expect(fb.contextBlock?.text).toContain("staged at");
		expect(stagedFiles().length).toBeGreaterThan(0);
		expect(messageBytes(fb)).toBeLessThanOrEqual(ACP_MESSAGE_BUDGET_BYTES);
	});
});

describe("a session that fails to load behind a compaction", () => {
	it("gets the whole archive and the turns since, not the per-turn cap", async () => {
		const { request } = await runTurn({
			boundShipped: true,
			messages: [snapSummary(), ompAssistant("Resumed.", "other"), ompUser("What did we archive?")],
		});
		expect(request.conversationId).toBe("conv-old");
		const fb = request.fallback!;
		expect(fb.contextBlock?.text).toContain("TAIL-MARKER");
		expect(fb.contextBlock?.text).toContain("Resumed.");
		expect(fb.images?.map((i) => i.data)).toEqual(PAGES.map((p) => p.data));
		expect(messageBytes(fb)).toBeLessThanOrEqual(ACP_MESSAGE_BUDGET_BYTES);
	});
});

describe("stream-json prompt budget with many pages", () => {
	it("keeps the prompt under the silent-drop cap with the page list in it", async () => {
		const many = Array.from({ length: 40 }, (_, i) => ({ type: "image", data: page(i + 1), mimeType: "image/png" }));
		// ASCII throughout: stream-json fails a digest closed on any multibyte slack.
		const ascii = (t: string) => text(t.replace(/[^\x00-\x7f]/g, "-"));
		const messages = [
			summaryMessage([ascii(SNAP_PREAMBLE), ascii(SNAP_HEAD), ...many, ascii(SNAP_TAIL)]),
			ompAssistant("Resumed."),
			ompUser(userBytes(12_800)),
		];
		const { request } = await runTurn({ engine: "stream-json", messages });
		expect(request.prompt).toContain("staged in order");
		expect(bytes(request.prompt)).toBeLessThanOrEqual(STREAM_JSON_PROMPT_CAP);
	});
});

describe("a fresh stream-json conversation behind a compaction", () => {
	const longSummary = () => summaryMessage([text(`Prior model work/tool state available.\n\n<summary>\n${"s".repeat(46_000)}\n</summary>`)]);

	it("gets the whole prompt under the silent-drop cap, not the per-turn cap", async () => {
		const { request } = await runTurn({ engine: "stream-json", messages: [longSummary(), ompAssistant("Resumed."), ompUser("next")] });
		expect(bytes(request.prompt)).toBeGreaterThan(20_000);
		expect(bytes(request.prompt)).toBeLessThanOrEqual(STREAM_JSON_PROMPT_CAP);
		expect(request.prompt.endsWith("next")).toBe(true);
	});

	it("keeps the per-turn cap under pi", async () => {
		__setHostForTests("pi");
		const summary = {
			role: "user",
			content: [{ type: "text", text: `The conversation history before this point was compacted into the following summary:\n\n<summary>\n${"s".repeat(46_000)}\n</summary>` }],
			timestamp: 1,
		};
		const { request } = await runTurn({ engine: "stream-json", rotated: false, messages: [summary, ompAssistant("Resumed."), ompUser("next")] });
		expect(bytes(request.prompt)).toBeGreaterThan(7_000);
		expect(bytes(request.prompt)).toBeLessThan(10_000);
	});
});

describe("packing summary pages into one ACP frame", () => {
	it("moves the oldest pages to disk first and lists them in the context block, in order", () => {
		const big = [1, 2, 3, 4].map((seed) => ({ data: page(seed, 900_000), mimeType: "image/png" }));
		const request = [{ data: page(9), mimeType: "image/png" }];
		const packed = packWithSummaryImages(
			{ prompt: "question", images: request, contextBlock: { uri: "urn:test", text: "[pi compaction summary]" } },
			big,
			true,
		);
		const staged = [...(packed.contextBlock?.text ?? "").matchAll(/- image (\d+): staged at (.+)$/gm)];
		expect(packed.offloaded).toBeGreaterThan(0);
		expect(staged.map((m) => Number(m[1]))).toEqual(Array.from({ length: packed.offloaded }, (_, i) => i + 1));
		// The listed files hold the pages that left the frame, oldest first.
		expect(staged.map((m) => fs.readFileSync(m[2]!).toString("base64"))).toEqual(big.slice(0, packed.offloaded).map((p) => p.data));
		expect(packed.images.at(-1)?.data).toBe(request[0]!.data);
		const inline = packed.images.reduce((n, i) => n + i.data.length, 0);
		expect(inline).toBeLessThan(OUTBOUND_FRAME_BUDGET_BYTES);
	});

	it("lists only the positions that left the frame when two pages are identical", () => {
		const same = page(5, 1_200_000);
		const pages = [{ data: same, mimeType: "image/png" }, { data: same, mimeType: "image/png" }];
		const packed = packWithSummaryImages({ prompt: "q", images: [], contextBlock: { uri: "urn:test", text: "digest" } }, pages, true);
		expect(packed.offloaded).toBe(1);
		expect(packed.images).toHaveLength(1);
		const text = packed.contextBlock?.text ?? "";
		expect(text).toContain("1 of the summary's 2 image(s)");
		expect(text).toContain("- image 1: staged at");
		expect(text).not.toContain("- image 2:");
	});

	it("leaves a frame under the budget untouched", () => {
		const packed = packWithSummaryImages(
			{ prompt: "q", images: [], contextBlock: { uri: "urn:test", text: "digest" } },
			[{ data: page(1), mimeType: "image/png" }],
			true,
		);
		expect(packed.offloaded).toBe(0);
		expect(packed.contextBlock?.text).toBe("digest");
		expect(packed.images).toHaveLength(1);
	});
});

// --- Round 2 -----------------------------------------------------------------

const ascii = (t: string) => text(t.replace(/[^\x00-\x7f]/g, "-"));
const pagesOf = (sizes: number[]) => sizes.map((n, i) => ({ type: "image", data: page(i + 1, n), mimeType: "image/png" }));
/** An archive with `chars` of text on each side of its pages (ASCII unless asked). */
const archiveOf = (pages: Array<Record<string, unknown>>, chars = 60_000, plain = true) => {
	const t = plain ? ascii : text;
	return summaryMessage([
		t(SNAP_PREAMBLE),
		t(`¶user:HEAD-MARKER ${"h".repeat(chars)}\n-------------- imaged middle below\n`),
		...pages,
		t(`-------------- imaged middle above\n${"t".repeat(chars)} TAIL-MARKER`),
	]);
};
const userWith = (t: string, images: Array<Record<string, unknown>>) => ({
	role: "user",
	content: [text(t), ...images],
	attribution: "user",
	timestamp: 1_795_293_999_000,
});
// Staging fails under it on every OS (a directory below a character device),
// and the short path is the case where the staged-path list is the smallest.
const missingDir = () => "/dev/null/s";

describe("the ACP message counts every note the frame appends", () => {
	it("a user attachment that moves to disk takes its path note out of the digest's room", async () => {
		// Over the 3 MiB frame: the attachment is staged and named in the prompt.
		const messages = [archiveOf(pagesOf([64]), 60_000), ompAssistant("Resumed."), userWith("What did we archive?", pagesOf([2_450_000]))];
		const { request } = await runTurn({ messages });
		expect(request.prompt).toContain("The user attached 1 image(s)");
		expect(request.contextBlock?.text).toContain("HEAD-MARKER");
		expect(messageBytes(request)).toBeLessThanOrEqual(ACP_MESSAGE_BUDGET_BYTES);
	});

	it("an oversized page that cannot be staged takes the omission notices out of the digest's room", async () => {
		const messages = [archiveOf(pagesOf([3_300_000]), 60_000), ompAssistant("Resumed."), ompUser("What did we archive?")];
		const { request } = await runTurn({ messages, stageTmp: missingDir() });
		expect(request.prompt).toContain("omitted");
		expect(request.contextBlock?.text).toContain("HEAD-MARKER");
		expect(messageBytes(request)).toBeLessThanOrEqual(ACP_MESSAGE_BUDGET_BYTES);
	});
});

describe("the stream-json prompt counts everything that ships", () => {
	it("inline system text beyond the old margin still fits under the cap", async () => {
		setEnv("AGY_AGENT", "user-agent");
		const system = ["You are a careful assistant.", `Rule: ${"keep answers short and exact. ".repeat(90)}`];
		const messages = [archiveOf(pagesOf([64, 64, 64]), 12_000), ompAssistant("Resumed."), ompUser(userBytes(11_000))];
		const { request } = await runTurn({ engine: "stream-json", messages, systemPrompt: system });
		expect(request.prompt).toContain("keep answers short and exact.");
		expect(request.prompt).toContain("HEAD-MARKER");
		expect(bytes(request.prompt)).toBeLessThanOrEqual(STREAM_JSON_PROMPT_CAP);
	});

	it("40 archive pages and 42 request images together still fit under the cap", async () => {
		const requestImages = pagesOf(Array.from({ length: 42 }, (_, i) => 64 + i));
		const messages = [archiveOf(pagesOf(Array.from({ length: 40 }, () => 64)), 12_000), ompAssistant("Resumed."), userWith(userBytes(12_000), requestImages)];
		const { request } = await runTurn({ engine: "stream-json", messages });
		expect(request.prompt).toContain("staged in order");
		expect(bytes(request.prompt)).toBeLessThanOrEqual(STREAM_JSON_PROMPT_CAP);
	});

	it("shrinks a multibyte archive to fit instead of dropping it, with the real `oldest→newest` preamble", async () => {
		expect(SNAP_PREAMBLE).toContain("oldest→newest");
		const messages = [archiveOf(pagesOf(Array.from({ length: 8 }, () => 64)), 23_000, false), ompAssistant("Resumed."), ompUser(userBytes(12_300))];
		const { request } = await runTurn({ engine: "stream-json", messages });
		expect(request.prompt).toContain("HEAD-MARKER");
		expect(request.prompt).toContain("staged in order");
		expect(bytes(request.prompt)).toBeLessThanOrEqual(STREAM_JSON_PROMPT_CAP);
	});

	it("shrinks a digest of CJK text by its UTF-8 size", async () => {
		const cjk = summaryMessage([text(SNAP_PREAMBLE), text(`${"漢".repeat(6_000)} HEAD-MARKER\n-------------- imaged middle below\n`), ...pagesOf([64]), text(`-------------- imaged middle above\n${"字".repeat(6_000)}`)]);
		const { request } = await runTurn({ engine: "stream-json", messages: [cjk, ompAssistant("Resumed."), ompUser(userBytes(9_000))] });
		expect(request.prompt).toContain("漢");
		expect(bytes(request.prompt)).toBeLessThanOrEqual(STREAM_JSON_PROMPT_CAP);
	});
});

describe("a summary counts as delivered only when every page reached the model", () => {
	const bigArchive = () => archiveOf(pagesOf([1_200_000, 1_200_000]), 2_000);
	const follow = (...rest: unknown[]) => [bigArchive(), ompAssistant("Resumed."), ompUser("first"), ompAssistant("Reply one."), ...rest];

	it("ACP: a page lost to a staging failure is sent again once staging works", async () => {
		const s = session({ rotated: true });
		const first = await s.turn([bigArchive(), ompAssistant("Resumed."), ompUser("first")], { stageTmp: missingDir() });
		expect(first.images).toHaveLength(1);
		expect(first.contextBlock?.text).toContain("omitted (it could not be written to disk)");
		expect(first.contextBlock?.text).not.toContain("no file-reading tool");
		expect(s.store.get(s.key)?.digestSummaryId).toBeUndefined();
		const second = await s.turn(follow(ompUser("second")));
		expect(second.conversationId).toBe("conv-fresh");
		expect(second.contextBlock?.text).toContain("HEAD-MARKER");
		expect(second.contextBlock?.text).toContain("staged at");
		expect(s.store.get(s.key)?.digestSummaryId).toBe(compactionFingerprint(bigArchive() as unknown as Message));
	});

	it("ACP: with no reader the summary text ships once, its pages marked omitted, and is not sent again", async () => {
		const s = session({ rotated: true });
		const first = await s.turn([bigArchive(), ompAssistant("Resumed."), ompUser("first")], { toolChoice: "none" });
		expect(first.contextBlock?.text).toContain("omitted (no file-reading tool is bridged)");
		expect(s.store.get(s.key)?.digestSummaryId).toBe(compactionFingerprint(bigArchive() as unknown as Message));
		const second = await s.turn(follow(ompUser("second")));
		expect(second.contextBlock?.text ?? "").not.toContain("HEAD-MARKER");
	});

	it("stream-json: a failed staging promises no images and the summary comes again", async () => {
		const s = session({ engine: "stream-json", rotated: true });
		const first = await s.turn([snapSummary(), ompAssistant("Resumed."), ompUser("first")], { stageTmp: missingDir() });
		expect(first.prompt).toContain("could not be delivered");
		expect(first.prompt).not.toContain("that accompany this message");
		expect(s.store.get(s.key)?.digestSummaryId).toBeUndefined();
		const second = await s.turn([snapSummary(), ompAssistant("Resumed."), ompUser("first"), ompAssistant("Reply one."), ompUser("second")]);
		expect(second.prompt).toContain("staged in order");
		expect(s.store.get(s.key)?.digestSummaryId).toBeDefined();
	});

	it("stream-json: with file access off the summary text ships once, saying its pages are unavailable", async () => {
		const s = session({ engine: "stream-json", rotated: true });
		const first = await s.turn([snapSummary(), ompAssistant("Resumed."), ompUser("first")], { toolChoice: "none" });
		expect(first.prompt).toContain("HEAD-MARKER");
		expect(first.prompt).toContain("could not be delivered to this turn");
		expect(first.prompt).not.toContain("that accompany this message");
		expect(s.store.get(s.key)?.digestSummaryId).toBe(compactionFingerprint(snapSummary() as unknown as Message));
		const second = await s.turn([snapSummary(), ompAssistant("Resumed."), ompUser("first"), ompAssistant("Reply one."), ompUser("second")]);
		expect(second.prompt).not.toContain("HEAD-MARKER");
	});
});

describe("staged pages need a reader", () => {
	const big = () => [archiveOf(pagesOf([1_200_000, 1_200_000]), 2_000), ompAssistant("Resumed."), ompUser("What did we archive?")];

	it("ACP without the bridged read tool omits the pages that must move to disk instead of staging them", async () => {
		const { request, store, key } = await runTurn({ messages: big(), catalog: ["bash"] });
		expect(request.contextBlock?.text).toContain("omitted (no file-reading tool is bridged)");
		expect(request.contextBlock?.text).not.toContain("staged at");
		expect(stagedFiles()).toEqual([]);
		expect(store.get(key)?.digestSummaryId).toBeDefined();
	});

	it("ACP with the bridged read tool stages them and records the summary", async () => {
		const { request, store, key } = await runTurn({ messages: big(), catalog: ["read", "bash"] });
		expect(request.contextBlock?.text).toContain("staged at");
		expect(store.get(key)?.digestSummaryId).toBeDefined();
	});

	it("stream-json stages the pages for agy's own file viewer, without the bridged read tool", async () => {
		const { request, store, key } = await runTurn({ engine: "stream-json", catalog: ["bash"] });
		expect(request.prompt).toContain("staged in order");
		expect(request.prompt).toContain("your own file-viewing tool");
		expect(request.prompt).not.toContain("pi read tool");
		expect(stagedFiles()).toHaveLength(3);
		expect(store.get(key)?.digestSummaryId).toBeDefined();
	});

	it("stream-json stages them with bridged tools off too", async () => {
		setEnv("AGY_BRIDGE_TOOLS", "none");
		const { request } = await runTurn({ engine: "stream-json" });
		expect(request.prompt).toContain("staged in order");
	});

	it("stream-json points user-attached images at agy's own file viewer", async () => {
		const attach = { role: "user", content: [{ type: "text", text: "What is in this picture?" }, { type: "image", data: page(7), mimeType: "image/png" }], timestamp: 9 };
		const { request } = await runTurn({ engine: "stream-json", catalog: ["bash"], messages: [snapSummary(), ompAssistant("Resumed."), attach] });
		expect(request.prompt).toContain("The user attached 1 image(s)");
		expect(request.prompt).toContain("your own file-viewing tool");
		expect(request.prompt).not.toContain("pi read tool");
	});
});

describe("a summary owed after the compaction rotation, with ordinary digests off", () => {
	const tailMessages = (...rest: unknown[]) => [snapSummary(), ompAssistant("Resumed."), ompUser(userBytes(95_600)), ompAssistant("Reply one."), ...rest];

	it("ACP: a question that fills the message defers the summary to the next turn on the new binding", async () => {
		setEnv("AGY_DIGEST", "off");
		const s = session({ rotated: true });
		const first = await s.turn([snapSummary(), ompAssistant("Resumed."), ompUser(userBytes(95_600))]);
		expect(first.contextBlock?.text ?? "").not.toContain("HEAD-MARKER");
		expect(first.images).toBeUndefined();
		const second = await s.turn(tailMessages(ompUser("short")));
		expect(second.conversationId).toBe("conv-fresh");
		expect(second.contextBlock?.text).toContain("HEAD-MARKER");
		expect(second.images?.map((i) => i.data)).toEqual(PAGES.map((p) => p.data));
		// Delivered: a third turn carries no summary again.
		const third = await s.turn(tailMessages(ompUser("short"), ompAssistant("Reply two."), ompUser("more")));
		expect(third.contextBlock?.text ?? "").not.toContain("HEAD-MARKER");
		expect(third.images).toBeUndefined();
	});

	it("stream-json: a staging failure at the first turn leaves the summary for the next one", async () => {
		setEnv("AGY_DIGEST", "off");
		const s = session({ engine: "stream-json", rotated: true });
		const first = await s.turn([snapSummary(), ompAssistant("Resumed."), ompUser("first")], { stageTmp: missingDir() });
		expect(first.prompt).toContain("could not be delivered");
		const second = await s.turn([snapSummary(), ompAssistant("Resumed."), ompUser("first"), ompAssistant("Reply one."), ompUser("second")]);
		expect(second.conversationId).toBe("conv-fresh");
		expect(second.prompt).toContain("HEAD-MARKER");
		expect(second.prompt).toContain("staged in order");
	});
});

describe("an owed summary delivered by a turn that parks", () => {
	it("is recorded at the park, so the next turn does not send it again", async () => {
		setEnv("AGY_DIGEST", "off");
		const s = session({ rotated: true, parkTurns: [2] });
		const messages = (...rest: unknown[]) => [snapSummary(), ompAssistant("Resumed."), ompUser(userBytes(95_600)), ompAssistant("Reply one."), ...rest];
		await s.turn([snapSummary(), ompAssistant("Resumed."), ompUser(userBytes(95_600))]);
		// The second turn ships the owed summary, then parks on a bridge call.
		const second = await s.turn(messages(ompUser("short")));
		expect(second.contextBlock?.text).toContain("HEAD-MARKER");
		expect(s.store.get(s.key)?.digestSummaryId).toBe(compactionFingerprint(snapSummary() as unknown as Message));
		expect(s.pending.size).toBe(0);
	});
});

describe("archive pages belong to the OMP snapcompact shape only", () => {
	it("under pi, a question that quotes the summary wording sends its attachment once", async () => {
		__setHostForTests("pi");
		const quoting = userWith("what does 'compacted into the following summary' mean?", pagesOf([64]));
		const { request } = await runTurn({ rotated: false, messages: [ompUser("hi"), ompAssistant("hello"), quoting] });
		expect(request.images).toHaveLength(1);
	});

	it("keeps the plain summary id for a message that is not an OMP archive", () => {
		__setHostForTests("pi");
		const quoting = userWith("compacted into the following summary", pagesOf([64])) as unknown as Message;
		expect(compactionFingerprint(quoting)).toMatch(/^\d+:[0-9a-f]+$/);
	});
});

describe("oversized snapcompact archive beside kept post-compaction delta", () => {
	const bigSnapSummary = () =>
		summaryMessage([
			text(SNAP_PREAMBLE),
			text(`OPENING-GOAL ${"o".repeat(50_000)} STALE-MIDDLE ${"m".repeat(25_000)}\n-------------- imaged middle below\n`),
			...PAGES,
			text(`-------------- imaged middle above\n${"n".repeat(70_000)} NEWEST-DEC-17`),
		]);

	it("reserves room for post-compaction delta and keeps head and tail of HISTORY", () => {
		const messages = [
			bigSnapSummary(),
			ompAssistant("Found the exact smoking gun: Fix #1 and Fix #2."),
			ompUser("implement both Fix #1 and Fix #2"),
			ompAssistant("Reading ledger.py"),
			ompUser("next"),
		] as unknown as Message[];
		const res = buildContextDigestResult(messages, 0, { bound: false, maxChars: 70_000, end: 4 });
		expect(res.text.length).toBeLessThanOrEqual(70_000);
		expect(res.text).toContain("implement both Fix #1 and Fix #2");
		expect(res.text).toContain("Found the exact smoking gun: Fix #1 and Fix #2.");
		expect(res.text).toContain("continues in 3 image(s) that accompany this message");
		expect(res.text).toContain("HISTORY\n===================");
		expect(res.text).toContain("[truncated]");
		expect(res.text).toContain("OPENING-GOAL");
		expect(res.text).toContain("NEWEST-DEC-17");
		expect(res.text).not.toContain("STALE-MIDDLE");
		expect(res.deliveredFrom).toBe(1);
		expect(res.summaryImages?.map((i) => i.data)).toEqual(PAGES.map((p) => p.data));
		expect(res.summaryDeferred).toBeUndefined();
	});

	it("caps delta reserve at half the budget when both summary and delta exceed maxChars", () => {
		const hugeDelta = Array.from({ length: 12 }, (_, i) => ompUser(`delta-turn-${i} ${"d".repeat(7_500)}`));
		const messages = [bigSnapSummary(), ...hugeDelta, ompUser("now")] as unknown as Message[];
		const res = buildContextDigestResult(messages, 0, { bound: false, maxChars: 70_000, end: messages.length - 1 });
		expect(res.text.length).toBeLessThanOrEqual(70_000);
		expect(res.text).toContain("delta-turn-11");
		expect(res.text).toContain("OPENING-GOAL");
		expect(res.text).toContain("NEWEST-DEC-17");
		expect(res.text).toContain("continues in 3 image(s) that accompany this message");
		expect(res.summaryImages?.map((i) => i.data)).toEqual(PAGES.map((p) => p.data));
		expect(res.deliveredFrom).toBeLessThan(messages.length - 1);
	});

	it("on ACP compaction rotation, ships kept recent turns and archive head+tail within the message budget", async () => {
		const messages = [
			bigSnapSummary(),
			ompAssistant("Found the exact smoking gun: Fix #1 and Fix #2."),
			ompUser("implement both Fix #1 and Fix #2"),
			ompAssistant("Reading ledger.py"),
			ompUser("Continue with the implementation."),
		];
		const { request } = await runTurn({ engine: "acp", rotated: true, messages });
		expect(messageBytes(request)).toBeLessThanOrEqual(ACP_MESSAGE_BUDGET_BYTES);
		expect(request.contextBlock?.text).toContain("implement both Fix #1 and Fix #2");
		expect(request.contextBlock?.text).toContain("Found the exact smoking gun: Fix #1 and Fix #2.");
		expect(request.contextBlock?.text).toContain("OPENING-GOAL");
		expect(request.contextBlock?.text).toContain("NEWEST-DEC-17");
		expect(request.contextBlock?.text).not.toContain("STALE-MIDDLE");
		expect(request.images?.map((i) => i.data)).toEqual(PAGES.map((p) => p.data));
	});
});
