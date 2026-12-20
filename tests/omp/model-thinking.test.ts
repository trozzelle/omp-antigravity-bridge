// OMP ignores pi's thinkingLevelMap on registered provider models and falls
// back to ["minimal", "low", "medium", "high"] unless canonical `thinking`
// metadata is supplied, which silently drops xhigh and advertises minimal.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import bridgeExtension from "../../extensions/index.js";
import { FALLBACK_MODELS, type AgyEffort } from "../../src/models.js";
import { ompModelThinking } from "../../src/omp/extension.js";
import { __setHostForTests } from "../../src/omp/host.js";
import { __resetRealmForTests } from "../../src/runtime.js";

describe("ompModelThinking", () => {
	afterEach(() => __setHostForTests(undefined));

	it("returns canonical effort thinking metadata on OMP hosts", () => {
		__setHostForTests("omp");
		const efforts: AgyEffort[] = ["low", "medium", "high", "xhigh"];
		const out = ompModelThinking(efforts);
		expect(out).toEqual({
			thinking: {
				mode: "effort",
				efforts: ["low", "medium", "high", "xhigh"],
				requiresEffort: true,
			},
		});
		efforts.pop();
		expect(out.thinking?.efforts).toEqual(["low", "medium", "high", "xhigh"]);
	});

	it("omits thinking metadata for fixed-slug models or empty effort lists", () => {
		__setHostForTests("omp");
		expect(ompModelThinking(undefined)).toEqual({});
		expect(ompModelThinking([])).toEqual({});
	});

	it("is a no-op under pi", () => {
		__setHostForTests("pi");
		expect(ompModelThinking(["low", "medium", "high", "xhigh"])).toEqual({});
	});
});

describe("provider model registration thinking metadata across hosts", () => {
	let tmp: string;
	const savedHome = process.env.HOME;
	const savedAgentDir = process.env.PI_CODING_AGENT_DIR;
	const savedEngine = process.env.AGY_ENGINE;
	const savedBin = process.env.AGY_BIN;
	const savedDebug = process.env.AGY_DEBUG;

	beforeEach(async () => {
		tmp = fs.mkdtempSync(path.join(os.tmpdir(), "omp-model-thinking-"));
		const home = path.join(tmp, "home");
		fs.mkdirSync(home, { recursive: true });
		process.env.HOME = home;
		vi.spyOn(os, "homedir").mockReturnValue(home);
		process.env.PI_CODING_AGENT_DIR = path.join(tmp, "agent");
		process.env.AGY_BIN = path.join(tmp, "no-such-agy");
		process.env.AGY_ENGINE = "acp";
		delete process.env.AGY_DEBUG;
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
			if (savedDebug === undefined) delete process.env.AGY_DEBUG;
			else process.env.AGY_DEBUG = savedDebug;
			fs.rmSync(tmp, { recursive: true, force: true });
		}
	});

	async function registeredModels(host: "omp" | "pi"): Promise<Array<Record<string, unknown>>> {
		__setHostForTests(host);
		let models: Array<Record<string, unknown>> = [];
		const pi = {
			...(host === "omp" ? { pi: { settings: {} } } : {}),
			on: () => {},
			registerProvider: (name: string, config: { models?: Array<Record<string, unknown>> }) => {
				if (name === "antigravity" && config.models) models = config.models;
			},
			registerTool: () => {},
			registerCommand: () => {},
			registerMessageRenderer: () => {},
			getAllTools: () => [],
			getActiveTools: () => [],
			getCommands: () => [],
			appendEntry: () => {},
			sendMessage: () => {},
		} as unknown as ExtensionAPI;
		await bridgeExtension(pi);
		return models;
	}

	it("registers exact per-model OMP thinking metadata including xhigh on OMP", async () => {
		const models = await registeredModels("omp");
		expect(models.length).toBe(FALLBACK_MODELS.length);
		for (const entry of FALLBACK_MODELS) {
			const model = models.find((m) => m.id === entry.id);
			expect(model).toBeDefined();
			if (entry.efforts && entry.efforts.length > 0) {
				expect(model?.reasoning).toBe(true);
				expect(model?.thinking).toEqual({
					mode: "effort",
					efforts: entry.efforts,
					requiresEffort: true,
				});
			} else {
				expect(model?.reasoning).toBe(false);
				expect("thinking" in (model ?? {})).toBe(false);
			}
		}
	});

	it("leaves registered models free of OMP thinking metadata on pi", async () => {
		const models = await registeredModels("pi");
		expect(models.length).toBe(FALLBACK_MODELS.length);
		for (const model of models) {
			expect("thinking" in model).toBe(false);
		}
		const hydrogen = models.find((m) => m.id === "gemini-4-hydrogen");
		expect(hydrogen?.thinkingLevelMap).toEqual({ off: null, minimal: null, xhigh: "xhigh" });
	});
});
