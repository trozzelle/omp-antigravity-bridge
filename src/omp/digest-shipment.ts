// Outbound turn digest shipment: fitting a digest (and any snapcompact
// summary images) against the composed turn that actually ships, and packing the
// as-if-fresh fallback message for ACP session/load failures.
//
// Under pi (`!isOmpHost()`), every path keeps the pre-fork byte checks (no
// shrink retries, no page extraction). All helpers live at module scope for
// Bun TDZ safety and never import from `provider.ts` at runtime.
// Run: npm test

import type { Message } from "@earendil-works/pi-ai";
import type { DriverTurnRequest } from "../driver-types.js";
import {
	ACP_DIGEST_UNCAPPED,
	ACP_MESSAGE_BUDGET_BYTES,
	acpMessageBytes,
	fitDigestToFinalText,
	type AcpDigestFit,
} from "../acp/message-budget.js";
import {
	packWithSummaryImages,
	summaryImageNote,
	summaryPagesNote,
	type PackedSummaryFrame,
} from "../acp/summary-images.js";
import type { DigestOptions, DigestResult } from "../provider.js";
import { ompFreshCompactionDigestCap } from "./compaction-delivery.js";
import { isOmpHost } from "./host.js";

/** One turn as it ships: prompt text, ACP's context block and images, and
 *  its size against the engine's text limit. `pagesLost` counts the summary
 *  pages that did not reach the model. */
export interface TurnShipment {
	prompt: string;
	contextBlock?: { uri: string; text: string };
	images?: Array<{ data: string; mimeType: string }>;
	bytes: number;
	pagesLost: number;
}

/** Shared inputs for packing an as-if-fresh ACP message (the session/load
 *  fallback variant and the sync rebuild fallback). */
export interface FreshDigestContext {
	messages: Message[];
	messageCount: number;
	runStart: number;
	compactionResume: boolean;
	digestWanted: boolean;
	canReadFiles: boolean;
	acpDigest: AcpDigestFit;
}

export function buildFreshDigest(
	ctx: FreshDigestContext,
	prompt: string,
	cap: number,
	reserve = 0,
): DigestResult | undefined {
	if (!ctx.digestWanted) return undefined;
	const promptBytes = Buffer.byteLength(prompt, "utf8") + reserve;
	const maxChars = ctx.acpDigest.chars(promptBytes, cap);
	if (maxChars === null) return undefined;
	const built = ctx.acpDigest.builder(promptBytes)(ctx.messages, 0, {
		bound: false,
		maxChars,
		end: ctx.runStart,
		includeLast: ctx.compactionResume,
	});
	return built.text && ctx.acpDigest.fits(built.text, promptBytes) ? built : undefined;
}

/** The packed as-if-fresh message, its digest fitted against the final text
 *  like the main request's (`first` is a digest already built). */
export function packFreshDigest(
	ctx: FreshDigestContext,
	prompt: string,
	images: Array<{ data: string; mimeType: string }>,
	cap: number,
	first?: DigestResult,
): PackedSummaryFrame {
	let reserve = 0;
	return fitDigestToFinalText({
		limit: ACP_MESSAGE_BUDGET_BYTES,
		first: first ?? buildFreshDigest(ctx, prompt, cap, 0),
		shrink: (_prev, over) => buildFreshDigest(ctx, prompt, cap, (reserve += over)),
		compose: (d) =>
			packWithSummaryImages(
				{
					prompt,
					images,
					contextBlock: d
						? { uri: `urn:pi-bridge:context-digest/fresh/${ctx.messageCount}`, text: ctx.acpDigest.block(d.text) }
						: undefined,
				},
				d?.summaryImages ?? [],
				ctx.canReadFiles,
			),
		bytes: (packed) => acpMessageBytes(packed.prompt, packed.contextBlock?.text),
	}).composed;
}

/** Lazy as-if-fresh fallback variant for ACP bound turns whose `session/load`
 *  fails and opens a fresh conversation mid-turn (issue #25). */
export function createAcpFallbackVariant(
	ctx: FreshDigestContext,
	fresh: { sys: string | undefined; prompt: string },
	images: Array<{ data: string; mimeType: string }>,
	cap: number,
): DriverTurnRequest["fallback"] {
	const first = buildFreshDigest(ctx, fresh.prompt, cap, 0);
	// Both features off: the variant would equal the plain prompt.
	if (fresh.sys === undefined && !first) return undefined;
	// Packing hashes every page and may stage them, for a variant most
	// turns never use: it runs when the driver swaps the variant in.
	let packed: PackedSummaryFrame | undefined;
	const pack = () => (packed ??= packFreshDigest(ctx, fresh.prompt, images, cap, first));
	return {
		get prompt() {
			return pack().prompt;
		},
		get contextBlock() {
			return pack().contextBlock;
		},
		// The variant owns its complete image set: an empty array keeps
		// the main request's summary pages off the recreated conversation.
		get images() {
			return pack().images;
		},
	};
}

export interface DigestShipmentInput {
	engine: "stream-json" | "acp";
	ephemeral: boolean;
	bound: boolean;
	watermark: number;
	seenSummaryId: string | undefined;
	messages: Message[];
	messageCount: number;
	runStart: number;
	compactionHandoff: boolean;
	hasCompactionSummary: boolean;
	compactionResume: boolean;
	digestWanted: boolean;
	resume: boolean;
	lateCount: number;
	deliveredPrompt: string;
	runImages: Array<{ data: string; mimeType: string }>;
	requestImageNote: string;
	canReadFiles: boolean;
	summaryPagesReadable: boolean;
	acpDigestMaxChars: number;
	handoffDigestCap: number | undefined;
	syncFreshFallback: boolean;
	streamJsonPromptCap: number;
	streamJsonPromptMargin: number;
	acpDigest: AcpDigestFit;
	digestMaxCharsForEngine: (engine: string, promptLength: number, acpMaxChars?: number) => number | null;
	buildContextDigestResult: (messages: Message[], watermark: number, opts?: DigestOptions) => DigestResult;
	composePrompt: (inlineDigest: string) => string;
	stagePromptImages: (imgs: Array<{ data: string; mimeType: string }>) => { paths: string[] } | null;
	log?: (event: string, data?: unknown, level?: "debug" | "info" | "warn" | "error") => void;
}

export interface DigestShipmentResult {
	shipment: TurnShipment;
	digestFinal: string;
	digestDropped: boolean;
	summaryIncomplete: boolean;
}

/** Build, fit, and pack the outbound digest turn (ACP resource block or
 *  stream-json inline prompt) plus any snapcompact summary images. */
export function shipDigestTurn(input: DigestShipmentInput): DigestShipmentResult {
	const promptBytes = Buffer.byteLength(input.deliveredPrompt, "utf8");
	// ACP: the digest block and the prompt text ride one session/prompt
	// message, and agy cuts a message past the budget, trailing question
	// included. The digest is the only part the bridge may shrink, so it
	// gets the room the prompt text (system prompt and late results
	// included) leaves. Prompt text that fills the message alone still
	// ships, with a warning (not for one-shot calls, whose material is the
	// transcript the bridge serialized).
	const acpPrompt = input.engine === "acp" ? input.composePrompt("") : undefined;
	const acpPromptBytes = acpPrompt === undefined ? 0 : Buffer.byteLength(acpPrompt, "utf8");
	// (OMP) A fresh conversation behind a compaction knows only what the
	// digest tells it: undefined for every other turn, and under pi.
	const freshCompactionCap = ompFreshCompactionDigestCap({
		ephemeral: input.ephemeral,
		bound: input.bound,
		compactionHandoff: input.compactionHandoff,
		hasCompactionSummary: input.hasCompactionSummary,
	});
	const acpCap =
		input.handoffDigestCap ??
		// A fresh conversation that knows only what the digest tells it
		// gets the whole message, not the per-turn cap: a sync fallback,
		// and (OMP) one behind a compaction.
		(input.syncFreshFallback ? ACP_DIGEST_UNCAPPED : (freshCompactionCap ?? input.acpDigestMaxChars));
	const acpMaxChars = acpPrompt === undefined ? null : input.acpDigest.chars(acpPromptBytes, acpCap);
	const acpPromptFull = acpPrompt !== undefined && acpMaxChars === null;
	// Only text past the budget risks agy's cut; text that fits but leaves
	// no room for the digest framing just ships without one.
	if (acpPromptFull && !input.ephemeral && acpPromptBytes > ACP_MESSAGE_BUDGET_BYTES) {
		input.log?.("acp-message-over-budget", { bytes: acpPromptBytes, budget: ACP_MESSAGE_BUDGET_BYTES }, "warn");
	}
	// A truncated run ships alone: the digest budget is spent, and a
	// marker-only digest beside a sliced prompt is noise that also breaks
	// agy's server-side prompt cache. So does ACP prompt text that fills
	// the message by itself: the window is skipped on purpose.
	const wantDigest = input.digestWanted && !acpPromptFull;
	// stream-json behind a compaction: the whole prompt under the silent-drop
	// cap instead of the per-turn cap; the final-text fit below trims the
	// digest to whatever the framing and notes leave.
	const streamJsonRoom = input.streamJsonPromptCap - promptBytes;
	const maxChars =
		acpPrompt !== undefined
			? acpMaxChars
			: freshCompactionCap !== undefined
				? streamJsonRoom > 0
					? streamJsonRoom
					: null
				: input.digestMaxCharsForEngine(input.engine, promptBytes, input.acpDigestMaxChars);
	const buildDigest = acpPrompt !== undefined ? input.acpDigest.builder(acpPromptBytes) : input.buildContextDigestResult;
	// A late delivery into a conversation agy already holds stays digest-less
	// (the digest would re-send context agy has); into a fresh conversation
	// (post-preempt rotation, #33) the late prompt is the FIRST thing agy
	// sees, so the digest must ship with it.
	const digestSkipsLate = input.lateCount > 0 && input.bound;
	const digestOpts: DigestOptions = {
		bound: input.bound,
		seenSummaryId: input.seenSummaryId,
		end: input.runStart,
		includeLast: input.compactionResume,
		omitSummaryImages: !input.summaryPagesReadable,
	};
	const digestRes =
		wantDigest && maxChars !== null && !digestSkipsLate && !input.resume
			? buildDigest(input.messages, input.watermark, { ...digestOpts, maxChars })
			: undefined;
	const digest = digestRes?.text ?? "";

	// stream-json takes no image blocks: a digest's summary images are staged
	// to files like the user's, under their own note. ACP sends them inline.
	// The fit below composes the turn several times: stage the pages once.
	let stagedSummary: { count: number; note: string; failed: boolean } | undefined;
	const stageSummaryImageNote = (imgs: Array<{ data: string; mimeType: string }>): { note: string; failed: boolean } => {
		if (input.engine === "acp" || imgs.length === 0) return { note: "", failed: false };
		if (stagedSummary?.count === imgs.length) return stagedSummary;
		const staged = input.stagePromptImages(imgs);
		if (!staged) input.log?.("turn-warning", { reason: "summary-image-staging-failed", count: imgs.length }, "warn");
		stagedSummary = { count: imgs.length, note: summaryImageNote(imgs.length, staged?.paths ?? null), failed: !staged };
		return stagedSummary;
	};

	// What a digest ships as: the whole turn (ACP: the message's prompt and
	// context block with the frame's offload notes; stream-json: the prompt
	// with its staged-file notes) and its final size. The digest is fitted
	// against THIS, the text that goes out, not against a prediction of the
	// notes that get appended (staged paths, omission notices, inline
	// system text, request-image notes).
	// Under pi the digest keeps the check it always had (its own bytes beside
	// the prompt text, dropped whole when over); the final-text fit is OMP's.
	const finalFit = isOmpHost();
	const shipDigest = (res: DigestResult | undefined): TurnShipment => {
		const text = res?.text ?? "";
		const pages = res?.summaryImages ?? [];
		if (acpPrompt !== undefined) {
			const packed = packWithSummaryImages(
				{
					prompt: acpPrompt,
					images: input.runImages,
					contextBlock: text ? { uri: `urn:pi-bridge:context-digest/${input.messageCount}`, text: input.acpDigest.block(text) } : undefined,
				},
				pages,
				input.canReadFiles,
			);
			return {
				prompt: packed.prompt,
				contextBlock: packed.contextBlock,
				images: packed.images.length > 0 ? packed.images : undefined,
				bytes: finalFit
					? acpMessageBytes(packed.prompt, packed.contextBlock?.text)
					: acpMessageBytes(acpPrompt, text ? input.acpDigest.block(text) : ""),
				pagesLost: packed.summaryOmitted,
			};
		}
		const stage = stageSummaryImageNote(pages);
		// With no staged pages the digest's line about them promises nothing.
		const digestText = stage.failed ? text.replace(summaryPagesNote(pages.length), "") : text;
		const prompt = input.composePrompt(digestText) + input.requestImageNote + stage.note;
		return {
			prompt,
			images: input.runImages.length > 0 ? input.runImages : undefined,
			bytes: finalFit
				? Buffer.byteLength(prompt, "utf8")
				: promptBytes + input.streamJsonPromptMargin + Buffer.byteLength(text, "utf8"),
			pagesLost: stage.failed ? pages.length : 0,
		};
	};

	// A smaller digest for a turn that came out `over` bytes too long: ACP
	// takes the overflow out of the room beside the prompt text, stream-json
	// scales the character cap by the bytes (a multibyte digest is not
	// discarded, it shrinks).
	let acpReserve = 0;
	const shrinkDigest = (prev: DigestResult, over: number): DigestResult | undefined => {
		let next: DigestResult;
		if (acpPrompt !== undefined) {
			acpReserve += over;
			const room = acpPromptBytes + acpReserve;
			const chars = input.acpDigest.chars(room, acpCap);
			if (chars === null) return undefined;
			next = input.acpDigest.builder(room)(input.messages, input.watermark, { ...digestOpts, maxChars: chars });
			if (!input.acpDigest.fits(next.text, room)) return undefined;
		} else {
			const prevBytes = Buffer.byteLength(prev.text, "utf8");
			const chars = Math.floor((prev.text.length * (prevBytes - over)) / prevBytes) - 64;
			if (chars <= 0) return undefined;
			next = input.buildContextDigestResult(input.messages, input.watermark, { ...digestOpts, maxChars: chars });
		}
		return next.text ? next : undefined;
	};

	// ACP frames over the budget offload images instead of silently
	// hitting the engine truncation band (issue #56), and the stream-json
	// CLI silently drops a prompt past its cap (issue #2): both limits
	// are checked on the turn as composed.
	const fitted = fitDigestToFinalText({
		limit: acpPrompt !== undefined ? ACP_MESSAGE_BUDGET_BYTES : input.streamJsonPromptCap,
		first: digestRes?.text ? digestRes : undefined,
		shrink: finalFit ? shrinkDigest : () => undefined,
		compose: shipDigest,
		bytes: (turn) => turn.bytes,
	});
	const shipment = fitted.composed;
	const finalDigest = fitted.digest;
	const digestFinal = finalDigest?.text ?? "";
	const digestDropped = wantDigest && (maxChars === null || (digest !== "" && !digestFinal));

	input.log?.(
		"digest",
		{
			engine: input.engine,
			bound: input.bound,
			maxChars,
			bytes: digestFinal ? Buffer.byteLength(digestFinal, "utf8") : 0,
			windowStart: finalDigest?.windowStart ?? digestRes?.windowStart,
			windowEnd: finalDigest?.windowEnd ?? digestRes?.windowEnd,
			deliveredFrom: finalDigest?.deliveredFrom ?? digestRes?.deliveredFrom,
			shipped: Boolean(digestFinal),
		},
		digestDropped ? "warn" : "info",
	);

	// A summary whose text was deferred or whose pages failed to reach the
	// model stays undelivered so a later turn ships it again.
	const summaryIncomplete = finalDigest?.summaryDeferred === true || shipment.pagesLost > 0;
	return { shipment, digestFinal, digestDropped, summaryIncomplete };
}
