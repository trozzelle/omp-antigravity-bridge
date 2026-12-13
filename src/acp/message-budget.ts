// One ACP session/prompt message: the size agy reads whole, and fitting a
// context digest beside the prompt text inside it. Shared by the digest flow
// (provider) and the sync handoff (acp/history-sync).
// Run: npm test

import type { Message } from "@earendil-works/pi-ai";
import type { DigestOptions, DigestResult } from "../provider.js";

/** One ACP session/prompt message, resource blocks and prompt text together,
 *  in UTF-8 bytes. agy cuts a larger message and the cut takes the
 *  trailing question block with it (scripts/omp/probe-acp-message-cut.mjs;
 *  agy 1.5.30, 2026-12-12: a 300,064-byte prose block kept its first 191,401
 *  bytes and a 100,108-byte one arrived whole; agy 1.5.22,
 *  2026-12-02: a 500,096-byte prose block kept its first 191,401 bytes, and
 *  prose blocks of 300k to 1M chars all lost their end; the cut point moves
 *  with the content, so it is no plain byte, word or model-token count).
 *  Prose and dense JSON blocks of 100k ASCII chars both kept both ends; 96k
 *  leaves margin. Counting bytes keeps multibyte text (3 bytes per CJK char)
 *  inside the same measured margin. */
export const ACP_MESSAGE_BUDGET_BYTES = 96_000;

/** Digest cap meaning "no per-turn cap": the room the prompt text leaves in
 *  the message bounds the digest instead. For conversations that know only
 *  what the digest tells them (OMP's /handoff, a sync fallback onto a fresh
 *  conversation). */
export const ACP_DIGEST_UNCAPPED = Number.POSITIVE_INFINITY;

/** UTF-8 size of one ACP message: prompt text plus resource block text. */
export function acpMessageBytes(prompt: string, contextText = ""): number {
	return Buffer.byteLength(prompt, "utf8") + Buffer.byteLength(contextText, "utf8");
}

type DigestBuilder = (messages: Message[], watermark: number, opts?: DigestOptions) => DigestResult;

/** A context digest fitted into one ACP message beside `promptBytes` of
 *  prompt text. The block is `preamble + separator + digest`. */
export interface AcpDigestFit {
	/** Char cap for the digest: at most `cap`, never more than the bytes the
	 *  prompt text leaves (a UTF-16 unit is at least one UTF-8 byte, so the
	 *  byte room bounds the chars). Null when the prompt text alone fills the
	 *  message. */
	chars(promptBytes: number, cap: number): number | null;
	/** True when a built digest fits beside `promptBytes`. */
	fits(digest: string, promptBytes: number): boolean;
	/** The digest builder sized for the byte room: it counts UTF-16 units, so
	 *  a multibyte digest over the room is rebuilt from a proportionally
	 *  smaller char budget. One still over after the retries comes back as
	 *  built, and the caller's fits() check drops it. */
	builder(promptBytes: number): DigestBuilder;
	/** The context block text for a digest. */
	block(digest: string): string;
}

/** Builds the fit for one digest framing. The builder and framing are passed
 *  in, so this module never imports the provider at run time. */
export function acpDigestFit(preamble: string, separator: string, build: DigestBuilder): AcpDigestFit {
	const framingBytes = Buffer.byteLength(preamble + separator, "utf8");
	const room = (promptBytes: number) => ACP_MESSAGE_BUDGET_BYTES - promptBytes - framingBytes;
	return {
		chars(promptBytes, cap) {
			const r = room(promptBytes);
			return r > 0 ? Math.min(cap, r) : null;
		},
		fits: (digest, promptBytes) => Buffer.byteLength(digest, "utf8") <= room(promptBytes),
		builder(promptBytes) {
			const r = room(promptBytes);
			return (messages, watermark, opts = {}) => {
				let res = build(messages, watermark, opts);
				for (let attempt = 0; attempt < 3; attempt++) {
					const bytes = Buffer.byteLength(res.text, "utf8");
					if (bytes <= r) break;
					// Scale what was built, not the cap: entries are packed whole, so
					// the text often sits well under the cap and a scaled cap would
					// rebuild the same text. Aim under the ratio: truncation markers
					// are budgeted loosely.
					const built = Math.min(opts.maxChars ?? res.text.length, res.text.length);
					const maxChars = Math.floor((built * r) / bytes) - 64;
					if (maxChars <= 0) break;
					res = build(messages, watermark, { ...opts, maxChars });
				}
				return res;
			};
		},
		block: (digest) => `${preamble}${separator}${digest}`,
	};
}

/** Fit a digest against the text that actually ships. Notes added after the
 *  digest is built (a list of staged paths, an omission notice, an inline
 *  system prompt) change what ships, so a budget predicted from the parts
 *  misses them. This composes the real turn, measures it, and when it is
 *  over `limit` asks `shrink` for a smaller digest, a few times; a digest
 *  that still does not fit is dropped and the turn ships without one (a
 *  prompt that fills the message alone keeps its existing rules).
 *  `first` is the initial digest, `shrink(prev, overflowBytes)` the next one
 *  (undefined for none left), `compose` the shipped turn for a digest. */
export function fitDigestToFinalText<D, T>(opts: {
	limit: number;
	first: D | undefined;
	shrink: (prev: D, overflowBytes: number) => D | undefined;
	compose: (digest: D | undefined) => T;
	bytes: (composed: T) => number;
	attempts?: number;
}): { digest: D | undefined; composed: T } {
	let digest = opts.first;
	for (let attempt = 0; digest !== undefined; attempt++) {
		const composed = opts.compose(digest);
		const over = opts.bytes(composed) - opts.limit;
		if (over <= 0) return { digest, composed };
		digest = attempt + 1 >= (opts.attempts ?? 4) ? undefined : opts.shrink(digest, over);
	}
	return { digest: undefined, composed: opts.compose(undefined) };
}
