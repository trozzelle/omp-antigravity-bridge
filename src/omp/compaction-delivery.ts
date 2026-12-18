// Delivery policy for a fresh agy conversation behind an OMP compaction.
//
// After a compaction the bridge opens a new agy conversation that knows only
// what the context summary tells it, so the summary and the turns since must
// not be cut to the per-turn digest cap. Both the main dispatch and the
// session-load fallback (a bound turn whose conversation could not be loaded
// starts empty) use the same policy; pi keeps its per-turn cap.
// Run: npm test

import type { Message } from "@earendil-works/pi-ai";
import type { PromptImage } from "../acp/frame-pack.js";
import { ACP_DIGEST_UNCAPPED } from "../acp/message-budget.js";
import { isOmpHost } from "./host.js";
import { imageBlocks, summaryPagesNote, summaryPagesWithheldNote } from "../acp/summary-images.js";
import type { AgySession, SessionStore } from "../sessions.js";
import { isOmpSnapcompactSummary } from "./context.js";

/** ACP digest cap for a fresh conversation behind a compaction: uncapped (the
 *  room left in the message bounds it). Undefined for every other call, and
 *  always under pi. `bound` is whether the conversation already holds the
 *  session's history. */
export function ompFreshCompactionDigestCap(state: {
	ephemeral: boolean;
	bound: boolean;
	compactionHandoff: boolean;
	hasCompactionSummary: boolean;
}): number | undefined {
	if (!isOmpHost() || state.ephemeral || state.bound) return undefined;
	return state.compactionHandoff || state.hasCompactionSummary ? ACP_DIGEST_UNCAPPED : undefined;
}

/** Whether a staged file can be read back this turn. OMP's `toolChoice: "none"`
 *  turns (`/handoff`, no-tool one-shots) refuse every tool call, so a path the
 *  model is told to read could never be opened. On stream-json agy opens a
 *  staged image with its own file viewer, which hands it the pixels (probed on
 *  agy 1.5.30, also outside the workspace and with no bridged tools), so no
 *  bridged tool is needed. On ACP the staged-file notes name the bridged
 *  `read` tool, which only a catalog that lists it can call (`readBridged`:
 *  the live bridge catalog; the `mcp` and `codemode` modes leave it out).
 *  Unchanged under pi. */
export function ompCanReadStagedFiles(
	engine: "acp" | "stream-json",
	bridgeToolsOn: boolean,
	toolChoice: unknown,
	readBridged: boolean | ((name: string) => boolean) = true,
): boolean {
	if (!isOmpHost()) return bridgeToolsOn;
	if (toolChoice === "none") return false;
	if (engine === "stream-json") return true;
	if (!bridgeToolsOn) return false;
	if (typeof readBridged === "function") {
		try {
			return readBridged("read");
		} catch {
			return true;
		}
	}
	return readBridged;
}

/** (OMP, stream-json) Note for user-attached images staged to files: agy
 *  opens them with its own file viewer, since stream-json does not bridge
 *  OMP's `read`. Undefined under pi, which keeps upstream's note. */
export function ompStagedImageNote(paths: readonly string[]): string | undefined {
	if (!isOmpHost()) return undefined;
	return `[The user attached ${paths.length} image(s) to this message. They are staged at:\n${paths.map((p) => `- ${p}`).join("\n")}\nView them with your own file-viewing tool on these exact paths; it shows you the image content.]`;
}

// A compaction summary that has not reached its conversation yet. The one-shot
// handoff latch (`pendingCompactionHandoff`) clears when a turn settles on a
// binding, but a turn can settle without the summary: the message left no room
// for it, or its images could not travel (stream-json with no reader, ACP
// staging failures). The obligation then rides on the same set under a second
// key until a turn delivers the summary, so it survives the binding the latch
// only covers while unbound.
const SUMMARY_OWED_SUFFIX = "\0summary-owed";

/** True while a summary the conversation behind `key` still lacks is owed. */
export function ompSummaryOwed(latch: Set<string> | undefined, key: string): boolean {
	return isOmpHost() && latch?.has(key + SUMMARY_OWED_SUFFIX) === true;
}

/** A turn settled on a binding: the handoff latch is spent. Under OMP the
 *  summary stays owed when this settle ended a pending handoff (or an owed
 *  one) and the transcript's summary is still undelivered. */
export function ompSettleCompactionHandoff(latch: Set<string> | undefined, key: string, summaryUndelivered: boolean): void {
	if (!latch) return;
	const owedKey = key + SUMMARY_OWED_SUFFIX;
	const pending = latch.delete(key) || latch.has(owedKey);
	if (!isOmpHost()) return;
	if (pending && summaryUndelivered) latch.add(owedKey);
	else latch.delete(owedKey);
}

const SNAPCOMPACT_HISTORY_MARKER = "HISTORY\n===================";

/** Cap for an OMP compaction summary when post-compaction delta turns are
 *  also present and both exceed `maxChars`. Reserves room for the newest
 *  delta turns (up to half of `maxChars`) so an oversized archive cannot
 *  starve recent kept history to zero. Under pi, returns `maxChars` unchanged. */
export function ompSummaryBudget(maxChars: number, summaryLen: number, deltaLen: number, sepLen: number): number {
	if (!isOmpHost() || maxChars <= 0 || deltaLen <= 0) return maxChars;
	if (summaryLen + sepLen + deltaLen <= maxChars) return maxChars;
	const deltaReserve = Math.min(deltaLen, Math.floor(maxChars / 2));
	return Math.max(0, maxChars - sepLen - deltaReserve);
}

/** Clamp an oversized compaction summary to `maxChars`. Snapcompact archives
 *  run oldest→newest under HISTORY, so preserve the header (including any
 *  image-page note and the HISTORY delimiter when it fits), a head slice of
 *  the opening context, and a larger tail slice of the newest archived turns
 *  instead of slicing from the head alone and dropping recent history. Other
 *  summaries read top-down and keep their head. */
export function ompClampSummaryPart(
	summaryPart: string,
	maxChars: number,
	isSnapcompact: boolean,
	imageNote: string,
	marker: string,
): string {
	if (maxChars <= 0 || summaryPart.length <= maxChars) return summaryPart;
	if (isOmpHost() && isSnapcompact) {
		const markerBlock = `\n${marker}\n`;
		const keepHeadAndTail = (prefix: string, body: string): string | null => {
			const bodyRoom = maxChars - prefix.length - markerBlock.length;
			if (bodyRoom <= 0) return null;
			const headRoom = Math.floor(bodyRoom / 4);
			const tailRoom = bodyRoom - headRoom;
			return `${prefix}${body.slice(0, headRoom)}${markerBlock}${body.slice(-tailRoom)}`;
		};
		const histIdx = summaryPart.indexOf(SNAPCOMPACT_HISTORY_MARKER);
		if (histIdx >= 0) {
			const prefixEnd = histIdx + SNAPCOMPACT_HISTORY_MARKER.length;
			const bodyStart = summaryPart[prefixEnd] === "\n" ? prefixEnd + 1 : prefixEnd;
			const prefix = summaryPart.slice(0, bodyStart);
			if (prefix.length <= Math.floor(maxChars / 2)) {
				const clamped = keepHeadAndTail(prefix, summaryPart.slice(bodyStart));
				if (clamped !== null) return clamped;
			}
		}
		const header = `[pi compaction summary]\n${imageNote}`;
		if (summaryPart.startsWith(header)) {
			const clamped = keepHeadAndTail(header, summaryPart.slice(header.length));
			if (clamped !== null) return clamped;
		}
	}
	const room = Math.max(0, maxChars - marker.length - 1);
	return `${summaryPart.slice(0, room)}\n${marker}`;
}

/** Image pages of a compaction summary: only OMP's snapcompact archive
 *  carries any. Under pi, or in any other message the compaction detector
 *  matches (a question quoting the summary wording), images are the user's
 *  own and travel as request images. */
export function ompSummaryPages(content: unknown, rawText: string): PromptImage[] {
	return isOmpSnapcompactSummary(rawText) ? imageBlocks(content) : [];
}

// OMP's provider image budget drops the oldest images of a request once a
// model's limit is reached, summary pages first, and appends this note in
// their place (or leaves it alone when nothing else remains).
const IMAGE_LIMIT_NOTE = /^\[(?:image|\d+ images?) omitted: provider image limit\]$/;

/** The content a summary's identity is computed over: under OMP, without the
 *  image-limit note. The summary stays the one agy already received when
 *  later images in the session push its pages out of OMP's request, so it is
 *  not sent again. Unchanged under pi. */
export function ompSummaryIdentityContent(content: unknown): unknown {
	if (!isOmpHost() || !Array.isArray(content)) return content;
	return content.filter((b) => !(typeof b === "object" && b !== null && b.type === "text" && typeof b.text === "string" && IMAGE_LIMIT_NOTE.test(b.text)));
}

// v1.23.2-omp.2 to .6 appended the page count and hash (`:p3.<16 hex>`) to a
// snapcompact summary's id. Identity is text-only now (pruning changes the
// pages); a stored id with that suffix still names the same summary.
const LEGACY_PAGES_SUFFIX = /:p\d+\.[0-9a-f]{16}$/;

/** Whether a stored summary id names the summary with this fingerprint. */
export function ompSameSummary(stored: string | undefined, fingerprint: string): boolean {
	if (stored === fingerprint) return true;
	return isOmpHost() && stored !== undefined && stored.replace(LEGACY_PAGES_SUFFIX, "") === fingerprint;
}

/** Summary image payload and digest note for a compaction summary message.
 *  Under pi, returns no images and an empty note. */
export function ompPrepareSummaryImages(
	content: unknown,
	rawText: string,
	omitSummaryImages: boolean,
): { summaryImages: PromptImage[]; imageNote: string } {
	const pages = ompSummaryPages(content, rawText);
	const withheld = omitSummaryImages && pages.length > 0;
	const summaryImages = omitSummaryImages ? [] : pages;
	const imageNote =
		summaryImages.length > 0
			? summaryPagesNote(summaryImages.length)
			: withheld
				? summaryPagesWithheldNote(pages.length)
				: "";
	return { summaryImages, imageNote };
}

/** Per-turn bookkeeping for a pending compaction handoff and its owed summary:
 *  tracks `settleSummaryId`, updates the handoff latch on settle, and claims an
 *  owed summary immediately when a bound turn parks. */
export interface CompactionDeliveryTracker {
	readonly summaryOwed: boolean;
	settleSummaryId: string | undefined;
	recordShipped(digestFinal: string, summaryIncomplete: boolean): void;
	settleHandoff(): void;
	settleOnPark(store: SessionStore, existing: AgySession | null | undefined, parkedConv: string): void;
}

export function createCompactionDeliveryTracker(opts: {
	ephemeral: boolean;
	latch: Set<string> | undefined;
	key: string;
	messages: Message[];
	initialSummaryId: string | undefined;
	findLastCompactionIdx: (messages: Message[]) => number;
	compactionFingerprint: (m: Message) => string;
}): CompactionDeliveryTracker {
	const summaryOwed = !opts.ephemeral && ompSummaryOwed(opts.latch, opts.key);
	let settleSummaryId = opts.initialSummaryId;
	const settleHandoff = (): void => {
		// A settle that binds the conversation spends the one-shot compaction
		// handoff. Under OMP a summary this turn did not deliver (settleSummaryId
		// still names an older one) stays owed to the binding for a later turn.
		const idx = isOmpHost() ? opts.findLastCompactionIdx(opts.messages) : -1;
		const undelivered = idx >= 0 && !ompSameSummary(settleSummaryId, opts.compactionFingerprint(opts.messages[idx]));
		ompSettleCompactionHandoff(opts.latch, opts.key, undelivered);
	};
	return {
		summaryOwed,
		get settleSummaryId() {
			return settleSummaryId;
		},
		set settleSummaryId(id: string | undefined) {
			settleSummaryId = id;
		},
		recordShipped(digestFinal, summaryIncomplete) {
			// The delivered summary id persists only when a digest actually shipped
			// WHOLE: late/resume/budget-skipped/incomplete turns keep the previous id.
			if (digestFinal && !summaryIncomplete) {
				const deliveredIdx = opts.findLastCompactionIdx(opts.messages);
				settleSummaryId = deliveredIdx >= 0 ? opts.compactionFingerprint(opts.messages[deliveredIdx]) : undefined;
			}
		},
		settleHandoff,
		settleOnPark(store, existing, parkedConv) {
			// A park proves the digest reached the bound conversation: an owed
			// summary it carried is delivered now, not when the turn settles.
			if (summaryOwed && existing && parkedConv === existing.conversationId) {
				store.set(opts.key, { ...(store.get(opts.key) ?? existing), digestSummaryId: settleSummaryId });
				settleHandoff();
			}
		},
	};
}
