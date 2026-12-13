// Compaction-summary images in an outbound turn. OMP's snapcompact compaction
// keeps the middle of the archived history as image pages inside the summary
// message; the digest that carries the summary says so, and these images have
// to travel with it. ACP packs them into the frame; stream-json stages them as
// files (provider.ts).
// Run: npm test

import { createHash } from "node:crypto";
import type { StagedImageRef } from "../history-projection.js";
import {
	type PackedPromptFrame,
	type PromptContextBlock,
	type PromptImage,
	packPromptFrame,
	toFrameImages,
} from "./frame-pack.js";

/** The digest's own line about the summary's images: it leads the summary, so
 *  a digest cut short of it cannot send the images either (see
 *  buildContextDigestResult). */
export function summaryPagesNote(count: number): string {
	return `[This summary continues in ${count} image(s) that accompany this message, in order. Any not attached inline are listed at the end of this message with their file paths. Read them in order: they hold the part of the history the text marks as imaged.]\n`;
}

/** The digest's line when the turn cannot carry the summary's images at all
 *  (no tool to read staged files): the text still ships, and says what is
 *  missing instead of pointing at images that are not there. */
export function summaryPagesWithheldNote(count: number): string {
	return `[This summary continues in ${count} image(s) that could not be delivered to this turn; the part of the history the text marks as imaged is not available here.]\n`;
}

/** A packed ACP frame plus how many of the summary's pages were lost to a
 *  failed staging write (a transient failure worth a retry). */
export interface PackedSummaryFrame extends PackedPromptFrame {
	summaryOmitted: number;
}

/** Pack an ACP session/prompt frame whose digest carries summary images.
 *  The summary images ride before the request's own images, as the oldest
 *  content, so they are the first to move to disk when the frame is over
 *  budget; the context block then lists, in the summary's order, which ones
 *  moved (with their staged paths) or were dropped. */
export function packWithSummaryImages(
	input: { prompt: string; images: readonly PromptImage[]; contextBlock?: PromptContextBlock },
	summaryImages: readonly PromptImage[],
	canReadFiles: boolean,
): PackedSummaryFrame {
	const summaryFrames = toFrameImages(summaryImages, "history");
	const block = input.contextBlock;
	let summaryOmitted = 0;
	const packed = packPromptFrame(
		{ prompt: input.prompt, images: [...summaryFrames, ...toFrameImages(input.images, "request")], contextBlock: block },
		{
			canReadFiles,
			renderContextBlock:
				summaryFrames.length > 0
					? (refs, removed) => {
							// Removal is oldest first and history images come first, so the
							// pages that left the frame are the first `removed` ones, by
							// position: two identical pages share a file but only one may
							// have moved.
							const lines: string[] = [];
							summaryOmitted = 0;
							for (let i = 0; i < Math.min(removed, summaryFrames.length); i++) {
								const ref = refs.get(summaryFrames[i]!.sha256);
								if (!ref) continue;
								// Only a failed write is transient: with no reader the pages are
							// unavailable by configuration and a retry would not change that.
							if (!ref.stagedPath && canReadFiles) summaryOmitted++;
								lines.push(movedLine(i, ref, canReadFiles));
							}
							return block && lines.length > 0 ? withMovedSummaryImages(block, summaryFrames.length, lines) : undefined;
						}
					: undefined,
		},
	);
	return { ...packed, summaryOmitted };
}

function movedLine(index: number, ref: StagedImageRef, canReadFiles: boolean): string {
	if (ref.stagedPath) return `- image ${index + 1}: staged at ${ref.stagedPath}`;
	return `- image ${index + 1}: omitted (${canReadFiles ? "it could not be written to disk" : "no file-reading tool is bridged"})`;
}

function withMovedSummaryImages(block: PromptContextBlock, total: number, lines: readonly string[]): PromptContextBlock {
	const note = `\n\n[${lines.length} of the summary's ${total} image(s) did not fit this message. In the summary's order, read the staged ones with the read tool:\n${lines.join("\n")}\n]`;
	return { ...block, text: `${block.text}${note}` };
}

/** Note for the stream-json prompt: the CLI takes no image blocks, so the
 *  summary images are staged to files agy opens with its own file viewer.
 *  `paths` null means staging failed. */
export function summaryImageNote(count: number, paths: readonly string[] | null): string {
	if (count === 0) return "";
	if (!paths) return `\n\n[The compaction summary's ${count} image(s) could not be delivered to this turn.]`;
	return `\n\n[The compaction summary above continues in ${count} image(s), staged in order at:\n${paths.map((p) => `- ${p}`).join("\n")}\nView them in that order with your own file-viewing tool on these exact paths; it shows you the image content.]`;
}

/** The image blocks of a message's content, in order. */
export function imageBlocks(content: unknown): PromptImage[] {
	if (!Array.isArray(content)) return [];
	const images: PromptImage[] = [];
	for (const b of content) {
		if (typeof b !== "object" || b === null || !("type" in b) || b.type !== "image") continue;
		if (!("data" in b) || typeof b.data !== "string" || !("mimeType" in b) || typeof b.mimeType !== "string") continue;
		images.push({ data: b.data, mimeType: b.mimeType });
	}
	return images;
}

const imagesIdentityCache = new WeakMap<object, string>();

/** Count and content hash of a message's images in order ("" for none). Cached
 *  per content array: the pages run to megabytes and the fingerprint is
 *  computed on every turn. */
export function imagesIdentity(content: unknown): string {
	if (!Array.isArray(content)) return "";
	const cached = imagesIdentityCache.get(content);
	if (cached !== undefined) return cached;
	const images = imageBlocks(content);
	let identity = "";
	if (images.length > 0) {
		const h = createHash("sha256");
		for (const img of images) h.update(img.mimeType).update("\0").update(img.data).update("\0");
		identity = `p${images.length}.${h.digest("hex").slice(0, 16)}`;
	}
	imagesIdentityCache.set(content, identity);
	return identity;
}
