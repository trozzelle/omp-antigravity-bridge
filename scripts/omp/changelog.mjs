#!/usr/bin/env node
// CHANGELOG-OMP.md tooling: release notes and release sections from tag history.
//
// Patch commits add their entries under `## Unreleased`. When release.yml
// releases a merged pull request it runs `cut --pending <tag>`, commits the
// result to main and tags that commit, so every tagged tree carries its own
// section:
//
//   notes --ref <commit> [--since <tag>]
//     Prints the Unreleased entries the commit adds over the previous release
//     (the newest `v*-omp.*` tag reachable from the commit's first parent).
//     An entry counts as new when its exact line is absent from the previous
//     release's file. Only Unreleased is read, so released sections, however
//     they were backfilled or rearranged, never reach the notes. release.yml
//     uses this for the GitHub release notes.
//
//   cut [--pending <tag> [--date YYYY-MM-DD]] [--file CHANGELOG-OMP.md]
//     Gives every release tag without a section one (`## <tag> - <date>`),
//     moving into it the Unreleased entries whose exact line that tag's file
//     already carried. A `### Dropped (now shipped upstream)` list under
//     Unreleased is carried the same way. An entry reworded after its release
//     no longer matches and stays under Unreleased. `--pending` adds the
//     release about to be tagged (the working tree's file and package.json,
//     dated today in UTC unless --date is given) after the existing tags, so
//     it takes every Unreleased entry the earlier tags did not ship. Run by
//     hand, `cut` also catches up any release whose changelog commit was
//     skipped (see release.yml).
import { execFileSync } from "node:child_process";
import { readFileSync, realpathSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

export const CHANGELOG = "CHANGELOG-OMP.md";
export const DROPPED_HEADING = "### Dropped (now shipped upstream)";
const EMPTY_UNRELEASED = "_No unreleased changes._";
const EMPTY_RELEASE = "_No fork changes; upstream sync or release tooling only._";
const TAG_RE = /^v\d+\.\d+\.\d+-omp\.\d+$/;

/** @param {string} text */
export function bullets(text) {
	return text.split("\n").filter((line) => line.startsWith("- "));
}

/** Unreleased entries (and Unreleased Dropped entries) of `current` absent
 *  from `previous`, in file order, each once.
 *  @param {string} current @param {string} previous */
export function newEntries(current, previous) {
	const before = new Set(bullets(previous));
	const fresh = (/** @type {string[]} */ lines) => [...new Set(lines)].filter((line) => !before.has(line));
	if (!current.trim()) return { entries: [], dropped: [] };
	const { entries, dropped } = splitUnreleased(current);
	return { entries: fresh(entries), dropped: fresh(dropped) };
}

/** @param {{ entries: string[], dropped: string[] }} notes */
export function formatNotes({ entries, dropped }) {
	const strip = (/** @type {string[]} */ lines) => lines.map((line) => line.replace(/^- omp: /, "- "));
	const out = entries.length ? strip(entries) : ["_No changelog entries._"];
	if (dropped.length) out.push("", "Dropped from the patch stack (now shipped upstream):", "", ...strip(dropped));
	return out.join("\n");
}

/** Split the file into its preamble, the Unreleased block and the rest.
 *  @param {string} text */
function splitUnreleased(text) {
	const lines = text.replace(/\n+$/, "").split("\n");
	const start = lines.indexOf("## Unreleased");
	if (start < 0) throw new Error(`${CHANGELOG} has no "## Unreleased" heading`);
	let end = lines.findIndex((line, i) => i > start && line.startsWith("## "));
	if (end < 0) end = lines.length;
	const entries = [];
	const dropped = [];
	let inDropped = false;
	for (const line of lines.slice(start + 1, end)) {
		if (line.startsWith("### ")) inDropped = line === DROPPED_HEADING;
		else if (line.startsWith("- ")) (inDropped ? dropped : entries).push(line);
	}
	return { head: lines.slice(0, start), entries, dropped, rest: lines.slice(end) };
}

/** @param {string[]} entries @param {string[]} dropped @param {string} empty */
function body(entries, dropped, empty) {
	const out = entries.length ? [...entries, ""] : [empty, ""];
	if (dropped.length) out.push(DROPPED_HEADING, "", ...dropped, "");
	return out;
}

/**
 * @typedef {{ tag: string, date: string, base: string, text: string }} Release
 * @param {string} text the current changelog
 * @param {Release[]} releases every release tag, oldest first
 */
export function cutReleases(text, releases) {
	const { head, entries, dropped, rest } = splitUnreleased(text);
	const done = new Set(text.split("\n").filter((line) => line.startsWith("## v")).map((line) => line.slice(3).split(" ")[0]));
	let remaining = entries;
	let remainingDropped = dropped;
	const sections = [];
	for (const release of releases) {
		if (done.has(release.tag)) continue;
		done.add(release.tag);
		const shipped = new Set(bullets(release.text));
		const take = remaining.filter((line) => shipped.has(line));
		const takeDropped = remainingDropped.filter((line) => shipped.has(line));
		remaining = remaining.filter((line) => !shipped.has(line));
		remainingDropped = remainingDropped.filter((line) => !shipped.has(line));
		sections.unshift([
			`## ${release.tag} - ${release.date}`,
			"",
			`Upstream base: ${release.base}.`,
			"",
			...body(take, takeDropped, EMPTY_RELEASE),
		]);
	}
	const out = [...head, "## Unreleased", "", ...body(remaining, remainingDropped, EMPTY_UNRELEASED), ...sections.flat(), ...rest];
	return `${out.join("\n").replace(/\n{3,}/g, "\n\n").replace(/\n+$/, "")}\n`;
}

/** @param {string} cwd */
function gitIn(cwd) {
	return (/** @type {string[]} */ ...args) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

/** @param {(...args: string[]) => string} git @param {string} ref */
function fileAt(git, ref) {
	try {
		return git("show", `${ref}:${CHANGELOG}`);
	} catch {
		return "";
	}
}

/** The newest release tag reachable from `ref`'s first parent, or "".
 *  @param {(...args: string[]) => string} git @param {string} ref */
export function previousRelease(git, ref) {
	try {
		return git("describe", "--tags", "--abbrev=0", "--match", "v*-omp.*", "--exclude", "*-bundle", `${ref}^`);
	} catch {
		return "";
	}
}

/** @param {string} cwd @param {string} ref @param {string} [since] */
export function notesFor(cwd, ref, since) {
	const git = gitIn(cwd);
	const prev = since ?? previousRelease(git, ref);
	return formatNotes(newEntries(fileAt(git, ref), prev ? fileAt(git, prev) : ""));
}

/** @param {string} cwd @returns {Release[]} */
export function releasesIn(cwd) {
	const git = gitIn(cwd);
	return git("tag", "-l", "v*-omp.*", "--sort=creatordate")
		.split("\n")
		.filter((tag) => TAG_RE.test(tag))
		.map((tag) => ({
			tag,
			date: git("log", "-1", "--format=%ad", "--date=short", tag),
			base: JSON.parse(git("show", `${tag}:package.json`)).version.replace(/-omp$/, ""),
			text: fileAt(git, tag),
		}));
}

/** The release about to be tagged from the working tree's changelog.
 *  @param {string} tag @param {string} text @param {string} version package.json version
 *  @param {string} [date] @returns {Release} */
export function pendingRelease(tag, text, version, date = new Date().toISOString().slice(0, 10)) {
	if (!TAG_RE.test(tag)) throw new Error(`not a release tag: ${tag}`);
	if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error(`not a YYYY-MM-DD date: ${date}`);
	const base = version.replace(/-omp$/, "");
	if (!tag.startsWith(`v${base}-omp.`)) throw new Error(`${tag} does not match package.json version ${version}`);
	return { tag, date, base, text };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === realpathSync(process.argv[1])) {
	const { positionals, values } = parseArgs({
		allowPositionals: true,
		options: {
			ref: { type: "string" },
			since: { type: "string" },
			pending: { type: "string" },
			date: { type: "string" },
			file: { type: "string", default: CHANGELOG },
		},
	});
	const [command] = positionals;
	if (command === "notes" && values.ref) {
		console.log(notesFor(process.cwd(), values.ref, values.since));
	} else if (command === "cut") {
		const text = readFileSync(values.file, "utf8");
		const releases = releasesIn(process.cwd());
		if (values.pending) {
			const { version } = JSON.parse(readFileSync("package.json", "utf8"));
			releases.push(pendingRelease(values.pending, text, version, values.date));
		}
		writeFileSync(values.file, cutReleases(text, releases));
	} else {
		console.error("usage: changelog.mjs notes --ref <commit> [--since <tag>] | cut [--pending <tag> [--date YYYY-MM-DD]] [--file CHANGELOG-OMP.md]");
		process.exit(2);
	}
}
