// OMP parity for #32: native ACP file reads and edits must reach compaction's
// preparation.fileOps in BOTH OMP display modes ("inline" writes a lightweight
// non-display custom entry; "cards" stores custom_message entries whose
// payload lives in `details`, not `data`).

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ExtensionAPI, SessionEntry } from "@earendil-works/pi-coding-agent";
import bridgeExtension from "../../extensions/index.js";
import { saveConfig } from "../../src/config.js";
import { createFileOps } from "../../src/native-fileops.js";
import { __setHostForTests } from "../../src/omp/host.js";
import {
	collectOmpNativeFileOps,
	emitNativeEventStep,
	recordOmpNativeFileOp,
} from "../../src/omp/native-fileops.js";
import { __resetRealmForTests, type BridgeStreamSimple } from "../../src/runtime.js";
import { model, ompContext, ompUser } from "./fixtures/omp-context.js";

const FAKE_ACP_SERVER = fileURLToPath(new URL("../helpers/fake-acp-server.mjs", import.meta.url));

function customMessage(customType: string, details: unknown): SessionEntry {
	return {
		type: "custom_message",
		id: "cm-1",
		parentId: null,
		timestamp: new Date().toISOString(),
		customType,
		content: "",
		display: true,
		details,
	} as unknown as SessionEntry;
}

function customEntry(customType: string, data: unknown): SessionEntry {
	return {
		type: "custom",
		id: "c-1",
		parentId: null,
		timestamp: new Date().toISOString(),
		customType,
		data,
	} as unknown as SessionEntry;
}

afterEach(() => {
	__setHostForTests(undefined);
});

describe("recordOmpNativeFileOp & emitNativeEventStep", () => {
	it("appends a minimal agy-native-event entry on OMP for completed non-MCP steps with a real path", () => {
		__setHostForTests("omp");
		const appended: Array<{ customType: string; data: unknown }> = [];
		const host = { appendEntry: (customType: string, data?: unknown) => appended.push({ customType, data }) };

		recordOmpNativeFileOp(host, {
			name: "read_file",
			status: "completed",
			path: "/w/src/a.ts",
			output: "huge content that should not be persisted",
			diff: "huge diff",
		});
		recordOmpNativeFileOp(host, { name: "edit_file", status: "completed", path: "/w/src/b.ts" });
		// Ignored: failed, MCP, POSIX/Windows brain artifacts, pathless.
		recordOmpNativeFileOp(host, { name: "read_file", status: "failed", path: "/w/src/fail.ts" });
		recordOmpNativeFileOp(host, { name: "read_file", status: "completed", path: "/w/src/mcp.ts", mcpServer: "github" });
		recordOmpNativeFileOp(host, { name: "view_file", status: "completed", path: "/h/brain/conv/plan.md" });
		recordOmpNativeFileOp(host, { name: "view_file", status: "completed", path: "/h/.system_generated/out.txt" });
		recordOmpNativeFileOp(host, { name: "view_file", status: "completed", path: "C:\\Users\\u\\brain\\conv\\plan.md" });
		recordOmpNativeFileOp(host, { name: "view_file", status: "completed", path: "C:\\Users\\u\\.system_generated\\out.txt" });
		recordOmpNativeFileOp(host, { name: "run_command", status: "completed", command: "ls" });

		expect(appended).toEqual([
			{ customType: "agy-native-event", data: { name: "read_file", status: "completed", path: "/w/src/a.ts" } },
			{ customType: "agy-native-event", data: { name: "edit_file", status: "completed", path: "/w/src/b.ts" } },
		]);
	});

	it("still returns the inline trace if appendEntry throws on a disposed session", () => {
		__setHostForTests("omp");
		const host = {
			registerMessageRenderer: () => {},
			sendMessage: () => {},
			appendEntry: () => {
				throw new Error("session closed");
			},
		};
		const trace = emitNativeEventStep(host, "inline", {
			name: "read_file",
			status: "completed",
			path: "/w/src/a.ts",
		});
		expect(trace).toContain("read_file");
		expect(trace).toContain("a.ts");
	});

	it("is a no-op under pi", () => {
		__setHostForTests("pi");
		const appendEntry = vi.fn();
		recordOmpNativeFileOp({ appendEntry }, { name: "read_file", status: "completed", path: "/w/src/a.ts" });
		expect(appendEntry).not.toHaveBeenCalled();
	});
});

describe("collectOmpNativeFileOps", () => {
	it("folds both custom entries (inline mode) and custom_message details (cards mode) under OMP", () => {
		__setHostForTests("omp");
		const fileOps = collectOmpNativeFileOps([
			customEntry("agy-native-event", { name: "read_file", status: "completed", path: "/w/src/inline-read.ts" }),
			customEntry("agy-native-event", { name: "edit_file", status: "completed", path: "/w/src/inline-edit.ts" }),
			customMessage("agy-native-event", { name: "view_file", status: "completed", path: "/w/src/card-read.ts" }),
			customMessage("agy-native-event", { name: "write_file", status: "completed", path: "/w/src/card-write.ts" }),
			// Filtered out on custom_message too.
			customMessage("agy-native-event", { name: "read_file", status: "failed", path: "/w/src/fail.ts" }),
			customMessage("agy-native-event", { name: "read_file", status: "started", path: "/w/src/started.ts" }),
			customMessage("agy-native-event", { name: "read_file", status: "completed", path: "/w/src/mcp.ts", mcpServer: "fs" }),
			customMessage("agy-native-event", { name: "view_file", status: "completed", path: "/u/brain/1/task.md" }),
			customMessage("agy-native-event", { name: "view_file", status: "completed", path: "C:\\u\\.system_generated\\log.txt" }),
			customMessage("agy-poll-run", { name: "read_file", status: "completed", path: "/w/src/wrong-type.ts" }),
		]);

		expect([...fileOps.read].sort()).toEqual(["/w/src/card-read.ts", "/w/src/inline-read.ts"]);
		expect([...fileOps.edited].sort()).toEqual(["/w/src/card-write.ts", "/w/src/inline-edit.ts"]);
	});

	it("skips malformed persisted payloads without aborting remaining entries and preserves pre-existing into sets", () => {
		__setHostForTests("omp");
		const into = createFileOps();
		into.read.add("/w/src/existing.ts");
		into.written.add("/w/src/written.ts");

		const out = collectOmpNativeFileOps(
			[
				customMessage("agy-native-event", null),
				customMessage("agy-native-event", { name: "read_file", status: "completed", path: 123 }),
				customMessage("agy-native-event", { status: "completed", path: "/w/src/no-name.ts" }),
				customEntry("agy-native-event", { name: "read_file", status: "completed", path: { bad: true } }),
				customMessage("agy-native-event", { name: "edit_file", status: "completed", path: "/w/src/after-malformed.ts" }),
			],
			into,
		);

		expect(out).toBe(into);
		expect([...out.read]).toEqual(["/w/src/existing.ts"]);
		expect([...out.written]).toEqual(["/w/src/written.ts"]);
		expect([...out.edited]).toEqual(["/w/src/after-malformed.ts"]);
	});

	it("ignores custom_message entries under pi (matching upstream)", () => {
		__setHostForTests("pi");
		const fileOps = collectOmpNativeFileOps([
			customEntry("agy-native-event", { name: "read_file", status: "completed", path: "/w/src/pi.ts" }),
			customMessage("agy-native-event", { name: "read_file", status: "completed", path: "/w/src/msg.ts" }),
		]);
		expect([...fileOps.read]).toEqual(["/w/src/pi.ts"]);
	});
});

describe("factory session_before_compact wiring on OMP", () => {
	let tmp: string;
	const ENV_KEYS = [
		"HOME",
		"PI_CODING_AGENT_DIR",
		"AGY_ENGINE",
		"AGY_BIN",
		"AGY_NATIVE_STEPS",
		"AGY_APPROVALS",
		"AGY_BRIDGE_TOOLS",
		"ACP_FAKE_SCENARIO",
	] as const;
	const savedEnv = new Map<string, string | undefined>(ENV_KEYS.map((key) => [key, process.env[key]]));

	beforeEach(async () => {
		tmp = fs.mkdtempSync(path.join(os.tmpdir(), "omp-fileops-wire-"));
		const home = path.join(tmp, "home");
		fs.mkdirSync(home, { recursive: true });
		for (const key of ENV_KEYS) delete process.env[key];
		process.env.HOME = home;
		vi.spyOn(os, "homedir").mockReturnValue(home);
		process.env.PI_CODING_AGENT_DIR = path.join(tmp, "agent");
		process.env.AGY_ENGINE = "acp";
		process.env.AGY_BIN = path.join(tmp, "no-such-agy");
		__setHostForTests("omp");
		await __resetRealmForTests();
	});

	afterEach(async () => {
		try {
			await __resetRealmForTests();
		} finally {
			__setHostForTests(undefined);
			vi.restoreAllMocks();
			for (const [key, value] of savedEnv) {
				if (value === undefined) delete process.env[key];
				else process.env[key] = value;
			}
			fs.rmSync(tmp, { recursive: true, force: true });
		}
	});

	it("folds OMP custom_message agy-native-event cards into preparation.fileOps", async () => {
		const handlers = new Map<string, Array<(event: unknown, ctx: unknown) => unknown>>();
		const pi = {
			pi: { settings: {} },
			on: (event: string, handler: (event: unknown, ctx: unknown) => unknown) => {
				handlers.set(event, [...(handlers.get(event) ?? []), handler]);
			},
			registerProvider: () => {},
			registerTool: () => {},
			registerCommand: () => {},
			registerMessageRenderer: () => {},
			appendEntry: () => {},
			sendMessage: () => {},
			getAllTools: () => [],
			getActiveTools: () => [],
		};
		await bridgeExtension(pi as unknown as ExtensionAPI);

		const fileOps = createFileOps();
		const event = {
			type: "session_before_compact",
			preparation: { fileOps },
			branchEntries: [
				customMessage("agy-native-event", { name: "read_file", status: "completed", path: "/w/src/read.ts" }),
				customMessage("agy-native-event", { name: "edit_file", status: "completed", path: "/w/src/edit.ts" }),
			],
		};
		for (const h of handlers.get("session_before_compact") ?? []) await h(event, {});

		expect([...fileOps.read]).toEqual(["/w/src/read.ts"]);
		expect([...fileOps.edited]).toEqual(["/w/src/edit.ts"]);
	});

	it("records and folds native edits end-to-end in both inline and cards modes", async () => {
		const bin = path.join(tmp, "bin", "agy");
		fs.mkdirSync(path.dirname(bin), { recursive: true });
		fs.writeFileSync(bin, `#!/bin/sh\n[ "$1" = "acp" ] && exec "${process.execPath}" "${FAKE_ACP_SERVER}"\nexit 1\n`, { mode: 0o755 });
		process.env.AGY_BIN = bin;
		process.env.ACP_FAKE_SCENARIO = "tool-diff";

		for (const nativeSteps of ["inline", "cards"] as const) {
			await __resetRealmForTests();
			saveConfig({ engine: "acp", bridgeTools: "none", approvals: { gateMode: "off", mode: "ask" }, acp: { nativeSteps } });
			const handlers = new Map<string, Array<(event: unknown, ctx: unknown) => unknown>>();
			const branchEntries: SessionEntry[] = [];
			const sentMessages: unknown[] = [];
			let streamSimple: BridgeStreamSimple | undefined;
			const pi = {
				pi: { settings: {} },
				on: (event: string, handler: (event: unknown, ctx: unknown) => unknown) => {
					handlers.set(event, [...(handlers.get(event) ?? []), handler]);
				},
				registerProvider: (_name: string, config: { streamSimple: BridgeStreamSimple }) => {
					streamSimple = config.streamSimple;
				},
				registerTool: () => {},
				registerCommand: () => {},
				registerMessageRenderer: () => {},
				appendEntry: (customType: string, data?: unknown) => {
					branchEntries.push(customEntry(customType, data));
				},
				sendMessage: (msg: { customType: string; details?: unknown }) => {
					sentMessages.push(msg);
					branchEntries.push(customMessage(msg.customType, msg.details));
				},
				getAllTools: () => [],
				getActiveTools: () => [],
			};
			const ctx = {
				agent: { kind: "main", id: "Main", name: "main", depth: 0 },
				hasUI: false,
				mode: "print",
				cwd: tmp,
				ui: { notify: () => {}, setStatus: () => {} },
				isProjectTrusted: () => true,
				getSystemPrompt: () => "",
				sessionManager: { getSessionId: () => `sid-${nativeSteps}`, getEntries: () => [] },
			};
			try {
				await bridgeExtension(pi as unknown as ExtensionAPI);
				for (const h of handlers.get("session_start") ?? []) await h({ type: "session_start" }, ctx);
				expect(streamSimple).toBeDefined();
				const msg = await streamSimple!(
					model,
					ompContext({ messages: [ompUser("create probe.txt")] }),
					{ sessionId: `sid-${nativeSteps}` },
				).result();
				expect(msg.stopReason).toBe("stop");
				expect(sentMessages.length).toBe(nativeSteps === "inline" ? 0 : 1);
				const fileOps = createFileOps();
				for (const h of handlers.get("session_before_compact") ?? []) {
					await h({ type: "session_before_compact", preparation: { fileOps }, branchEntries }, ctx);
				}
				expect([...fileOps.edited]).toEqual(["/w/probe.txt"]);
			} finally {
				for (const h of handlers.get("session_shutdown") ?? []) await h({}, ctx);
			}
		}
	}, 30_000);
});
