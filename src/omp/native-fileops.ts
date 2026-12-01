// OMP side of #32 (native ACP file activity surviving compaction):
//
// Upstream's collectNativeFileOps() folds `type: "custom"` entries written by
// pi's appendEntry("agy-native-event", data). Under OMP:
//   - acp.nativeSteps "inline" (default) emits thinking traces with no card
//     entry, so recordOmpNativeFileOp() appends a minimal non-display custom
//     entry carrying only { name, status, path } (OMP never draws appendEntry
//     rows and never puts them in model context);
//   - acp.nativeSteps "cards" emits via pi.sendMessage(), which OMP persists
//     as `type: "custom_message"` with the payload in `details` rather than
//     `data`, so collectOmpNativeFileOps() validates and delegates those to
//     upstream collectNativeFileOps() too.
//
// Under pi both helpers degrade to upstream's exact behavior.

import type { FileOperations, SessionEntry } from "@earendil-works/pi-coding-agent";
import { collectNativeFileOps } from "../native-fileops.js";
import type { NativeDisplayEvent } from "../provider.js";
import {
	NATIVE_EVENT_CARD,
	emitDisplayCard,
	nativeEventSummary,
	nativeStepTrace,
	type CardHost,
} from "./cards.js";
import type { NativeSteps } from "./config.js";
import { isOmpHost } from "./host.js";

function isInternalBrainPath(filePath: string): boolean {
	const normalized = filePath.replace(/\\/g, "/");
	return normalized.includes("/.system_generated/") || normalized.includes("/brain/");
}

/** Strict runtime check for a persisted/live native display event that can
 *  safely contribute a path to compaction fileOps. */
function asTrackableEvent(value: unknown): (NativeDisplayEvent & { path: string }) | undefined {
	if (typeof value !== "object" || value === null) return undefined;
	const candidate = value as Record<string, unknown>;
	if (typeof candidate.name !== "string" || candidate.status !== "completed") return undefined;
	if (typeof candidate.path !== "string" || candidate.path.length === 0) return undefined;
	if (candidate.mcpServer) return undefined;
	if (isInternalBrainPath(candidate.path)) return undefined;
	return candidate as unknown as NativeDisplayEvent & { path: string };
}

function asCustomEntry(event: NativeDisplayEvent): SessionEntry {
	return { type: "custom", customType: NATIVE_EVENT_CARD, data: event } as unknown as SessionEntry;
}

/** OMP inline mode: persist just enough metadata in a non-display custom entry
 *  for compaction's fileOps (#32) to list files agy read or edited. Best-effort
 *  so a disposed session never drops the inline thinking trace. */
export function recordOmpNativeFileOp(
	pi: { appendEntry?(customType: string, data?: unknown): void },
	event: NativeDisplayEvent,
): void {
	if (!isOmpHost() || typeof pi.appendEntry !== "function") return;
	const valid = asTrackableEvent(event);
	if (!valid) return;
	// Confirm eligibility via upstream's single source of truth before writing.
	const probe = collectNativeFileOps([asCustomEntry(valid)]);
	if (probe.read.size === 0 && probe.edited.size === 0) return;
	try {
		pi.appendEntry(NATIVE_EVENT_CARD, { name: valid.name, status: valid.status, path: valid.path });
	} catch {
		// Persistence is best-effort; never abort inline thinking emission.
	}
}

/** Emit one completed/failed ACP native tool step on the current host: inline
 *  thinking trace (with a lightweight compaction fileOp record under OMP) or a
 *  display card. */
export function emitNativeEventStep(pi: CardHost, mode: NativeSteps, bounded: NativeDisplayEvent): string | void {
	if (mode === "inline") {
		recordOmpNativeFileOp(pi, bounded);
		return nativeStepTrace(bounded);
	}
	emitDisplayCard(pi, NATIVE_EVENT_CARD, bounded, nativeEventSummary(bounded));
}

/** Fold upstream custom entries plus (under OMP) custom_message card entries
 *  into compaction fileOps, validating untrusted persisted payloads. */
export function collectOmpNativeFileOps(entries: readonly SessionEntry[], into?: FileOperations): FileOperations {
	// Filter/validate custom entries too so a malformed persisted path cannot
	// throw inside upstream collectNativeFileOps and abort the rest of the fold.
	const safeEntries: SessionEntry[] = [];
	for (const entry of entries) {
		if (entry.type === "custom" && entry.customType === NATIVE_EVENT_CARD) {
			const valid = asTrackableEvent(entry.data);
			if (valid) safeEntries.push(asCustomEntry(valid));
		} else if (isOmpHost() && entry.type === "custom_message" && entry.customType === NATIVE_EVENT_CARD) {
			const valid = asTrackableEvent(entry.details);
			if (valid) safeEntries.push(asCustomEntry(valid));
		}
	}
	return collectNativeFileOps(safeEntries, into);
}
