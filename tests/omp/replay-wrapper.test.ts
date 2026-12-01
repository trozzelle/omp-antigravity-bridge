// OMP parity for 1.17.1: OMP does not honor pi 1.x's `prepareLoadout` or
// `exposure` fields on ToolDefinition. On OMP ACP turns the display-only
// `antigravity` replay wrapper is never called, so skipping registration keeps
// it out of every model's tool list and discovery catalog.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import bridgeExtension from "../../extensions/index.js";
import { __setHostForTests } from "../../src/omp/host.js";
import { __resetRealmForTests } from "../../src/runtime.js";

describe("antigravity replay wrapper registration across hosts and engines", () => {
	let tmp: string;
	const savedHome = process.env.HOME;
	const savedAgentDir = process.env.PI_CODING_AGENT_DIR;
	const savedEngine = process.env.AGY_ENGINE;
	const savedBin = process.env.AGY_BIN;

	beforeEach(async () => {
		tmp = fs.mkdtempSync(path.join(os.tmpdir(), "omp-replay-wrapper-"));
		const home = path.join(tmp, "home");
		fs.mkdirSync(home, { recursive: true });
		process.env.HOME = home;
		vi.spyOn(os, "homedir").mockReturnValue(home);
		process.env.PI_CODING_AGENT_DIR = path.join(tmp, "agent");
		process.env.AGY_BIN = path.join(tmp, "no-such-agy");
		await __resetRealmForTests();
	});

	afterEach(async () => {
		try {
			await __resetRealmForTests();
		} finally {
			__setHostForTests(undefined);
			vi.restoreAllMocks();
			if (savedHome === undefined) delete process.env.HOME;
			else process.env.HOME = savedHome;
			if (savedAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = savedAgentDir;
			if (savedEngine === undefined) delete process.env.AGY_ENGINE;
			else process.env.AGY_ENGINE = savedEngine;
			if (savedBin === undefined) delete process.env.AGY_BIN;
			else process.env.AGY_BIN = savedBin;
			fs.rmSync(tmp, { recursive: true, force: true });
		}
	});

	async function registeredTools(host: "omp" | "pi", engine: "acp" | "stream-json"): Promise<string[]> {
		__setHostForTests(host);
		process.env.AGY_ENGINE = engine;
		const tools: string[] = [];
		const pi = {
			...(host === "omp" ? { pi: { settings: {} } } : {}),
			on: () => {},
			registerProvider: () => {},
			registerTool: (tool: { name: string }) => tools.push(tool.name),
			registerCommand: () => {},
			registerMessageRenderer: () => {},
			registerEntryRenderer: () => {},
			appendEntry: () => {},
			sendMessage: () => {},
			getAllTools: () => [],
			getActiveTools: () => [],
		};
		await bridgeExtension(pi as unknown as ExtensionAPI);
		return tools;
	}

	it("omits the antigravity replay wrapper on OMP ACP", async () => {
		const tools = await registeredTools("omp", "acp");
		expect(tools).not.toContain("antigravity");
	});

	it("keeps the antigravity replay wrapper on OMP stream-json", async () => {
		const tools = await registeredTools("omp", "stream-json");
		expect(tools).toContain("antigravity");
	});

	it("keeps the antigravity replay wrapper on pi ACP (hidden via prepareLoadout)", async () => {
		const tools = await registeredTools("pi", "acp");
		expect(tools).toContain("antigravity");
	});
});
