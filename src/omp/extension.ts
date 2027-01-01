// OMP wiring for the extension factory (extensions/index.ts). Each helper is
// one call site in that upstream file and a no-op (or pi's behaviour) under
// pi, so an upstream change near it merges without touching OMP logic.

import type { ExtensionAPI, ExtensionContext, ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import type { Engine } from "../config.ts";
import type { AgyEffort } from "../models.ts";
import { loadOmpSettingsLookup } from "./approval-settings.ts";
import { initHost, isOmpHost } from "./host.ts";
import { ModelChangeTracker } from "./model-change.ts";
import { createOneshotProvider } from "./oneshot-driver.ts";
import { createSideReads, type SideReadDeps } from "./side-reads.ts";
import { resolveOmpStructuredTool } from "./structured-tool.ts";
import type { BridgeStreamSimple } from "../runtime.ts";
import { loadTextWrap } from "./rows.ts";
import { isWorkerRealm, type SessionKind } from "./runtime.ts";

/** Detect the host, load the host's text wrap for textRows renders (both
 *  hosts), then (OMP) load OMP's settings registry: approval mode, policies
 *  and restricted folders, read synchronously later by the gate and the ACP
 *  permission policy. First thing the factory runs. */
export async function setupOmpHost(pi: ExtensionAPI): Promise<void> {
	initHost(pi);
	await loadTextWrap();
	if (isOmpHost()) await loadOmpSettingsLookup();
}

/** OMP raises no model_select to extensions: compare the model each prompt
 *  runs on with the one the session started on (see ModelChangeTracker) and
 *  report a switch as a "set". Nothing under pi, which has model_select. */
export function watchOmpModelChanges(
	pi: ExtensionAPI,
	onSwitch: (api: string | undefined, ctx: ExtensionContext) => void,
): void {
	if (!isOmpHost()) return;
	const modelChanges = new ModelChangeTracker();
	pi.on("session_start", (_event, ctx) => modelChanges.baseline(ctx.model));
	// /resume, /new and /fork raise session_switch (not session_start) and
	// restore the target session's model: a restore, never a switch.
	modelChanges.baselineOnSessionSwitch(pi);
	pi.on("before_agent_start", (_event, ctx) => {
		const switched = modelChanges.observe(ctx.model);
		if (switched) onSwitch(switched.api, ctx);
	});
}

/** The realm routes only ephemeral requests here. A read-enabled /btw
 *  question owns its own driver through the last tool round. Plain
 *  stream-json one-shots still get their own short-lived process. */
export function createOmpOneshots(
	isolatedHome: boolean,
	fallback: BridgeStreamSimple,
	deps: SideReadDeps,
): { streamSimple: BridgeStreamSimple; close(): Promise<void> } | undefined {
	if (!isOmpHost()) return undefined;
	const stream = deps.engine === "stream-json" && isolatedHome ? createOneshotProvider(deps) : undefined;
	const side = deps.engine === "acp" || isolatedHome ? createSideReads(deps) : undefined;
	return {
		streamSimple: (model, context, options, route) =>
			side?.tryStream(model, context, options) ??
			((route?.foreign === true && deps.hasPendingPark?.()) || resolveOmpStructuredTool(context, options, route) !== undefined
				? fallback
				: (stream?.streamSimple ?? fallback))(model, context, options, route),
		async close() {
			await Promise.all([side?.close(), stream?.close()]);
		},
	};
}

/** The realm routing kind for this session. pi keeps upstream's routing: no
 *  kind, so ambiguous calls are refused. */
export function ompSessionKind(kind: SessionKind): SessionKind | undefined {
	return isOmpHost() ? kind : undefined;
}

/** OMP runs a worker-thread session's provider calls on the main thread, so
 *  an MCP listener started in a worker realm would never be called. */
export function isOmpWorkerRealm(): boolean {
	return isOmpHost() && isWorkerRealm();
}

/** /agy patch-cleanup under OMP: the legacy patch only ever targeted pi's own
 *  install. Says so and returns true (command handled); false under pi. */
export function ompRefusesPatchCleanup(ui: Pick<ExtensionUIContext, "notify"> | undefined): boolean {
	if (!isOmpHost()) return false;
	ui?.notify("patch-cleanup only applies to pi installs; nothing to clean under OMP.", "info");
	return true;
}

/** Whether to register the display-only `antigravity` replay wrapper tool.
 *  OMP ignores pi 1.x's `prepareLoadout` / `exposure` hiding fields, and ACP
 *  turns never invoke the replay wrapper (Gate C), so omitting it on OMP ACP
 *  keeps it out of every model's tool list and discovery catalog. */
export function shouldRegisterReplayWrapper(engine: Engine): boolean {
	return !(isOmpHost() && engine === "acp");
}

export interface OmpModelThinking {
	mode: "effort";
	efforts: readonly AgyEffort[];
	requiresEffort: true;
}

/** OMP ignores pi's `thinkingLevelMap` on registered provider models and falls
 *  back to `["minimal", "low", "medium", "high"]` unless `thinking` is set,
 *  which drops `xhigh` and advertises unsupported tiers. Return OMP's canonical
 *  thinking metadata on OMP hosts only; empty spread under pi. */
export function ompModelThinking(
	efforts: readonly AgyEffort[] | undefined,
): { thinking: OmpModelThinking } | Record<string, never> {
	if (!isOmpHost() || !efforts || efforts.length === 0) return {};
	return { thinking: { mode: "effort", efforts: [...efforts], requiresEffort: true } };
}
