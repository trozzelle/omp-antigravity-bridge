// OMP-specific bridge catalog selection. See OMP's getAllToolInfos():
// source is "builtin" | "mcp" | "sdk" | "extension"; sourceInfo.path is the
// registering file or a synthetic `<source:name>` placeholder.
import { isOmpHost } from "./host.js";

export interface OmpCatalogTool {
	name: string;
	sourceInfo?: { source?: string; path?: string };
	mcpServerName?: string;
}

/** OMP harness tools that drive the OMP session itself: applying or
 *  discarding a staged action, proposing a plan, filing tool issues, and
 *  the autoresearch loop. agy must never call them through the bridge.
 *  OMP 19.1: tools/resolve.ts specialToolCommands, autoresearch EXPERIMENT_TOOL_NAMES. */
export const OMP_HARNESS_TOOL_NAMES: ReadonlySet<string> = new Set([
	"resolve",
	"reject",
	"propose",
	"report_issue",
	"init_experiment",
	"run_experiment",
	"log_experiment",
	"update_notes",
]);

/** A harness tool carries one of the names above and comes from OMP itself:
 *  any `builtin` source (OMP 19.4 reports resolve, reject, propose and
 *  report_issue that way, with a `<builtin:NAME>` path), or OMP's synthetic
 *  `<extension:NAME>` path (OMP 19.1). A same-named tool from a real
 *  extension file is a user tool and stays bridgeable. */
export function isOmpHarnessTool(tool: OmpCatalogTool): boolean {
	if (!isOmpHost() || !OMP_HARNESS_TOOL_NAMES.has(tool.name)) return false;
	const source = tool.sourceInfo?.source;
	return source === "builtin" || (source === "extension" && tool.sourceInfo?.path === `<extension:${tool.name}>`);
}

/** OMP core file builtins not in pi's default set: OMP uses `glob` for
 *  filename search (`read` lists directories, `find` is semantic search), so
 *  ACP's direct-builtin catalog admits it alongside pi's defaults under OMP. */
const OMP_EXTRA_DEFAULT_TOOLS: ReadonlySet<string> = new Set(["glob"]);

export function isOmpDefaultBuiltin(name: string): boolean {
	return isOmpHost() && OMP_EXTRA_DEFAULT_TOOLS.has(name);
}

/** Strictly read-only OMP core file builtins eligible for MCP readOnlyHint.
 *  OMP 19.4 reports builtins with source "builtin" and path "<builtin:NAME>". */
const OMP_READ_ONLY_BUILTINS: ReadonlySet<string> = new Set(["read", "grep", "find", "glob"]);

export function isOmpReadOnlyBuiltin(tool: OmpCatalogTool): boolean {
	return (
		isOmpHost() &&
		tool.sourceInfo?.source === "builtin" &&
		tool.sourceInfo.path === `<builtin:${tool.name}>` &&
		OMP_READ_ONLY_BUILTINS.has(tool.name)
	);
}

/** OMP builtins that rewrite OMP's own transcript or context window. agy
 *  keeps the conversation in its own store, so a bridged call would move
 *  pi's transcript out from under it. Builtins that only add to OMP's
 *  session (`context_notes`, `memory_edit`, `goal`) stay bridged, and so does
 *  `yield`, which a subagent running on an agy model needs to report back. */
const OMP_TRANSCRIPT_CONTROL_TOOLS: ReadonlySet<string> = new Set(["checkpoint", "rewind", "new_context"]);

/** pi's default builtin names (bridge-catalog's PI_DEFAULT_TOOLS) plus OMP's
 *  `glob`: the catalog keeps these engine-gated, direct on ACP only. */
const ENGINE_GATED_BUILTINS: ReadonlySet<string> = new Set(["read", "bash", "edit", "write", "grep", "find", "ls", ...OMP_EXTRA_DEFAULT_TOOLS]);

/** OMP builtins that only run pi-side (ask, task, todo, lsp, eval,
 *  web_search, ...). agy has no native twin for most of them; `web_search`
 *  overlaps agy's native search but runs OMP's configured providers. The
 *  catalog treats them like extension tools and proxies them through the
 *  info/call pair on both engines. False for the engine-gated defaults and
 *  the transcript-control tools. */
export function isOmpPiSideBuiltin(tool: OmpCatalogTool): boolean {
	return (
		isOmpHost() &&
		tool.sourceInfo?.source === "builtin" &&
		!ENGINE_GATED_BUILTINS.has(tool.name) &&
		!OMP_TRANSCRIPT_CONTROL_TOOLS.has(tool.name)
	);
}

/** OMP builtins reviewed as fine to bridge pi-side. Not a gate: the catalog
 *  bridges every unlisted builtin too (isOmpPiSideBuiltin). smoke:omp fails
 *  on a builtin no list in this module names, so each new OMP builtin gets a
 *  decision before it reaches agy unreviewed. Every one still runs through
 *  OMP's own approval classes; `manage_skill` writes skill files agy could
 *  already write with `write`, and the memory tools (`retain`, `recall`,
 *  `reflect`, `learn`) only add to OMP's memory store. */
export const OMP_REVIEWED_PI_SIDE_BUILTINS: ReadonlySet<string> = new Set([
	"ask",
	"task",
	"todo",
	"wait",
	"lsp",
	"eval",
	"web_search",
	"ast_edit",
	"ast_grep",
	"debug",
	"github",
	"gitlab",
	"security_scan",
	"manage_skill",
	"think",
	"yield",
	"context_notes",
	"memory_edit",
	"retain",
	"recall",
	"reflect",
	"learn",
	"goal",
]);

/** Builtin names this module has not classified: not engine-gated, not
 *  transcript control, not harness and not reviewed pi-side. */
export function unclassifiedOmpBuiltins(names: readonly string[]): string[] {
	return names.filter(
		(name) =>
			!ENGINE_GATED_BUILTINS.has(name) &&
			!OMP_TRANSCRIPT_CONTROL_TOOLS.has(name) &&
			!OMP_HARNESS_TOOL_NAMES.has(name) &&
			!OMP_REVIEWED_PI_SIDE_BUILTINS.has(name),
	);
}

/** OMP's `task` tool runs subagents, which take as long as pi's agent_*
 *  tools: bridged calls get the delegation window before the poll path. */
export function isOmpDelegationTool(name: string): boolean {
	return isOmpHost() && name === "task";
}

/** `bridgeTools: mcp` under OMP: OMP-native MCP tools (`source: "mcp"`, or an
 *  MCP server name on the tool) and legacy pi-mcp-adapter tools, which OMP
 *  reports as `source: "extension"` with the adapter's file path. */
export function isOmpMcpTool(tool: OmpCatalogTool): boolean {
	if (!isOmpHost()) return false;
	return (
		tool.sourceInfo?.source === "mcp" ||
		typeof tool.mcpServerName === "string" ||
		/pi-mcp-adapter/.test(tool.sourceInfo?.path ?? "")
	);
}
