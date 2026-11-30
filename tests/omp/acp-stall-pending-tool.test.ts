// inkling2 2026-11-25: agy blocks inside a foreground native tool (zig build,
// a sleep-and-check wait) and sends no session/update frames while it runs.
// The idle guard read that as a stall and killed agy mid-tool 9 times in one
// session. With a native tool call in flight the guard now defers, bounded by
// the pending-tool cap; a silent turn with no tool in flight still stalls.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, test } from "vitest";
import { AcpDriver } from "../../src/acp/driver.js";

const FAKE_SERVER = path.resolve(import.meta.dirname, "../helpers/fake-acp-server.mjs");
const cleanups: Array<() => void> = [];
afterEach(() => {
	for (const fn of cleanups.splice(0)) fn();
});

async function runSilent(
	scenario: string,
	pendingToolStallCapMs?: number,
	extraEnv?: Record<string, string>,
) {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-acp-stall-"));
	const events: string[] = [];
	const driver = new AcpDriver({
		bin: process.execPath,
		binArgs: [FAKE_SERVER],
		extraEnv: { ACP_FAKE_SCENARIO: scenario, ACP_FAKE_LOG: path.join(dir, "log.jsonl"), ...extraEnv },
		pendingToolStallCapMs,
		log: (msg) => events.push(msg),
	});
	cleanups.push(() => {
		void driver.close("shutdown");
		fs.rmSync(dir, { recursive: true, force: true });
	});
	const started = Date.now();
	const handle = await driver.run({
		cwd: dir,
		model: "gemini-3.8-flash",
		effort: "low",
		mode: "accept-edits",
		skipPermissions: true,
		prompt: "build",
		timeoutMin: 0,
		inactivityMin: 0.005, // 300ms idle window
		signal: new AbortController().signal,
	});
	void (async () => {
		while ((await handle.next()) !== null) {
			// drain
		}
	})();
	const outcome = await handle.outcome;
	return { outcome, elapsed: Date.now() - started, events };
}

describe("ACP idle stall with a native tool in flight", () => {
	test("a silent turn with no tool in flight still stalls on the idle window", async () => {
		const { outcome, elapsed, events } = await runSilent("slow", 1_500);
		assert.equal(outcome.status, "ERROR");
		assert.match(outcome.error ?? "", /stalled/);
		assert.ok(elapsed < 1_400, `stalled after ${elapsed}ms; the pending-tool cap must not apply`);
		assert.ok(!events.includes("stall-deferred"));
	}, 15_000);

	test("a pending native tool defers the stall up to the pending-tool cap", async () => {
		const { outcome, elapsed, events } = await runSilent("tool-hang", 1_500);
		assert.equal(outcome.status, "ERROR");
		assert.match(outcome.error ?? "", /stalled/);
		assert.ok(elapsed >= 1_400, `stall fired after ${elapsed}ms, before the pending-tool cap`);
		assert.ok(events.includes("stall-deferred"), "the deferral must be logged");
		assert.ok(events.includes("stall"));
	}, 15_000);

	test("completed invoke_subagent defers the stall up to the cap and lets the turn finish", async () => {
		const steps = [{ name: "invoke_subagent", args: { TypeName: "research", Role: "Architect" } }];
		const { outcome, elapsed, events } = await runSilent("async-tool-hang", 2_000, {
			ACP_FAKE_STEPS: JSON.stringify(steps),
			ACP_FAKE_COMPLETE_MS: "800",
		});
		assert.equal(outcome.status, "OK");
		assert.match(outcome.response ?? "", /Background work finished/);
		assert.ok(elapsed >= 700, `finished too early (${elapsed}ms)`);
		assert.ok(events.includes("stall-deferred"), "the deferral must be logged");
		assert.ok(!events.includes("stall"));
	}, 15_000);

	test("completed invoke_subagent still stalls once the silence cap is reached", async () => {
		const steps = [{ name: "invoke_subagent", args: { TypeName: "self", Role: "Worker" } }];
		const { outcome, elapsed, events } = await runSilent("async-tool-hang", 1_500, {
			ACP_FAKE_STEPS: JSON.stringify(steps),
		});
		assert.equal(outcome.status, "ERROR");
		assert.match(outcome.error ?? "", /stalled/);
		assert.ok(elapsed >= 1_400, `stall fired after ${elapsed}ms, before the cap`);
		assert.ok(events.includes("stall-deferred"));
		assert.ok(events.includes("stall"));
	}, 15_000);

	test("completed send_message, swarm add, backgrounded run_command, and active manage_subagents list defer the stall", async () => {
		const cases = [
			{ name: "send_message", args: { Recipient: "sub-1", Message: "continue" } },
			{ name: "swarm", args: { action: "add", name: "worker-1", brief: "do work" } },
			{
				name: "run_command",
				args: { CommandLine: "rsync ...", WaitMsBeforeAsync: 5000 },
				output: "Tool is running as a background task with task id: conv/task-1",
			},
			{
				name: "manage_subagents",
				args: { Action: "list" },
				output: "You have 1 active subagent(s):\n[{\"role\":\"Worker\",\"state\":\"working\"}]",
			},
		];
		await Promise.all(
			cases.map(async (step) => {
				const { outcome, elapsed, events } = await runSilent("async-tool-hang", 1_500, {
					ACP_FAKE_STEPS: JSON.stringify([step]),
				});
				assert.equal(outcome.status, "ERROR");
				assert.ok(elapsed >= 1_400, `${step.name} stalled early after ${elapsed}ms`);
				assert.ok(events.includes("stall-deferred"), `${step.name} should defer stall`);
			}),
		);
	}, 20_000);

	test("synchronous tools, idle list/status, failed launches, MCP tools, and kill_all do not defer the stall", async () => {
		const cases = [
			[{ name: "run_command", args: { CommandLine: "echo hi", WaitMsBeforeAsync: 5000 }, output: "Command exited with code 0.\nhi" }],
			[{ name: "swarm", args: { action: "status" }, output: "no workers" }],
			[{ name: "manage_subagents", args: { Action: "list" }, output: "You have 0 active subagent(s)." }],
			[{ name: "invoke_subagent", args: { TypeName: "self" }, status: "failed" }],
			[{ name: "invoke_subagent", args: { TypeName: "self" }, mcpServer: "pi-bridge" }],
			[
				{ name: "invoke_subagent", args: { TypeName: "self" } },
				{ name: "manage_subagents", args: { Action: "kill_all" } },
			],
		];
		await Promise.all(
			cases.map(async (steps) => {
				const { outcome, elapsed, events } = await runSilent("async-tool-hang", 1_500, {
					ACP_FAKE_STEPS: JSON.stringify(steps),
				});
				assert.equal(outcome.status, "ERROR");
				assert.match(outcome.error ?? "", /stalled/);
				assert.ok(elapsed < 1_400, `${JSON.stringify(steps)} unexpectedly deferred (${elapsed}ms)`);
				assert.ok(!events.includes("stall-deferred"), `${JSON.stringify(steps)} must not log stall-deferred`);
			}),
		);
	}, 20_000);
});
