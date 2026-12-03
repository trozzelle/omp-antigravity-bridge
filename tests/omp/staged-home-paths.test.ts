import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, test } from "vitest";
import { canonicalStagedHomePaths } from "../../src/acp/staged-paths.js";
import { canonicalToolArgPaths } from "../../src/omp/edit-paths.js";
import { __setHostForTests } from "../../src/omp/host.js";

const fixtureRoots: string[] = [];
afterEach(() => {
	__setHostForTests(undefined);
	for (const root of fixtureRoots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function fixture() {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "agy-staged-paths-test-"));
	fixtureRoots.push(root);
	const geminiHome = path.join(root, ".gemini");
	fs.mkdirSync(path.join(geminiHome, "config"), { recursive: true });
	fs.mkdirSync(path.join(geminiHome, "antigravity-cli"), { recursive: true });
	return { root, geminiHome };
}

// Absent on disk, so every home under it reads as removed.
const stagingDir = "/home/u/.omp/agent/antigravity-bridge/acp-homes";

/** A real shared Gemini home: config/skills (dir), config/settings.json
 *  (copied file), config/mcp_config.json (private). */
function sharedHome() {
	const { root, geminiHome } = fixture();
	fs.mkdirSync(path.join(geminiHome, "config", "skills"));
	fs.writeFileSync(path.join(geminiHome, "config", "settings.json"), "{}");
	fs.writeFileSync(path.join(geminiHome, "config", "mcp_config.json"), "{}");
	return { root, geminiHome, sharedCli: path.join(geminiHome, "antigravity-cli"), opts: { geminiHome, stagingDir } };
}

test("bridged tool args resolve removed staged-home paths to the shared Gemini home", () => {
	const { geminiHome, sharedCli, opts } = sharedHome();
	const swept = `${stagingDir}/acp-home-39593-gepZSe/antigravity-cli/brain/c1/.system_generated/steps/1212/output.txt`;
	const args = {
		path: swept,
		pattern: "PASS",
		nested: [{ uri: `file://${stagingDir}/agy-home-7-Xy/config/skills/demo/SKILL.md` }],
	};
	assert.deepEqual(canonicalStagedHomePaths(args, opts), {
		path: `${sharedCli}/brain/c1/.system_generated/steps/1212/output.txt`,
		pattern: "PASS",
		nested: [{ uri: `file://${path.join(geminiHome, "config", "skills")}/demo/SKILL.md` }],
	});
	assert.equal(args.path, swept);
	assert.deepEqual(canonicalStagedHomePaths({ paths: [swept], file_path: swept, cwd: `${stagingDir}/acp-home-1-a/antigravity-cli/brain` }, opts), {
		paths: [`${sharedCli}/brain/c1/.system_generated/steps/1212/output.txt`],
		file_path: `${sharedCli}/brain/c1/.system_generated/steps/1212/output.txt`,
		cwd: `${sharedCli}/brain`,
	});
	// Shell commands carry the path inside free text.
	for (const [command, expected] of [
		[`ls "${stagingDir}/acp-home-1-a/antigravity-cli/x"`, `ls "${sharedCli}/x"`],
		[`cat --path=${stagingDir}/acp-home-1-a/antigravity-cli/x`, `cat --path=${sharedCli}/x`],
	]) assert.deepEqual(canonicalStagedHomePaths({ command }, opts), { command: expected });
});

test("an OMP edit input has only its file header lines rewritten", () => {
	const { sharedCli, opts } = sharedHome();
	const staged = `${stagingDir}/acp-home-1-a/antigravity-cli`;
	const input = `[${staged}/x.md#AB12]\nPUT 1.=1:\n+see ${staged}/y.md\n[${staged}/z.md#CD34]\nCUT 2`;
	__setHostForTests("omp");
	assert.deepEqual(canonicalToolArgPaths("edit", { input }, opts), {
		input: `[${sharedCli}/x.md#AB12]\nPUT 1.=1:\n+see ${staged}/y.md\n[${sharedCli}/z.md#CD34]\nCUT 2`,
	});
	// Another tool's `input` is a payload.
	const other = { input };
	assert.equal(canonicalToolArgPaths("ask", other, opts), other);
	// pi's edit takes path/oldText/newText: its `input`, if any, is not a hashline header.
	__setHostForTests("pi");
	assert.equal(canonicalToolArgPaths("edit", other, opts), other);
});

test("payload arguments that quote a staged path stay as written", () => {
	const { sharedCli, opts } = sharedHome();
	const quoted = `${stagingDir}/acp-home-1-a/antigravity-cli/brain/x.md`;
	const args = {
		path: "/tmp/notes.md",
		content: `see ${quoted}`,
		code: `read("${quoted}")`,
		input: `[${quoted}#AB12]`,
		tasks: [{ task: `summarise ${quoted}` }],
		message: { text: quoted },
	};
	assert.equal(canonicalStagedHomePaths(args, opts), args);
	// Under a path key, objects are walked by key: `path` is a path, `content` a payload.
	assert.deepEqual(canonicalStagedHomePaths({ files: [{ path: quoted, content: `see ${quoted}` }] }, opts), {
		files: [{ path: `${sharedCli}/brain/x.md`, content: `see ${quoted}` }],
	});
});

test("a live staged home resolves through its own links and stays as written", () => {
	const { root, geminiHome } = sharedHome();
	const liveStaging = path.join(root, "acp-homes");
	fs.mkdirSync(path.join(liveStaging, "acp-home-1-a"), { recursive: true });
	const args = { path: `${liveStaging}/acp-home-1-a/antigravity-cli/brain/x.md` };
	assert.equal(canonicalStagedHomePaths(args, { geminiHome, stagingDir: liveStaging }), args);
	const removed = { path: `${liveStaging}/acp-home-2-b/antigravity-cli/brain/x.md` };
	assert.deepEqual(canonicalStagedHomePaths(removed, { geminiHome, stagingDir: liveStaging }), {
		path: path.join(geminiHome, "antigravity-cli", "brain", "x.md"),
	});
});

test("each rewrite is reported before and after", () => {
	const { sharedCli, opts } = sharedHome();
	const seen: Array<[string, string]> = [];
	const from = `${stagingDir}/acp-home-1-a/antigravity-cli/brain/x.md`;
	canonicalStagedHomePaths({ command: `cat '${from}' | head`, path: "/tmp/a" }, { ...opts, onRewrite: (a, b) => seen.push([a, b]) });
	assert.deepEqual(seen, [[from, `${sharedCli}/brain/x.md`]]);
});

test("staged-home private files and unrelated paths pass through untouched", () => {
	const { opts } = sharedHome();
	const args = {
		path: `${stagingDir}/acp-home-1-a/config/mcp_config.json`,
		file: `${stagingDir}/acp-home-1-a/antigravity-cli-old/x`,
		cwd: "/tmp/acp-home-1-a/antigravity-cli/x",
		count: 3,
	};
	assert.equal(canonicalStagedHomePaths(args, opts), args);
});

test("config entries are rewritten only when stageAgyHome links them as directories", () => {
	const { opts } = sharedHome();
	const staged = `${stagingDir}/acp-home-1-a`;
	for (const text of [
		// A backslash after the private file name (JSON-escaped quote in a script) is not a path separator.
		`echo '{}' > "${staged}/config/mcp_config.json\\"; cat ${staged}/config/mcp_config.json\\"`,
		`${staged}/config/mcp_config.json/x`,
		// A copied file, not a linked dir.
		`${staged}/config/settings.json/x`,
		// Not present in the shared home.
		`${staged}/config/nope/x`,
	]) assert.equal(canonicalStagedHomePaths(text, opts), text);
});

test("the bare link paths name the staged symlinks and stay as written", () => {
	const { opts } = sharedHome();
	const staged = `${stagingDir}/acp-home-1-a`;
	// rm on a bare link removes the link; rewritten, it would delete the shared directory.
	for (const text of [
		`rm -rf '${staged}/antigravity-cli'`,
		`rm -rf ${staged}/antigravity-cli`,
		`rm -rf '${staged}/antigravity-cli/'`,
		`rm -rf ${staged}/antigravity-cli/ x`,
		`rm -rf ${staged}/antigravity-cli//`,
		`rm -rf "${staged}/config/skills"`,
		`rm -rf "${staged}/config/skills/"`,
		`${staged}/antigravity-cli-old/x`,
	]) assert.equal(canonicalStagedHomePaths(text, opts), text);
	assert.equal(
		canonicalStagedHomePaths(`ls ${staged}/config/skills/a.md`, opts),
		`ls ${path.join(opts.geminiHome, "config", "skills")}/a.md`,
	);
});

test("a path climbing out of a linked subtree with .. stays as written", () => {
	const { opts } = sharedHome();
	const staged = `${stagingDir}/acp-home-1-a`;
	for (const text of [
		`${staged}/config/skills/../mcp_config.json`,
		`echo x > ${staged}/antigravity-cli/brain/../../config/mcp_config.json`,
		`${staged}/antigravity-cli/..`,
		`C:\\h\\acp-home-1-a\\antigravity-cli\\..\\x`,
		// A space before the parent segment: path values are not shell words.
		`${staged}/config/skills/My Skill/../../mcp_config.json`,
		`${staged}/antigravity-cli/brain/a b/../../../GEMINI.md`,
		// Percent-encoded parent segments in a file:// URI.
		`file://${staged}/antigravity-cli/%2e%2e/GEMINI.md`,
		`file://${staged}/antigravity-cli/x/%2E%2e%2f%2e%2e%2fGEMINI.md`,
		// A parent segment closed by a quote, not a separator.
		`rm -rf "${staged}/antigravity-cli/brain/.."`,
	]) assert.equal(canonicalStagedHomePaths(text, { ...opts, stagingDir: text.startsWith("C:") ? "C:\\h" : stagingDir }), text);
	assert.deepEqual(canonicalStagedHomePaths({ path: `${staged}/config/skills/My Skill/../../mcp_config.json` }, opts), {
		path: `${staged}/config/skills/My Skill/../../mcp_config.json`,
	});
	// A name merely containing dots is not a parent segment.
	for (const text of [`${staged}/antigravity-cli/a..b`, `${staged}/antigravity-cli/..a`, `${staged}/antigravity-cli/x/...`]) {
		assert.notEqual(canonicalStagedHomePaths(text, opts), text);
	}
});

test("staged-home paths need the staging root at a path boundary", () => {
	const { sharedCli, opts } = sharedHome();
	const behind = `/Volumes/Backup${stagingDir}/acp-home-1-a/antigravity-cli/x`;
	assert.equal(canonicalStagedHomePaths(behind, opts), behind);
	const dotted = `../${stagingDir.slice(1)}/acp-home-1-a/antigravity-cli/x`;
	assert.equal(canonicalStagedHomePaths(dotted, opts), dotted);
	assert.equal(canonicalStagedHomePaths(`${stagingDir}/acp-home-1-a/antigravity-cli/x`, opts), `${sharedCli}/x`);
	assert.equal(canonicalStagedHomePaths(`cp a ("${stagingDir}/acp-home-1-a/antigravity-cli/x",`, opts), `cp a ("${sharedCli}/x",`);
});

test("staged-home paths with Windows separators resolve to the shared home", () => {
	const { sharedCli, opts } = sharedHome();
	const win = { ...opts, stagingDir: "C:\\Users\\u\\acp-homes" };
	const out = canonicalStagedHomePaths("C:\\Users\\u\\acp-homes\\acp-home-1-a\\antigravity-cli\\x.md", win);
	assert.equal(out, `${sharedCli}\\x.md`);
	assert.ok(out.startsWith(opts.geminiHome));
});
