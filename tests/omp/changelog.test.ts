import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { cutReleases, DROPPED_HEADING, formatNotes, newEntries, notesFor, pendingRelease, releasesIn } from "../../scripts/omp/changelog.mjs";

const HEADER = "# Changelog (OMP patch stack)\n\nIntro.\n\n";

function file(unreleased: string[], rest = ""): string {
	return `${HEADER}## Unreleased\n\n${unreleased.join("\n")}\n${rest ? `\n${rest}` : ""}`;
}

describe("newEntries / formatNotes", () => {
	it("lists only Unreleased entries absent from the previous release", () => {
		const previous = file(["- omp: a (x)"]);
		const current = file(["- omp: a (x)", "- omp: b (y)"], "## v1.0.0-omp.1 - 2026-11-01\n\n- omp: old (z)\n");
		expect(newEntries(current, previous)).toEqual({ entries: ["- omp: b (y)"], dropped: [] });
	});

	it("ignores entries backfilled into released sections", () => {
		const previous = file(["- omp: a (x)"]);
		const current = file([], "## v1.0.0-omp.1 - 2026-11-01\n\n- omp: a (x)\n- omp: backfilled (x)\n");
		expect(newEntries(current, previous).entries).toEqual([]);
	});

	it("reports Unreleased Dropped entries separately", () => {
		const previous = file(["- omp: keep (x)"]);
		const current = file(["- omp: new (x)", "", DROPPED_HEADING, "", "- omp: gone (y) [upstreamable]"]);
		const notes = newEntries(current, previous);
		expect(notes).toEqual({ entries: ["- omp: new (x)"], dropped: ["- omp: gone (y) [upstreamable]"] });
		expect(formatNotes(notes)).toBe("- new (x)\n\nDropped from the patch stack (now shipped upstream):\n\n- gone (y) [upstreamable]");
	});

	it("says so when nothing is new", () => {
		expect(formatNotes(newEntries(file(["- omp: a (x)"]), file(["- omp: a (x)"])))).toBe("_No changelog entries._");
		expect(formatNotes(newEntries("", ""))).toBe("_No changelog entries._");
	});
});

describe("cutReleases", () => {
	const release = (tag: string, entries: string[], date = "2026-11-02", base = "1.0.0") => ({ tag, date, base, text: file(entries) });

	it("moves shipped entries into a new section and keeps the rest unreleased", () => {
		const text = file(["- omp: shipped (x)", "- omp: pending (y)"], "## v1.0.0-omp.1 - 2026-11-01\n\nUpstream base: 1.0.0.\n\n- omp: old (z)\n");
		const out = cutReleases(text, [release("v1.0.0-omp.1", ["- omp: old (z)"]), release("v1.0.0-omp.2", ["- omp: old (z)", "- omp: shipped (x)"])]);
		expect(out).toBe(
			`${HEADER}## Unreleased\n\n- omp: pending (y)\n\n## v1.0.0-omp.2 - 2026-11-02\n\nUpstream base: 1.0.0.\n\n- omp: shipped (x)\n\n## v1.0.0-omp.1 - 2026-11-01\n\nUpstream base: 1.0.0.\n\n- omp: old (z)\n`,
		);
	});

	it("orders several new sections newest first and marks empty ones", () => {
		const out = cutReleases(file(["- omp: a (x)"]), [release("v1.0.0-omp.1", ["- omp: a (x)"], "2026-11-01"), release("v1.1.0-omp.1", [], "2026-11-03", "1.1.0")]);
		expect(out).toBe(
			`${HEADER}## Unreleased\n\n_No unreleased changes._\n\n## v1.1.0-omp.1 - 2026-11-03\n\nUpstream base: 1.1.0.\n\n_No fork changes; upstream sync or release tooling only._\n\n## v1.0.0-omp.1 - 2026-11-01\n\nUpstream base: 1.0.0.\n\n- omp: a (x)\n`,
		);
	});

	it("carries Unreleased Dropped entries into the release that shipped them", () => {
		const text = file(["_No unreleased changes._", "", DROPPED_HEADING, "", "- omp: gone (y)"]);
		const out = cutReleases(text, [release("v1.0.0-omp.1", ["- omp: gone (y)"])]);
		expect(out).toContain(`## v1.0.0-omp.1 - 2026-11-02\n\nUpstream base: 1.0.0.\n\n_No fork changes; upstream sync or release tooling only._\n\n${DROPPED_HEADING}\n\n- omp: gone (y)\n`);
		expect(out).toContain("## Unreleased\n\n_No unreleased changes._\n\n## v1.0.0-omp.1");
	});

	it("is a no-op once every release has a section", () => {
		const text = file(["- omp: pending (y)"], "## v1.0.0-omp.1 - 2026-11-01\n\nUpstream base: 1.0.0.\n\n- omp: a (x)\n");
		expect(cutReleases(text, [release("v1.0.0-omp.1", ["- omp: a (x)", "- omp: pending (y)"])])).toBe(text);
	});

	it("gives the pending release every entry the earlier tags did not ship", () => {
		const text = file(["- omp: shipped (x)", "- omp: new (y)"]);
		const out = cutReleases(text, [release("v1.0.0-omp.1", ["- omp: shipped (x)"], "2026-11-01"), pendingRelease("v1.0.0-omp.2", text, "1.0.0-omp", "2026-11-04")]);
		expect(out).toBe(
			`${HEADER}## Unreleased\n\n_No unreleased changes._\n\n## v1.0.0-omp.2 - 2026-11-04\n\nUpstream base: 1.0.0.\n\n- omp: new (y)\n\n## v1.0.0-omp.1 - 2026-11-01\n\nUpstream base: 1.0.0.\n\n- omp: shipped (x)\n`,
		);
	});

	it("writes one section when the pending tag already exists", () => {
		const text = file(["- omp: a (x)"]);
		const out = cutReleases(text, [release("v1.0.0-omp.1", ["- omp: a (x)"]), pendingRelease("v1.0.0-omp.1", text, "1.0.0-omp", "2026-11-04")]);
		expect(out.match(/^## v1\.0\.0-omp\.1 /gm)).toHaveLength(1);
	});

	it("refuses a pending tag that is malformed or off the package version", () => {
		expect(() => pendingRelease("v1.0.0", "", "1.0.0-omp")).toThrow(/release tag/);
		expect(() => pendingRelease("v1.1.0-omp.1", "", "1.0.0-omp")).toThrow(/package.json/);
		expect(() => pendingRelease("v1.0.0-omp.1", "", "1.0.0-omp", "Dec 1")).toThrow(/date/);
		expect(pendingRelease("v1.0.0-omp.3", "", "1.0.0-omp").date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
	});

	it("refuses a file without an Unreleased heading", () => {
		expect(() => cutReleases(`${HEADER}- omp: a (x)\n`, [])).toThrow(/Unreleased/);
	});
});

// Hermetic git: no user/system config, fixed identity.
const gitEnv: NodeJS.ProcessEnv = {
	...process.env,
	GIT_CONFIG_GLOBAL: os.devNull,
	GIT_CONFIG_NOSYSTEM: "1",
	GIT_AUTHOR_NAME: "Fixture",
	GIT_AUTHOR_EMAIL: "fixture@example.invalid",
	GIT_COMMITTER_NAME: "Fixture",
	GIT_COMMITTER_EMAIL: "fixture@example.invalid",
	GIT_AUTHOR_DATE: "2026-11-05T12:00:00Z",
	GIT_COMMITTER_DATE: "2026-11-05T12:00:00Z",
};

describe("notesFor / releasesIn against a git history", () => {
	let repo: string;
	const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, env: gitEnv, encoding: "utf8" }).trim();
	const commit = (version: string, unreleased: string[], tag?: string) => {
		fs.writeFileSync(path.join(repo, "package.json"), JSON.stringify({ version: `${version}-omp` }));
		fs.writeFileSync(path.join(repo, "CHANGELOG-OMP.md"), file(unreleased));
		git("add", "-A");
		git("commit", "-q", "-m", `c ${unreleased.length}`);
		if (tag) {
			git("tag", "-a", tag, "-m", tag);
			// A bundle tag sits on a side commit and must never count as a release.
			git("tag", "-a", `${tag}-bundle`, "-m", "bundle");
		}
		return git("rev-parse", "HEAD");
	};

	beforeEach(() => {
		repo = fs.mkdtempSync(path.join(os.tmpdir(), "omp-changelog-"));
		git("init", "-q", "-b", "main");
	});

	afterEach(() => {
		fs.rmSync(repo, { recursive: true, force: true });
	});

	it("diffs against the newest release reachable from the first parent", () => {
		commit("1.0.0", ["- omp: a (x)"], "v1.0.0-omp.1");
		const next = commit("1.0.0", ["- omp: a (x)", "- omp: b (y)"]);
		expect(notesFor(repo, next)).toBe("- b (y)");
		expect(notesFor(repo, next, "v1.0.0-omp.1")).toBe("- b (y)");
	});

	it("lists every entry when no release precedes the commit", () => {
		const first = commit("1.0.0", ["- omp: a (x)"]);
		expect(notesFor(repo, first)).toBe("- a (x)");
	});

	it("reads each release tag's date, base and file, skipping bundle tags", () => {
		commit("1.0.0", ["- omp: a (x)"], "v1.0.0-omp.1");
		commit("1.1.0", ["- omp: a (x)", "- omp: b (y)"], "v1.1.0-omp.1");
		const releases = releasesIn(repo);
		expect(releases.map((r) => [r.tag, r.date, r.base])).toEqual([
			["v1.0.0-omp.1", "2026-11-05", "1.0.0"],
			["v1.1.0-omp.1", "2026-11-05", "1.1.0"],
		]);
		const out = cutReleases(file(["- omp: a (x)", "- omp: b (y)", "- omp: c (z)"]), releases);
		expect(out).toContain("## Unreleased\n\n- omp: c (z)\n\n## v1.1.0-omp.1 - 2026-11-05\n\nUpstream base: 1.1.0.\n\n- omp: b (y)\n\n## v1.0.0-omp.1 - 2026-11-05\n\nUpstream base: 1.0.0.\n\n- omp: a (x)\n");
	});
});
