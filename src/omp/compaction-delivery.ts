// Delivery policy for a fresh agy conversation behind an OMP compaction.
//
// After a compaction the bridge opens a new agy conversation that knows only
// what the context summary tells it, so the summary and the turns since must
// not be cut to the per-turn digest cap. Both the main dispatch and the
// session-load fallback (a bound turn whose conversation could not be loaded
// starts empty) use the same policy; pi keeps its per-turn cap.
// Run: npm test

import { ACP_DIGEST_UNCAPPED } from "../acp/message-budget.js";
import { isOmpHost } from "./host.js";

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
 *  model is told to read could never be opened; and the staged-file notes name
 *  the bridged `read` tool, which only a catalog that lists it can call
 *  (`readBridged`: the live bridge catalog; stream-json's default catalog and
 *  ACP's `mcp` and `codemode` modes leave it out). Unchanged under pi. */
export function ompCanReadStagedFiles(bridgeToolsOn: boolean, toolChoice: unknown, readBridged = true): boolean {
	if (!bridgeToolsOn) return false;
	return !isOmpHost() || (toolChoice !== "none" && readBridged);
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
