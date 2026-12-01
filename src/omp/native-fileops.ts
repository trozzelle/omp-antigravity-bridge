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
//     `data`, so collectOmpNativeFileOps() folds those too.
//
// Under pi both helpers degrade to upstream's exact behavior.

import type { FileOperations, SessionEntry } from "@earendil-works/pi-coding-agent";
import { ACP_MUTATING_TOOLS, collectNativeFileOps } from "../native-fileops.js";
import type { NativeDisplayEvent } from "../provider.js";
import { NATIVE_EVENT_CARD } from "./cards.js";
import { isOmpHost } from "./host.js";

function isTrackableNativeFileEvent(event: NativeDisplayEvent | undefined): event is NativeDisplayEvent & { path: string } {
	if (!event?.path || event.status !== "completed") return false;
	if (event.mcpServer) return false;
	if (event.path.includes("/.system_generated/") || event.path.includes("/brain/")) return false;
	return true;
}

/** OMP inline mode: persist just enough metadata in a non-display custom entry
 *  for compaction's fileOps (#32) to list files agy read or edited. */
export function recordOmpNativeFileOp(
	pi: { appendEntry(customType: string, data?: unknown): void },
	event: NativeDisplayEvent,
): void {
	if (!isOmpHost() || !isTrackableNativeFileEvent(event)) return;
	pi.appendEntry(NATIVE_EVENT_CARD, { name: event.name, status: event.status, path: event.path });
}

function isOmpNativeEventMessage(entry: SessionEntry): entry is SessionEntry & { details?: NativeDisplayEvent } {
	const raw = entry as { type?: unknown; customType?: unknown };
	return raw.type === "custom_message" && raw.customType === NATIVE_EVENT_CARD;
}

/** Fold upstream custom entries plus (under OMP) custom_message card entries
 *  into compaction fileOps. */
export function collectOmpNativeFileOps(entries: readonly SessionEntry[], into?: FileOperations): FileOperations {
	const fileOps = collectNativeFileOps(entries, into);
	if (!isOmpHost()) return fileOps;
	for (const entry of entries) {
		if (!isOmpNativeEventMessage(entry)) continue;
		const event = entry.details;
		if (!isTrackableNativeFileEvent(event)) continue;
		if (ACP_MUTATING_TOOLS.has(event.name)) fileOps.edited.add(event.path);
		else fileOps.read.add(event.path);
	}
	return fileOps;
}
