// Staged agy-home paths in bridged tool arguments, resolved to the shared
// Gemini home they link into.
// Run: npm test

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { agyHomeStagingDir } from "./home.js";

const SEP = String.raw`[\\/]`;
const PATH_CHAR = String.raw`[^\\/\s"'\`<>]`;
const SEGMENT = `${PATH_CHAR}+`;
let stagedPathPattern: { key: string; re: RegExp } | undefined;

function stagedHomePattern(stagingDir: string): RegExp {
	if (stagedPathPattern?.key === stagingDir) return stagedPathPattern.re;
	const root = stagingDir.split(/[\\/]+/).map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join(SEP);
	// Left boundary: the staging root must start a path, not continue a longer
	// one (`/Volumes/Backup<root>`). Allowed before it: start of string,
	// whitespace, quotes and punctuation like `=`, `:`, `(`, `,`, `[`; or an
	// explicit `file://` (`file:///abs` puts `/` right before the root).
	// Candidates are paths INSIDE the linked subtrees, antigravity-cli/ and
	// config/<name>/, so a separator and a path character must follow the
	// link: the bare link path, with or without a trailing separator, names
	// the staged symlink itself, and `rm -rf <staged>/antigravity-cli/` must
	// never reach the shared directory. canonicalStagedHomePaths still checks
	// <name> really is a linked dir.
	const re = new RegExp(
		`(?:(?<![\\w.~$\\-\\\\/])|(?<=file:\\/\\/\\/?))${root}${SEP}((?:acp|agy)-home-${SEGMENT})${SEP}(antigravity-cli|config${SEP}${SEGMENT})(?=${SEP}${PATH_CHAR})`,
		"g",
	);
	stagedPathPattern = { key: stagingDir, re };
	return re;
}

/** Argument keys whose values name files: `path`, `paths`, `file_path`,
 *  `filePath`, `cwd`, `uri`, `workdir`, ... */
const PATH_KEY = /(?:path|paths|file|files|dir|directory|cwd|uri|uris)$/i;
/** Shell command keys: paths ride inside the command text. */
const COMMAND_KEY = /^(?:command|cmd)$/i;

type Rewrite = (text: string) => string;

/** Walks arguments and rewrites only the strings that name files: a string
 *  (or an array of strings) under a path-like or command key. Objects are
 *  walked by key wherever they sit, so `{files: [{path, content}]}` rewrites
 *  `path` and never `content`. Payloads (file content, code, prompts,
 *  message bodies) are never touched. Copy-on-write. */
function mapPathArgs(value: unknown, fn: Rewrite, namesFiles = false): unknown {
	if (typeof value === "string") return namesFiles ? fn(value) : value;
	if (Array.isArray(value)) {
		let out: unknown[] | undefined;
		value.forEach((item, i) => {
			const next = mapPathArgs(item, fn, namesFiles);
			if (next !== item) (out ??= value.slice())[i] = next;
		});
		return out ?? value;
	}
	if (!value || typeof value !== "object") return value;
	let out: Record<string, unknown> | undefined;
	for (const [key, item] of Object.entries(value)) {
		const next = mapPathArgs(item, fn, PATH_KEY.test(key) || COMMAND_KEY.test(key));
		if (next !== item) (out ??= { ...(value as Record<string, unknown>) })[key] = next;
	}
	return out ?? value;
}

/** Whether stageAgyHome links `config/<name>` into the staged home: a
 *  directory (symlinks followed) other than the private mcp_config.json.
 *  Missing or unreadable entries are not linked. */
function isLinkedConfigDir(geminiHome: string, name: string): boolean {
	if (name === "mcp_config.json" || name === "." || name === "..") return false;
	try {
		return fs.statSync(path.join(geminiHome, "config", name)).isDirectory();
	} catch {
		return false;
	}
}

const PATH_TAIL = /^[^\s"'`<>]*/;
/** A parent segment anywhere in the text after the link: `..` (or its
 *  percent-encoded form) after a separator, not continuing a longer name.
 *  Checked over the whole remainder, not one shell word, because a path value
 *  may contain spaces (`skills/My Skill/../../mcp_config.json`). An unrelated
 *  `..` later in a command skips a valid rewrite, the safe direction. */
const PARENT_SEGMENT = /(?:^|[\\/]|%2f|%5c)(?:\.|%2e){2}(?![\w.~-])/i;

/** agy names its own files through the staged home it runs in
 *  (`<staging>/acp-home-<pid>-XXXX/antigravity-cli/brain/...`). Those
 *  subtrees are links into the shared Gemini home, and a staged home is
 *  swept once its pi process exits, so a path agy recalls after a restart
 *  no longer resolves pi-side. Rewrites the staged-home prefix of a path
 *  inside a linked subtree of a REMOVED home to the shared target:
 *  antigravity-cli and `config/<name>` where <name> is a directory
 *  stageAgyHome links. A live home still resolves through its links and
 *  stays as written. So do the bare link paths (trailing separator or not),
 *  paths with a `..` segment after the link, copied/private files
 *  (mcp_config.json, settings.json, GEMINI.md) and staging roots preceded
 *  by more path.
 *
 *  An object is treated as tool arguments: only strings under path-like keys
 *  (`path`, `file_path`, `cwd`, `uri`, ...) and shell `command`s are
 *  rewritten. A bare string is treated as one such value. `onRewrite`
 *  receives each rewritten path, before and after. Returns the input itself
 *  when nothing was rewritten. */
export function canonicalStagedHomePaths<T>(
	value: T,
	opts: { geminiHome?: string; stagingDir?: string; onRewrite?: (from: string, to: string) => void } = {},
): T {
	const geminiHome = opts.geminiHome ?? path.join(os.homedir(), ".gemini");
	const stagingDir = opts.stagingDir ?? agyHomeStagingDir();
	const re = stagedHomePattern(stagingDir);
	const rewrite: Rewrite = (text) => text.includes("-home-")
		? text.replace(re, (match, home: string, sub: string, offset: number) => {
			const rest = text.slice(offset + match.length);
			if (PARENT_SEGMENT.test(rest) || fs.existsSync(path.join(stagingDir, home))) return match;
			const tail = PATH_TAIL.exec(rest)![0];
			let target: string;
			if (sub === "antigravity-cli") target = path.join(geminiHome, "antigravity-cli");
			else {
				const name = sub.slice("config".length + 1);
				if (!isLinkedConfigDir(geminiHome, name)) return match;
				target = path.join(geminiHome, "config", name);
			}
			opts.onRewrite?.(match + tail, target + tail);
			return target;
		})
		: text;
	return (typeof value === "string" ? rewrite(value) : mapPathArgs(value, rewrite)) as T;
}
