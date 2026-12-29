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
import { AcpDriver } from "../../src/acp/driver.ts";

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
	return { outcome, elapsed: Date.now() - started, events, driver };
}

describe("ACP idle stall with a native tool in flight", () => {
	test("a silent turn with no tool in flight still stalls on the idle window", async () => {
		const { outcome, elapsed, events } = await runSilent("slow", 1_500);
		assert.equal(outcome.status, "ERROR");
		assert.match(outcome.error ?? "", /stalled/);
		assert.ok(elapsed < 1_400, `stalled after ${elapsed}ms; the pending-tool cap must not apply`);
		assert.ok(!events.includes("stall-deferred"));
	}, 15_000);

	test("a pending native tool defers the stall up to the pending-tool cap and cancels in place with retryable wording", async () => {
		const { outcome, elapsed, events, driver } = await runSilent("tool-hang", 1_500);
		assert.equal(outcome.status, "ERROR");
		assert.equal(outcome.aborted, false);
		assert.equal(outcome.deadline, "stall", "clean cancel at the deferral cap stays warm-resumable");
		assert.match(outcome.error ?? "", /ACP stalled: timed out after/);
		assert.ok(elapsed >= 1_400, `stall fired after ${elapsed}ms, before the pending-tool cap`);
		assert.ok(events.includes("stall-deferred"), "the deferral must be logged");
		assert.ok(events.includes("stall"));
		assert.equal(events.includes("kill"), false, "clean cancel at the deferral cap keeps the ACP process warm");
		assert.equal(driver.snapshot().stats.recycles, 0);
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

	test("completed send_message, subagent launchers, swarm add/model, schedule, backgrounded run_command/run_workflow/execute, and active manage_subagents list defer the stall", async () => {
		const cases = [
			{ name: "send_message", args: { Recipient: "sub-1", Message: "continue" } },
			{ name: "run_subagent", args: { Role: "Worker" } },
			{ name: "browser_subagent", args: { Task: "inspect page" } },
			{ name: "swarm", args: { action: "add", name: "worker-1", brief: "do work" } },
			{ name: "swarm", args: { Action: "MODEL", name: "worker-1" } },
			{ name: "schedule", args: { DurationSeconds: 600, Prompt: "check" } },
			{
				name: "run_command",
				args: { CommandLine: "rsync ...", WaitMsBeforeAsync: 5000 },
				output: "Tool is running as a background task with task id: conv/task-1",
			},
			{
				name: "run_workflow",
				args: { Description: "fan out" },
				output: "Tool is running as a background task with task id: conv/task-2",
			},
			{
				name: "run_command",
				omitName: true,
				title: "rsync ...",
				kind: "execute",
				args: { CommandLine: "rsync ...", WaitMsBeforeAsync: 5000 },
				output: "Tool is running as a background task with task id: conv/task-3",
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

	test("synchronous tools, daemon commands, idle list/status, failed launches, MCP tools, and kill_all do not defer the stall", async () => {
		const cases = [
			[{ name: "run_command", args: { CommandLine: "echo hi", WaitMsBeforeAsync: 5000 }, output: "Command exited with code 0.\nhi" }],
			[
				{
					name: "run_command",
					args: { CommandLine: "npm run dev", IsDaemon: true, WaitMsBeforeAsync: 500 },
					output: "Tool is running as a background task with task id: conv/daemon-1",
				},
			],
			[{ name: "swarm", args: { action: "status" }, output: "no workers" }],
			[{ name: "manage_subagents", args: { Action: "list" }, output: "You have 0 active subagent(s)." }],
			[{ name: "invoke_subagent", args: { TypeName: "self" }, status: "failed" }],
			[{ name: "invoke_subagent", args: { TypeName: "self" }, mcpServer: "pi-bridge" }],
			[
				{ name: "invoke_subagent", args: { TypeName: "self" } },
				{ name: "manage_subagents", args: { Action: "kill_all" } },
			],
			[
				{ name: "invoke_subagent", args: { TypeName: "self" } },
				{ name: "manage_subagents", args: { Action: "list" }, output: "You have 0 active subagent(s)." },
			],
		];
		await Promise.all(
			cases.map(async (steps) => {
				const { outcome, elapsed, events } = await runSilent("async-tool-hang", 2_500, {
					ACP_FAKE_STEPS: JSON.stringify(steps),
				});
				assert.equal(outcome.status, "ERROR");
				assert.match(outcome.error ?? "", /stalled/);
				assert.ok(elapsed < 2_200, `${JSON.stringify(steps)} unexpectedly deferred (${elapsed}ms)`);
				assert.ok(!events.includes("stall-deferred"), `${JSON.stringify(steps)} must not log stall-deferred`);
			}),
		);
	}, 20_000);

	test("activity during a shortened final deferral slice restores the full idle window instead of stalling early", async () => {
		// idleMs = 300ms, capMs = 380ms -> first deferral at ~300ms arms an ~80ms
		// shortened timer. At 330ms, kill_all arrives and clears asyncWork, then
		// the turn finishes at 500ms (170ms after kill_all — < 300ms idleMs, but
		// > 80ms shortened slice). With Timeout.refresh() retaining 80ms, it would
		// falsely stall at ~410ms instead of finishing OK.
		const steps = [{ name: "invoke_subagent", args: { TypeName: "self" } }];
		const { outcome, events } = await runSilent("async-tool-hang", 380, {
			ACP_FAKE_STEPS: JSON.stringify(steps),
			ACP_FAKE_DELAYED_KILL_MS: "330",
			ACP_FAKE_COMPLETE_MS: "500",
		});
		assert.equal(outcome.status, "OK", `expected OK, got ${outcome.status}: ${outcome.error}`);
		assert.match(outcome.response ?? "", /Background work finished/);
		assert.ok(events.includes("stall-deferred"));
		assert.ok(!events.includes("stall"));
	}, 15_000);

	test("parked bridge time does not consume the async-work deferral cap", async () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-acp-stall-park-"));
		const events: string[] = [];
		const driver = new AcpDriver({
			bin: process.execPath,
			binArgs: [FAKE_SERVER],
			extraEnv: {
				ACP_FAKE_SCENARIO: "async-tool-hang",
				ACP_FAKE_LOG: path.join(dir, "log.jsonl"),
				ACP_FAKE_STEPS: JSON.stringify([{ name: "invoke_subagent", args: { TypeName: "self" } }]),
				ACP_FAKE_COMPLETE_MS: "1600",
			},
			pendingToolStallCapMs: 900,
			log: (msg) => events.push(msg),
		});
		cleanups.push(() => {
			void driver.close("shutdown");
			fs.rmSync(dir, { recursive: true, force: true });
		});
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
		// Wait briefly for invoke_subagent to complete, then park for 1000ms (> 900ms cap).
		await new Promise((r) => setTimeout(r, 100));
		handle.pushExternal({ type: "bridge_call", callId: "p1", name: "read", args: {} });
		await new Promise((r) => setTimeout(r, 1000));
		driver.kickIdle();
		// Completion fires at 1600ms (~500ms after unpark, well under the 900ms cap
		// if parked time did not consume the deferral budget).
		const outcome = await handle.outcome;
		assert.equal(outcome.status, "OK", `expected OK, got ${outcome.status}: ${outcome.error}`);
		assert.match(outcome.response ?? "", /Background work finished/);
		assert.ok(!events.includes("stall"));
	}, 15_000);

	test("silence after agent_thought_chunk (buffered large tool call) defers up to the cap and lets the turn finish", async () => {
		const { outcome, elapsed, events } = await runSilent("thought-hang", 2_000, {
			ACP_FAKE_COMPLETE_MS: "800",
		});
		assert.equal(outcome.status, "OK", `expected OK, got ${outcome.status}: ${outcome.error}`);
		assert.match(outcome.response ?? "", /Done writing file/);
		assert.ok(elapsed >= 700, `finished too early (${elapsed}ms)`);
		assert.ok(events.includes("stall-deferred"));
		assert.ok(!events.includes("stall"));
	}, 15_000);

	test("silence after agent_thought_chunk still stalls at the cap, while silence after text stalls at the idle window", async () => {
		const [thoughtCap, textStall] = await Promise.all([
			runSilent("thought-hang", 1_500),
			runSilent("text-hang", 2_500),
		]);
		assert.equal(thoughtCap.outcome.status, "ERROR");
		assert.ok(thoughtCap.elapsed >= 1_400, `thought-hang stalled early after ${thoughtCap.elapsed}ms`);
		assert.ok(thoughtCap.events.includes("stall-deferred"));
		assert.ok(thoughtCap.events.includes("stall"));

		assert.equal(textStall.outcome.status, "ERROR");
		assert.ok(textStall.elapsed < 2_200, `text-hang unexpectedly deferred (${textStall.elapsed}ms)`);
		assert.ok(!textStall.events.includes("stall-deferred"));
	}, 15_000);
});
