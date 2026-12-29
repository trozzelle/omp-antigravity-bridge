// Regression tests for late ACP server requests (session/request_permission
// and elicitation/create) arriving during the idle-stall cancel grace window.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, test } from "vitest";
import { AcpDriver } from "../../src/acp/driver.ts";

const dirs: string[] = [];
const drivers: AcpDriver[] = [];

function tmpDir(): string {
	const d = fs.mkdtempSync(path.join(os.tmpdir(), "agy-stall-late-"));
	dirs.push(d);
	return d;
}

/** Inline scripted ACP server:
 *  - "warm-allow": sends one request_permission (for allow_always seeding), then ends OK.
 *  - "stall-me": holds session/prompt until session/cancel arrives, then emits
 *    a late session/request_permission AND/OR elicitation/create during the
 *    cancel grace window, records the client's responses to RESPONSES_FILE,
 *    and finally replies { stopReason: "cancelled" } to session/prompt. */
function writeServer(dir: string): string {
	const file = path.join(dir, "server.mjs");
	fs.writeFileSync(
		file,
		`import readline from "node:readline";
import fs from "node:fs";
const rl = readline.createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
const responsesFile = process.env.RESPONSES_FILE;
const lateMode = process.env.LATE_MODE || "permission";
const recorded = [];
const save = () => fs.writeFileSync(responsesFile, JSON.stringify(recorded));
let pendingPromptId = null;
let warmPromptId = null;

rl.on("line", (line) => {
	const msg = JSON.parse(line);
	if (msg.method === "initialize") return send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } });
	if (msg.method === "session/new") return send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "s-1" } });
	if (msg.method === "session/load") return send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "s-1" } });
	if (msg.method === "session/set_mode" || msg.method === "session/set_model" || msg.method === "session/set_config_option") {
		return send({ jsonrpc: "2.0", id: msg.id, result: {} });
	}
	if (msg.method === "session/prompt") {
		const text = (msg.params?.prompt || []).map((b) => b?.text || "").join("");
		if (text.includes("warm-allow")) {
			warmPromptId = msg.id;
			return send({
				jsonrpc: "2.0",
				id: 100,
				method: "session/request_permission",
				params: {
					sessionId: "s-1",
					toolCall: { toolCallId: "t1", title: "Run rm?", kind: "execute", rawInput: { cmd: "rm" } },
					options: [
						{ optionId: "allow_once", kind: "allow_once", name: "Allow once" },
						{ optionId: "always", kind: "allow_always", name: "Always allow" },
						{ optionId: "deny", kind: "reject_once", name: "Deny" },
					],
				},
			});
		}
		if (text.includes("cross-session")) {
			pendingPromptId = msg.id;
			// Emit a delayed permission tagged with a DIFFERENT sessionId ("s-stale")
			// while the active turn is on "s-1".
			return send({
				jsonrpc: "2.0",
				id: 202,
				method: "session/request_permission",
				params: {
					sessionId: "s-stale",
					toolCall: { toolCallId: "t3", title: "Run rm?", kind: "execute", rawInput: { cmd: "rm" } },
					options: [
						{ optionId: "allow_once", kind: "allow_once", name: "Allow once" },
						{ optionId: "always", kind: "allow_always", name: "Always allow" },
						{ optionId: "deny", kind: "reject_once", name: "Deny" },
					],
				},
			});
		}
		pendingPromptId = msg.id;
		return;
	}
	if (msg.method === "session/cancel" && pendingPromptId !== null) {
		if (lateMode === "abort-vs-end-turn") {
			// Stall cancel arrives first (ignore); second cancel comes from the user's
			// AbortController, at which point we race a late end_turn back.
			if (!globalThis.__cancelCount) {
				globalThis.__cancelCount = 1;
				return;
			}
			const id = pendingPromptId;
			pendingPromptId = null;
			send({
				jsonrpc: "2.0",
				method: "session/update",
				params: { sessionId: "s-1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "late-reply" } } },
			});
			send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
			return;
		}
		if (lateMode === "permission") {
			send({
				jsonrpc: "2.0",
				id: 200,
				method: "session/request_permission",
				params: {
					sessionId: "s-1",
					toolCall: { toolCallId: "t2", title: "Run rm?", kind: "execute", rawInput: { cmd: "rm" } },
					options: [
						{ optionId: "allow_once", kind: "allow_once", name: "Allow once" },
						{ optionId: "always", kind: "allow_always", name: "Always allow" },
						{ optionId: "deny", kind: "reject_once", name: "Deny" },
					],
				},
			});
		} else if (lateMode === "elicitation") {
			send({
				jsonrpc: "2.0",
				id: 201,
				method: "elicitation/create",
				params: {
					sessionId: "s-1",
					mode: "form",
					message: "Confirm late action?",
					requestedSchema: { type: "object", properties: { answer: { type: "string" } }, required: ["answer"] },
				},
			});
		}
		return;
	}
	if (msg.id === 100 && warmPromptId !== null) {
		recorded.push({ id: 100, result: msg.result });
		save();
		const id = warmPromptId;
		warmPromptId = null;
		send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
		return;
	}
	if ((msg.id === 200 || msg.id === 201 || msg.id === 202) && pendingPromptId !== null) {
		recorded.push({ id: msg.id, result: msg.result });
		save();
		const id = pendingPromptId;
		pendingPromptId = null;
		send({ jsonrpc: "2.0", id, result: { stopReason: msg.id === 202 ? "end_turn" : "cancelled" } });
	}
});
`,
	);
	return file;
}

afterEach(async () => {
	for (const d of drivers.splice(0)) {
		try {
			await d.close("shutdown");
		} catch {
			/* best effort */
		}
	}
	for (const d of dirs.splice(0)) {
		try {
			fs.rmSync(d, { recursive: true, force: true });
		} catch {
			/* best effort */
		}
	}
});

describe("ACP late requests during idle-stall cancel grace", () => {
	test("skipPermissions cancels a late request_permission during stall cancel grace instead of auto-approving", async () => {
		const dir = tmpDir();
		const server = writeServer(dir);
		const responsesFile = path.join(dir, "responses.json");
		const driver = new AcpDriver({
			bin: process.execPath,
			binArgs: [server],
			extraEnv: { RESPONSES_FILE: responsesFile, LATE_MODE: "permission" },
			stallCancelGraceMs: 1_000,
		});
		drivers.push(driver);

		const handle = await driver.run({
			cwd: dir,
			model: "gemini-4-hydrogen",
			effort: "low",
			mode: "accept-edits",
			skipPermissions: true,
			prompt: "stall-me",
			timeoutMin: 0,
			inactivityMin: 0.003,
		});
		const outcome = await handle.outcome;
		assert.equal(outcome.status, "ERROR");
		assert.match(outcome.error ?? "", /ACP stalled: timed out after/);
		const recorded = JSON.parse(fs.readFileSync(responsesFile, "utf8")) as Array<{ id: number; result: { outcome?: { outcome?: string } } }>;
		assert.deepEqual(recorded, [{ id: 200, result: { outcome: { outcome: "cancelled" } } }]);
	}, 10_000);

	test("interactive permission handler and allow_always memory are bypassed during stall cancel grace", async () => {
		const dir = tmpDir();
		const server = writeServer(dir);
		const responsesFile = path.join(dir, "responses.json");
		let handlerCalls = 0;
		const driver = new AcpDriver({
			bin: process.execPath,
			binArgs: [server],
			extraEnv: { RESPONSES_FILE: responsesFile, LATE_MODE: "permission" },
			stallCancelGraceMs: 1_000,
			onPermissionRequest: async () => {
				handlerCalls += 1;
				return "always";
			},
		});
		drivers.push(driver);

		// Turn 1 seeds allow_always memory for { title: "Run rm?", rawInput: { cmd: "rm" } }.
		const warm = await driver.run({
			cwd: dir,
			model: "gemini-4-hydrogen",
			effort: "low",
			mode: "accept-edits",
			skipPermissions: false,
			prompt: "warm-allow",
			timeoutMin: 0,
			inactivityMin: 0.1,
		});
		assert.equal((await warm.outcome).status, "OK");
		assert.equal(handlerCalls, 1);

		// Turn 2 stalls and receives an identical late request_permission during cancel grace.
		const stalled = await driver.run({
			cwd: dir,
			conversationId: "s-1",
			model: "gemini-4-hydrogen",
			effort: "low",
			mode: "accept-edits",
			skipPermissions: false,
			prompt: "stall-me",
			timeoutMin: 0,
			inactivityMin: 0.003,
		});
		const outcome = await stalled.outcome;
		assert.equal(outcome.status, "ERROR");
		assert.match(outcome.error ?? "", /ACP stalled: timed out after/);
		assert.equal(handlerCalls, 1, "late request during stall cancel grace must not invoke the dialog handler");
		const recorded = JSON.parse(fs.readFileSync(responsesFile, "utf8")) as Array<{ id: number; result: { outcome?: { outcome?: string; optionId?: string } } }>;
		assert.equal(recorded[1]?.id, 200);
		assert.deepEqual(recorded[1]?.result, { outcome: { outcome: "cancelled" } });
	}, 10_000);

	test("late elicitation/create during stall cancel grace cancels immediately without opening the form handler", async () => {
		const dir = tmpDir();
		const server = writeServer(dir);
		const responsesFile = path.join(dir, "responses.json");
		let formCalls = 0;
		const driver = new AcpDriver({
			bin: process.execPath,
			binArgs: [server],
			extraEnv: { RESPONSES_FILE: responsesFile, LATE_MODE: "elicitation" },
			stallCancelGraceMs: 1_000,
			onElicitationRequest: async () => {
				formCalls += 1;
				return { action: "accept", content: { answer: "yes" } };
			},
		});
		drivers.push(driver);

		const handle = await driver.run({
			cwd: dir,
			model: "gemini-4-hydrogen",
			effort: "low",
			mode: "accept-edits",
			skipPermissions: true,
			prompt: "stall-me",
			timeoutMin: 0,
			inactivityMin: 0.003,
		});
		const outcome = await handle.outcome;
		assert.equal(outcome.status, "ERROR");
		assert.match(outcome.error ?? "", /ACP stalled: timed out after/);
		assert.equal(formCalls, 0, "late elicitation during stall cancel grace must not open a dialog");
		const recorded = JSON.parse(fs.readFileSync(responsesFile, "utf8")) as Array<{ id: number; result: { action?: string } }>;
		assert.deepEqual(recorded, [{ id: 201, result: { action: "cancel" } }]);
	}, 10_000);

	test("cross-session delayed request_permission cancels instead of inheriting the next turn's auto-allow policy or allow_always memory", async () => {
		const dir = tmpDir();
		const server = writeServer(dir);
		const responsesFile = path.join(dir, "responses.json");
		let handlerCalls = 0;
		const driver = new AcpDriver({
			bin: process.execPath,
			binArgs: [server],
			extraEnv: { RESPONSES_FILE: responsesFile, LATE_MODE: "permission" },
			stallCancelGraceMs: 1_000,
			onPermissionRequest: async () => {
				handlerCalls += 1;
				return "always";
			},
		});
		drivers.push(driver);

		// Seed allow_always memory on s-1.
		const warm = await driver.run({
			cwd: dir,
			model: "gemini-4-hydrogen",
			effort: "low",
			mode: "accept-edits",
			skipPermissions: false,
			prompt: "warm-allow",
			timeoutMin: 0,
			inactivityMin: 0.1,
		});
		assert.equal((await warm.outcome).status, "OK");
		assert.equal(handlerCalls, 1);

		// Next turn runs with skipPermissions: true (auto-allow) on s-1, but receives
		// a delayed request_permission tagged with sessionId "s-stale".
		const next = await driver.run({
			cwd: dir,
			conversationId: "s-1",
			model: "gemini-4-hydrogen",
			effort: "low",
			mode: "accept-edits",
			skipPermissions: true,
			prompt: "cross-session",
			timeoutMin: 0,
			inactivityMin: 0.1,
		});
		assert.equal((await next.outcome).status, "OK");
		assert.equal(handlerCalls, 1, "cross-session permission must not open dialog");
		const recorded = JSON.parse(fs.readFileSync(responsesFile, "utf8")) as Array<{ id: number; result: { outcome?: { outcome?: string } } }>;
		assert.equal(recorded[1]?.id, 202);
		assert.deepEqual(recorded[1]?.result, { outcome: { outcome: "cancelled" } });
	}, 10_000);

	test("explicit user abort during stall cancel grace still wins over a late end_turn", async () => {
		const dir = tmpDir();
		const server = writeServer(dir);
		const responsesFile = path.join(dir, "responses.json");
		const logs: Array<{ msg: string; data?: unknown }> = [];
		const driver = new AcpDriver({
			bin: process.execPath,
			binArgs: [server],
			extraEnv: { RESPONSES_FILE: responsesFile, LATE_MODE: "abort-vs-end-turn" },
			stallCancelGraceMs: 1_500,
			log: (msg, data) => logs.push({ msg, data }),
		});
		drivers.push(driver);

		const controller = new AbortController();
		const handle = await driver.run({
			cwd: dir,
			model: "gemini-4-hydrogen",
			effort: "low",
			mode: "accept-edits",
			skipPermissions: true,
			prompt: "stall-me",
			timeoutMin: 0,
			inactivityMin: 0.003,
			signal: controller.signal,
		});
		const deadline = Date.now() + 2_000;
		while (!logs.some((l) => l.msg === "stall") && Date.now() < deadline) {
			await new Promise((r) => setTimeout(r, 10));
		}
		assert.ok(logs.some((l) => l.msg === "stall"), "stall fired");
		controller.abort();
		const outcome = await handle.outcome;
		assert.equal(outcome.aborted, true, "explicit user abort must take precedence over late end_turn");
		assert.equal(outcome.error, undefined);
		assert.equal(outcome.deadline, undefined, "user abort must not mark a clean-stall retry deadline");
	}, 10_000);
});
