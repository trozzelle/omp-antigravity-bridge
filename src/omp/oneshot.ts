// OMP one-shot calls and compaction summaries.
//
// OMP's compaction, branch-summary and title calls go through the session
// model with the live session id and no `cacheRetention: "none"`, and `/btw`
// side turns use session ids containing ":side:". Both must run in a
// throwaway agy conversation, never touching the session's binding.
// OMP also renders compaction summaries with its own templates
// (packages/agent/src/compaction/prompts/{compaction,handoff}-summary-context.md),
// which the digest must recognise to isolate and dedupe the summary.

import type { TranscriptContext } from "@earendil-works/pi-ai";
import { ACP_DIGEST_UNCAPPED } from "../acp/message-budget.ts";
import { contextTools, isOmpCompactionSummary, isOmpSnapcompactSummary } from "./context.ts";
import { isOmpHost } from "./host.ts";

/** True for an OMP agent-loop provider call (main session, in-process
 *  subagent, or worker-thread subagent forwarded through model-registry-mirror):
 *  OMP's agent loop always passes `getToolContext`, which crosses the worker
 *  link as a remote function. Direct nested completions (`completeSimple` /
 *  `streamSimple` from a tool) never pass it. */
export function isOmpAgentLoopCall(options: unknown): boolean {
	if (!isOmpHost() || typeof options !== "object" || options === null) return false;
	return typeof (options as { getToolContext?: unknown }).getToolContext === "function";
}

/** An OMP call outside the agent loop: no tools and no `getToolContext`
 *  option (the agent loop always passes one). */
export function isOmpOneshotCall(context: TranscriptContext, options: unknown): boolean {
	return isOmpHost() && contextTools(context).length === 0 && !isOmpAgentLoopCall(options);
}

/** OMP `/btw` side turn: session id `<id>:side:<hex>`. */
export function isSideTurnSession(sessionId: string | undefined): boolean {
	return isOmpHost() && typeof sessionId === "string" && sessionId.includes(":side:");
}

/** Explicit ephemeral flags: compaction / branch summaries (`cacheRetention: "none"`),
 *  cache warming (`disableContinuation: true`), and OMP `/btw` side turns. Unlike
 *  the implicit `isOmpOneshotCall` heuristic, these never consume a live pending park. */
export function isExplicitEphemeralCall(
	options: { cacheRetention?: string; disableContinuation?: boolean; sessionId?: string } | undefined,
): boolean {
	return (
		options?.cacheRetention === "none" ||
		options?.disableContinuation === true ||
		isSideTurnSession(options?.sessionId)
	);
}

/** Body of an OMP handoff summary (between the `<handoff>` lines), or
 *  undefined for any other text. The intro sentence itself mentions
 *  `<handoff>`, so only tags on their own lines count. */
export function ompHandoffBody(text: string): string | undefined {
	if (!isOmpCompactionSummary(text) || isOmpSnapcompactSummary(text)) return undefined;
	const open = text.indexOf("\n<handoff>\n");
	const close = text.lastIndexOf("\n</handoff>");
	if (open < 0 || close <= open) return undefined;
	return text.slice(open + "\n<handoff>\n".length, close).trim();
}

/** Calls that run in a throwaway agy conversation and never bind the
 *  session's: pi's compaction and branch summaries (`cacheRetention: "none"`),
 *  cache warming (`disableContinuation`), OMP's one-shot calls and side turns. */
export function isEphemeralCall(
	context: TranscriptContext,
	options: { cacheRetention?: string; disableContinuation?: boolean; sessionId?: string } | undefined,
): boolean {
	return isExplicitEphemeralCall(options) || isOmpOneshotCall(context, options);
}

/** ACP digest cap for OMP's `/handoff`: uncapped (the room left in the
 *  message bounds it) instead of the per-turn cap, since the handoff document
 *  is written from the digest alone. OMP sends that request as an ephemeral
 *  call that keeps the session's tools and sets `toolChoice: "none"`;
 *  `runEphemeralTurn({ tools: false })` also sends `toolChoice: "none"`, but
 *  with no tools. Undefined for every other call, and always under pi. */
export function ompHandoffDigestCap(
	context: TranscriptContext,
	options: { toolChoice?: unknown; cacheRetention?: string; disableContinuation?: boolean; sessionId?: string } | undefined,
): number | undefined {
	if (!isOmpHost() || options?.toolChoice !== "none" || contextTools(context).length === 0) return undefined;
	return isEphemeralCall(context, options) ? ACP_DIGEST_UNCAPPED : undefined;
}

/** `config` for this call, with the system prompt forced on for OMP one-shot
 *  calls. Title, compaction and branch-summary calls carry their whole job in
 *  `systemPrompt` (the user message is only the material), so dropping it under
 *  `/agy system-prompt off`, which is meant for the agent loop's prompt, made
 *  agy treat the material as a task: a title call ran the session's work with
 *  native tools and returned no title. Unchanged under pi. */
export function withOneshotSystemPrompt<C extends { systemPrompt: boolean }>(
	config: C,
	context: TranscriptContext,
	options: unknown,
): Omit<C, "systemPrompt"> & { systemPrompt: boolean } {
	return !config.systemPrompt && isOmpOneshotCall(context, options) ? { ...config, systemPrompt: true } : config;
}
