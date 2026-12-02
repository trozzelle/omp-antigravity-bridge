// Staged agy-home paths in OMP's hashline `edit` input. The generic rewrite
// (src/acp/staged-paths.ts) reads path-like keys only; OMP's `edit` names its
// files in `[PATH#TAG]` header lines inside `input`, whose other lines are
// file content.
import { canonicalStagedHomePaths } from "../acp/staged-paths.js";
import { isOmpHost } from "./host.js";

const EDIT_HEADER_LINE = /^\[[^\]\r\n]+\][ \t]*$/gm;

type RewriteOptions = Parameters<typeof canonicalStagedHomePaths>[1];

/** canonicalStagedHomePaths for one bridged call to `name`, plus the file
 *  header lines of an OMP `edit` input; the edit body stays as written.
 *  Under pi, and for every other tool, the plain rewrite. Returns `args`
 *  itself when nothing was rewritten. */
export function canonicalToolArgPaths(name: string, args: Record<string, unknown>, opts?: RewriteOptions): Record<string, unknown> {
	const out = canonicalStagedHomePaths(args, opts);
	if (!isOmpHost() || name !== "edit" || typeof out.input !== "string") return out;
	const input = out.input.replace(EDIT_HEADER_LINE, (line) => canonicalStagedHomePaths(line, opts));
	return input === out.input ? out : { ...out, input };
}
