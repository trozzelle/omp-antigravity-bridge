// /agy tasks and /agy artifacts through the real factory with a fake host.
// They must resolve the CURRENT session's bound conversation from the session
// store, not the ACP driver snapshot: OMP's auxiliary one-shot calls (title,
// compaction) run on the same driver and leave a throwaway session in it.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import bridgeExtension from "../../extensions/index.ts";
import { __setHostForTests } from "../../src/omp/host.ts";
import { __resetRealmForTests } from "../../src/runtime.ts";
import { warnToastText } from "../../src/warn-toast.ts";

const BOUND = "bound-conversation";
const SESSION_ID = "session-under-test";

let root: string;
const saved = { agentDir: process.env.PI_CODING_AGENT_DIR, agyBin: process.env.AGY_BIN };

beforeEach(() => {
	root = fs.mkdtempSync(path.join(os.tmpdir(), "omp-agy-commands-"));
	process.env.PI_CODING_AGENT_DIR = path.join(root, "agent");
	process.env.AGY_BIN = path.join(root, "no-such-agy");
	// Bun reads HOME once at startup; mock the call the brain-dir lookup makes.
	vi.spyOn(os, "homedir").mockReturnValue(path.join(root, "home"));
	fs.mkdirSync(path.join(root, "agent", "antigravity-bridge"), { recursive: true });
	fs.writeFileSync(path.join(root, "agent", "antigravity-bridge", "config.json"), JSON.stringify({ engine: "acp" }));
	__setHostForTests(undefined);
	// The realm shares one session store across factory calls in this process.
	__resetRealmForTests();
});

afterEach(() => {
	__setHostForTests(undefined);
	vi.restoreAllMocks();
	for (const [name, value] of [
		["PI_CODING_AGENT_DIR", saved.agentDir],
		["AGY_BIN", saved.agyBin],
	] as const) {
		if (value === undefined) delete process.env[name];
		else process.env[name] = value;
	}
	fs.rmSync(root, { recursive: true, force: true });
});

/** The session store binds this session's engine-scoped key to BOUND. */
function bindSession(): void {
	fs.writeFileSync(
		path.join(root, "agent", "antigravity-bridge", "sessions.json"),
		JSON.stringify({ [`sid:${SESSION_ID}@acp`]: { conversationId: BOUND, lastStepIdx: 3 } }),
	);
}

function writeTaskLog(id: number, body: string): void {
	const dir = path.join(root, "home", ".gemini", "antigravity-cli", "brain", BOUND, ".system_generated", "tasks");
	fs.mkdirSync(dir, { recursive: true });
	fs.writeFileSync(path.join(dir, `task-${id}.log`), body);
}

type CommandHandler = (args: string, ctx: unknown) => Promise<void>;

/** Real factory on a recording fake; returns the registered /agy handler. */
async function loadAgyCommand(): Promise<CommandHandler> {
	let handler: CommandHandler | undefined;
	const fake = {
		pi: { settings: {} },
		on: () => {},
		registerProvider: () => {},
		registerTool: () => {},
		registerCommand: (name: string, def: { handler: CommandHandler }) => {
			if (name === "agy") handler = def.handler;
		},
		registerMessageRenderer: () => {},
		appendEntry: () => {},
		sendMessage: () => {},
		getCommands: () => [],
		getAllTools: () => [],
		getActiveTools: () => [],
	};
	// Hand-built fake of the ExtensionAPI surface the factory touches at load.
	await bridgeExtension(fake as unknown as ExtensionAPI);
	if (!handler) throw new Error("/agy was not registered");
	return handler;
}

function commandCtx(notes: Array<{ message: string; level: string }>, withUi: boolean) {
	return {
		mode: "print",
		hasUI: withUi,
		cwd: root,
		...(withUi ? { ui: { notify: (message: string, level: string) => notes.push({ message, level }) } } : {}),
		sessionManager: { getSessionId: () => SESSION_ID, getEntries: () => [] },
	};
}

describe("/agy tasks and /agy artifacts conversation resolution", () => {
	it("/agy tasks lists the session's bound conversation even when the driver holds none", async () => {
		bindSession();
		writeTaskLog(67, "line one\n");
		const log = vi.spyOn(console, "log").mockImplementation(() => {});
		const agy = await loadAgyCommand();
		await agy("tasks", commandCtx([], false));
		expect(log).toHaveBeenCalledTimes(1);
		expect(String(log.mock.calls[0]?.[0])).toMatch(/antigravity tasks \(1\):\n#67 /);
	});

	it("/agy artifacts lists the session's bound conversation even when the driver holds none", async () => {
		bindSession();
		const dir = path.join(root, "home", ".gemini", "antigravity-cli", "brain", BOUND);
		fs.mkdirSync(dir, { recursive: true });
		fs.writeFileSync(path.join(dir, "plan.md"), "# plan\n");
		const log = vi.spyOn(console, "log").mockImplementation(() => {});
		const agy = await loadAgyCommand();
		await agy("artifacts", commandCtx([], false));
		expect(log).toHaveBeenCalledTimes(1);
		expect(String(log.mock.calls[0]?.[0])).toMatch(/antigravity artifacts \(1\):\n0 {2}plan\.md /);
	});

	it("with no binding and no driver conversation both commands say nothing is bound yet", async () => {
		const notes: Array<{ message: string; level: string }> = [];
		const agy = await loadAgyCommand();
		await agy("tasks", commandCtx(notes, true));
		await agy("artifacts", commandCtx(notes, true));
		expect(notes).toEqual([
			{ message: "no Antigravity conversation bound yet; run a turn first.", level: "warning" },
			{ message: "no Antigravity conversation bound yet; run a turn first.", level: "warning" },
		]);
	});
});

describe("/agy settings on OMP 19.2", () => {
	/** Runs /agy settings on the native selector; `answers` are option-label
	 *  prefixes in order, undefined = esc. */
	async function runSettings(answers: Array<string | undefined>) {
		const notes: Array<{ message: string; level: string }> = [];
		const selections: Array<Array<{ label: string; description?: string }>> = [];
		const initialIndices: Array<number | undefined> = [];
		const ui = {
			notify: (message: string, level: string) => notes.push({ message, level }),
			select: async (
				_title: string,
				options: Array<{ label: string; description?: string }>,
				dialogOptions?: { initialIndex?: number },
			) => {
				selections.push(options);
				initialIndices.push(dialogOptions?.initialIndex);
				const prefix = answers.shift();
				return prefix === undefined
					? undefined
					: options.find(option => option.label === prefix || option.label.startsWith(`${prefix} `))?.label;
			},
		};
		const agy = await loadAgyCommand();
		await agy("", {
			mode: "tui",
			hasUI: true,
			cwd: root,
			ui,
			sessionManager: { getSessionId: () => SESSION_ID, getEntries: () => [] },
		});
		const savedConfig = JSON.parse(fs.readFileSync(path.join(root, "agent", "antigravity-bridge", "config.json"), "utf8"));
		return { notes, selections, initialIndices, savedConfig };
	}

	const digestIndex = (labels: Array<{ label: string }> | undefined) =>
		labels?.findIndex(option => option.label.startsWith("Context digest ")) ?? -1;

	it("cycles a setting with the native selector, reopens on that row and saves it once confirmed", async () => {
		const { notes, selections, initialIndices, savedConfig } = await runSettings(["Context digest", undefined, "Save changes"]);
		expect(selections).toHaveLength(3);
		expect(selections[0]?.[digestIndex(selections[0])]?.label).toMatch(/^Context digest +on$/);
		expect(selections[1]?.[digestIndex(selections[1])]?.label).toMatch(/^Context digest +off$/);
		expect(initialIndices.slice(0, 2)).toEqual([0, digestIndex(selections[1])]);
		expect(savedConfig.digest).toBe(false);
		expect(notes.some(note => note.message === "Saved: digest=off")).toBe(true);
	});

	it("leaves config.json untouched when the cycled values are discarded", async () => {
		const { notes, savedConfig } = await runSettings(["Turn time cap", undefined, "Discard changes"]);
		expect(savedConfig).toEqual({ engine: "acp" });
		expect(notes.some(note => note.message.startsWith("Saved:"))).toBe(false);
	});

	it("exposes Inactivity stall cap in /agy settings and saves confirmed changes", async () => {
		const { notes, savedConfig } = await runSettings(["Inactivity stall cap", undefined, "Save changes"]);
		expect(savedConfig.inactivityTimeoutMin).toBe(15);
		expect(notes.some(note => note.message === "Saved: inactivity cap=15m")).toBe(true);
	});

	it("does not expose ACP lean agent in /agy settings (config/env opt-in only)", async () => {
		const agy = await loadAgyCommand();
		let labels: string[] = [];
		const ctx = {
			mode: "tui",
			hasUI: true,
			cwd: root,
			ui: {
				notify: () => {},
				select: async (_title: string, options: Array<{ label: string }>) => {
					labels = options.map((o) => o.label);
					return undefined;
				},
			},
			sessionManager: { getSessionId: () => SESSION_ID, getEntries: () => [] },
		};
		await agy("", ctx);
		expect(labels.some((label) => /lean/i.test(label))).toBe(false);
	});

	it("points to an OMP restart for changes that /reload cannot apply", async () => {
		const agy = await loadAgyCommand();
		for (const command of ["engine stream-json", "ask off", "web on", "bridge all"]) {
			const notes: Array<{ message: string; level: string }> = [];
			await agy(command, commandCtx(notes, true));
			expect(notes[0]?.message).toMatch(/restart OMP/i);
			expect(notes[0]?.message).not.toContain("/reload");
		}
	});

	it("supports /agy inactivity <1-1440|off> subcommand", async () => {
		const notes: Array<{ message: string; level: string }> = [];
		const agy = await loadAgyCommand();
		const ctx = {
			mode: "tui",
			hasUI: true,
			cwd: root,
			ui: { notify: (message: string, level: string) => notes.push({ message, level }) },
			sessionManager: { getSessionId: () => SESSION_ID, getEntries: () => [] },
		};
		await agy("inactivity", ctx);
		expect(notes.at(-1)?.message).toContain("Inactivity stall cap: 10m");
		expect(notes.at(-1)?.message).toContain("Default: 10m.");

		await agy("inactivity 15", ctx);
		expect(JSON.parse(fs.readFileSync(path.join(root, "agent", "antigravity-bridge", "config.json"), "utf8")).inactivityTimeoutMin).toBe(15);
		expect(notes.at(-1)?.message).toContain("15m");

		await agy("inactivity off", ctx);
		expect(JSON.parse(fs.readFileSync(path.join(root, "agent", "antigravity-bridge", "config.json"), "utf8")).inactivityTimeoutMin).toBe(0);
		expect(notes.at(-1)?.message).toContain("disabled");

		await agy("inactivity nope", ctx);
		expect(notes.at(-1)?.level).toBe("error");
		expect(JSON.parse(fs.readFileSync(path.join(root, "agent", "antigravity-bridge", "config.json"), "utf8")).inactivityTimeoutMin).toBe(0);
	});

	it("keeps actionable history and message budget warnings alongside the shared driver toasts", () => {
		expect(warnToastText("acp-message-over-budget", { bytes: 161000, budget: 160000 })).toMatch(/161000.*160000.*no context summary/);
		expect(warnToastText("sync-budget-fallback")).toContain("digest handoff until the session is compacted");
	});
});

describe("/agy tasks tail", () => {
	it("/agy tasks tail <id> prints that task's log tail", async () => {
		bindSession();
		writeTaskLog(67, "first\nlast line of task 67\n");
		const notes: Array<{ message: string; level: string }> = [];
		const agy = await loadAgyCommand();
		await agy("tasks tail 67", commandCtx(notes, true));
		expect(notes).toEqual([{ message: "task #67 tail:\nfirst\nlast line of task 67\n", level: "info" }]);
	});

	it("/agy tasks tail <id> reports an id the conversation does not have", async () => {
		bindSession();
		writeTaskLog(67, "x\n");
		const notes: Array<{ message: string; level: string }> = [];
		const agy = await loadAgyCommand();
		await agy("tasks tail 3", commandCtx(notes, true));
		expect(notes).toEqual([{ message: "no task #3 in this conversation. /agy tasks lists them.", level: "warning" }]);
	});

	it("/agy tasks tail without a numeric id prints the usage", async () => {
		bindSession();
		const notes: Array<{ message: string; level: string }> = [];
		const agy = await loadAgyCommand();
		await agy("tasks tail", commandCtx(notes, true));
		expect(notes).toEqual([{ message: "usage: /agy tasks tail <id>. /agy tasks lists them.", level: "warning" }]);
	});

	it("/agy tasks tail resolves the @lean session key when acp.leanAgentOptIn is on", async () => {
		fs.writeFileSync(
			path.join(root, "agent", "antigravity-bridge", "config.json"),
			JSON.stringify({ engine: "acp", acp: { leanAgentOptIn: true } }),
		);
		fs.writeFileSync(
			path.join(root, "agent", "antigravity-bridge", "sessions.json"),
			JSON.stringify({ [`sid:${SESSION_ID}@acp@lean`]: { conversationId: BOUND, lastStepIdx: 3 } }),
		);
		writeTaskLog(12, "lean task output\n");
		const notes: Array<{ message: string; level: string }> = [];
		const agy = await loadAgyCommand();
		await agy("tasks tail 12", commandCtx(notes, true));
		expect(notes).toEqual([{ message: "task #12 tail:\nlean task output\n", level: "info" }]);
	});
});

describe("/agy model copy and picker values", () => {
	it("/agy model usage omits retired flash/pro/gemini aliases", async () => {
		const notes: Array<{ message: string; level: string }> = [];
		const agy = await loadAgyCommand();
		await agy("model", commandCtx(notes, true));
		expect(notes).toHaveLength(1);
		expect(notes[0]!.message).toContain("/agy model <slug>");
		expect(notes[0]!.message).not.toContain("flash|pro|gemini");
	});

	it("/agy settings picker cycles AskAntigravity model through discovered slugs without retired aliases", async () => {
		const notes: Array<{ message: string; level: string }> = [];
		const agy = await loadAgyCommand();
		const seenValues: string[] = [];
		let step = 0;
		const ctx = {
			...commandCtx(notes, true),
			mode: "tui",
			ui: {
				notify: (message: string, level = "info") => notes.push({ message, level }),
				select: async (_title: string, options: Array<{ label: string; description?: string }>) => {
					const modelOpt = options.find((o) => o.label.startsWith("AskAntigravity model"));
					if (!modelOpt) return "Discard changes";
					const val = modelOpt.label.replace(/^AskAntigravity model\s+/, "").trim();
					seenValues.push(val);
					step += 1;
					// Cycle 4 times then close.
					return step <= 4 ? modelOpt.label : undefined;
				},
			},
		};
		await agy("", ctx);
		expect(seenValues.length).toBeGreaterThanOrEqual(3);
		expect(seenValues).toContain("gemini-helium");
		for (const retired of ["flash", "pro", "gemini"]) {
			expect(seenValues).not.toContain(retired);
		}
	});
});
