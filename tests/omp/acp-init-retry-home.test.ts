import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, test } from "vitest";
import { AcpDriver } from "../../src/acp/driver.js";

const FAKE_SERVER = fileURLToPath(new URL("../helpers/fake-acp-server.mjs", import.meta.url));

function readGeminiDirs(logPath: string): string[] {
	const lines = fs.readFileSync(logPath, "utf8").trim().split("\n").filter(Boolean);
	const dirs: string[] = [];
	for (const line of lines) {
		const parsed = JSON.parse(line) as { _argv?: string[] };
		if (!parsed._argv) continue;
		const idx = parsed._argv.indexOf("--gemini-dir");
		if (idx >= 0 && parsed._argv[idx + 1]) dirs.push(parsed._argv[idx + 1]!);
	}
	return dirs;
}

describe("AcpDriver failed-init staged home ownership", () => {
	test("slow-dying failed-init child does not delete a queued retry's shared staged home", async () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-acp-init-retry-"));
		const logPath = path.join(dir, "acp.log");
		const failMarker = path.join(dir, "fail-once");
		fs.writeFileSync(failMarker, "1");
		const driver = new AcpDriver({
			bin: process.execPath,
			binArgs: [FAKE_SERVER],
			isolateHome: { geminiHome: path.join(dir, ".gemini"), parentDir: path.join(dir, "staging") },
			extraEnv: {
				ACP_FAKE_SCENARIO: "happy",
				ACP_FAKE_LOG: logPath,
				ACP_FAKE_LOG_ARGV: "1",
				ACP_FAKE_FAIL_INIT_MARKER: failMarker,
				ACP_FAKE_SLOW_DEATH_MS: "250",
			},
		});
		fs.mkdirSync(path.join(dir, ".gemini", "config"), { recursive: true });
		try {
			const first = driver.run({ cwd: dir, model: "gemini-4-hydrogen", effort: "low", mode: "accept-edits", skipPermissions: true, prompt: "first" });
			const second = driver.run({ cwd: dir, model: "gemini-4-hydrogen", effort: "low", mode: "accept-edits", skipPermissions: true, prompt: "second" });
			const o1 = await (await first).outcome;
			assert.equal(o1.status, "ERROR");
			assert.match(o1.error ?? "", /Simulated init failure|authentication required/i);
			const h2 = await second;
			assert.equal((await h2.outcome).status, "OK");

			// Wait past the first child's slow exit so its late #finish() has run.
			await new Promise((r) => setTimeout(r, 450));

			const dirs = readGeminiDirs(logPath);
			assert.equal(dirs.length, 2);
			assert.equal(dirs[0], dirs[1]);
			assert.equal(fs.existsSync(dirs[1]!), true);
		} finally {
			await driver.close("shutdown");
			driver.releaseHome();
			await new Promise((r) => setTimeout(r, 350));
			fs.rmSync(dir, { recursive: true, force: true });
		}
	}, 10_000);

	test("slow-dying failed-init child removes its staged home after exit when no retry claims it", async () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-acp-init-noretry-"));
		const logPath = path.join(dir, "acp.log");
		const failMarker = path.join(dir, "fail-once");
		fs.writeFileSync(failMarker, "1");
		const driver = new AcpDriver({
			bin: process.execPath,
			binArgs: [FAKE_SERVER],
			isolateHome: { geminiHome: path.join(dir, ".gemini"), parentDir: path.join(dir, "staging") },
			extraEnv: {
				ACP_FAKE_SCENARIO: "happy",
				ACP_FAKE_LOG: logPath,
				ACP_FAKE_LOG_ARGV: "1",
				ACP_FAKE_FAIL_INIT_MARKER: failMarker,
				ACP_FAKE_SLOW_DEATH_MS: "250",
			},
		});
		fs.mkdirSync(path.join(dir, ".gemini", "config"), { recursive: true });
		try {
			const o1 = await (await driver.run({ cwd: dir, model: "gemini-4-hydrogen", effort: "low", mode: "accept-edits", skipPermissions: true, prompt: "only" })).outcome;
			assert.equal(o1.status, "ERROR");
			assert.match(o1.error ?? "", /Simulated init failure|authentication required/i);
			const dirs = readGeminiDirs(logPath);
			assert.equal(dirs.length, 1);
			// Still alive right after SIGTERM (slow death 250ms): home not torn out yet.
			assert.equal(fs.existsSync(dirs[0]!), true);
			// After the child physically exits, #finish() removes the staged home.
			await new Promise((r) => setTimeout(r, 450));
			assert.equal(fs.existsSync(dirs[0]!), false);
		} finally {
			await driver.close("shutdown");
			driver.releaseHome();
			fs.rmSync(dir, { recursive: true, force: true });
		}
	}, 10_000);

	test("close(recycle) + releaseHome + immediate respawn survives slow-dying prior child exit", async () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-acp-recycle-release-"));
		const logPath = path.join(dir, "acp.log");
		const driver = new AcpDriver({
			bin: process.execPath,
			binArgs: [FAKE_SERVER],
			isolateHome: { geminiHome: path.join(dir, ".gemini"), parentDir: path.join(dir, "staging") },
			extraEnv: {
				ACP_FAKE_SCENARIO: "happy",
				ACP_FAKE_LOG: logPath,
				ACP_FAKE_LOG_ARGV: "1",
				ACP_FAKE_SLOW_DEATH_MS: "250",
			},
		});
		fs.mkdirSync(path.join(dir, ".gemini", "config"), { recursive: true });
		try {
			const h1 = await driver.run({ cwd: dir, model: "gemini-4-hydrogen", effort: "low", mode: "accept-edits", skipPermissions: true, prompt: "one" });
			assert.equal((await h1.outcome).status, "OK");
			await driver.close("recycle", "session shutdown");
			driver.releaseHome();
			const h2 = await driver.run({ cwd: dir, model: "gemini-4-hydrogen", effort: "low", mode: "accept-edits", skipPermissions: true, prompt: "two" });
			assert.equal((await h2.outcome).status, "OK");

			// Wait past the first child's slow exit; it must not delete the respawned home.
			await new Promise((r) => setTimeout(r, 450));
			const dirs = readGeminiDirs(logPath);
			assert.equal(dirs.length, 2);
			assert.equal(dirs[0], dirs[1]);
			assert.equal(fs.existsSync(dirs[1]!), true);
		} finally {
			await driver.close("shutdown");
			driver.releaseHome();
			await new Promise((r) => setTimeout(r, 350));
			fs.rmSync(dir, { recursive: true, force: true });
		}
	}, 10_000);
});
