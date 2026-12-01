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
import { collectOmpNativeFileOps, recordOmpNativeFileOp } from "../../src/omp/native-fileops.js";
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

describe("recordOmpNativeFileOp", () => {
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
		// Ignored: failed, MCP, brain artifacts, pathless.
		recordOmpNativeFileOp(host, { name: "read_file", status: "failed", path: "/w/src/fail.ts" });
		recordOmpNativeFileOp(host, { name: "read_file", status: "completed", path: "/w/src/mcp.ts", mcpServer: "github" });
		recordOmpNativeFileOp(host, { name: "view_file", status: "completed", path: "/h/brain/conv/plan.md" });
		recordOmpNativeFileOp(host, { name: "view_file", status: "completed", path: "/h/.system_generated/out.txt" });
		recordOmpNativeFileOp(host, { name: "run_command", status: "completed", command: "ls" });

		expect(appended).toEqual([
			{ customType: "agy-native-event", data: { name: "read_file", status: "completed", path: "/w/src/a.ts" } },
			{ customType: "agy-native-event", data: { name: "edit_file", status: "completed", path: "/w/src/b.ts" } },
		]);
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
			customMessage("agy-native-event", { name: "read_file", status: "completed", path: "/w/src/mcp.ts", mcpServer: "fs" }),
			customMessage("agy-native-event", { name: "view_file", status: "completed", path: "/u/brain/1/task.md" }),
			customMessage("agy-poll-run", { name: "read_file", status: "completed", path: "/w/src/wrong-type.ts" }),
		]);

		expect([...fileOps.read].sort()).toEqual(["/w/src/card-read.ts", "/w/src/inline-read.ts"]);
		expect([...fileOps.edited].sort()).toEqual(["/w/src/card-write.ts", "/w/src/inline-edit.ts"]);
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
	const savedAgentDir = process.env.PI_CODING_AGENT_DIR;
	const savedEngine = process.env.AGY_ENGINE;
	const savedBin = process.env.AGY_BIN;

	beforeEach(() => {
		tmp = fs.mkdtempSync(path.join(os.tmpdir(), "omp-fileops-wire-"));
		process.env.PI_CODING_AGENT_DIR = path.join(tmp, "agent");
		process.env.AGY_ENGINE = "acp";
		process.env.AGY_BIN = path.join(tmp, "no-such-agy");
		__setHostForTests("omp");
		__resetRealmForTests();
	});

	afterEach(async () => {
		await __resetRealmForTests();
		__setHostForTests(undefined);
		if (savedAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = savedAgentDir;
		if (savedEngine === undefined) delete process.env.AGY_ENGINE;
		else process.env.AGY_ENGINE = savedEngine;
		if (savedBin === undefined) delete process.env.AGY_BIN;
		else process.env.AGY_BIN = savedBin;
		fs.rmSync(tmp, { recursive: true, force: true });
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

	it("records and folds inline-mode native edits end-to-end across an ACP turn and compaction", async () => {
		const prevScenario = process.env.ACP_FAKE_SCENARIO;
		const prevHome = process.env.HOME;
		const home = path.join(tmp, "home");
		fs.mkdirSync(home, { recursive: true });
		process.env.HOME = home;
		const homedirSpy = vi.spyOn(os, "homedir").mockReturnValue(home);
		saveConfig({ engine: "acp", bridgeTools: "none", approvals: { gateMode: "off", mode: "ask" } });
		const bin = path.join(tmp, "bin", "agy");
		fs.mkdirSync(path.dirname(bin), { recursive: true });
		fs.writeFileSync(bin, `#!/bin/sh\n[ "$1" = "acp" ] && exec "${process.execPath}" "${FAKE_ACP_SERVER}"\nexit 1\n`, { mode: 0o755 });
		process.env.AGY_BIN = bin;
		process.env.ACP_FAKE_SCENARIO = "tool-diff";

		const handlers = new Map<string, Array<(event: unknown, ctx: unknown) => unknown>>();
		const appended: SessionEntry[] = [];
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
				appended.push(customEntry(customType, data));
			},
			sendMessage: (msg: unknown) => {
				sentMessages.push(msg);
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
			sessionManager: { getSessionId: () => "sid-inline", getEntries: () => [] },
		};
		try {
			await bridgeExtension(pi as unknown as ExtensionAPI);
			for (const h of handlers.get("session_start") ?? []) await h({ type: "session_start" }, ctx);
			expect(streamSimple).toBeDefined();
			// Default OMP acp.nativeSteps is "inline": no display card message is sent,
			// but the lightweight non-display custom entry records the edited path.
			const msg = await streamSimple!(
				model,
				ompContext({ messages: [ompUser("create probe.txt")] }),
				{ sessionId: "sid-inline" },
			).result();
			expect(msg.stopReason).toBe("stop");
			expect(sentMessages).toEqual([]);
			const fileOps = createFileOps();
			for (const h of handlers.get("session_before_compact") ?? []) {
				await h({ type: "session_before_compact", preparation: { fileOps }, branchEntries: appended }, ctx);
			}
			expect([...fileOps.edited]).toEqual(["/w/probe.txt"]);
		} finally {
			for (const h of handlers.get("session_shutdown") ?? []) await h({}, ctx);
			homedirSpy.mockRestore();
			if (prevHome === undefined) delete process.env.HOME;
			else process.env.HOME = prevHome;
			if (prevScenario === undefined) delete process.env.ACP_FAKE_SCENARIO;
			else process.env.ACP_FAKE_SCENARIO = prevScenario;
		}
	}, 30_000);
});
