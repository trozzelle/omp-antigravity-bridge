import { afterEach, describe, expect, it, vi } from "vitest";
import { registerAskAntigravityTool } from "../../src/ask-tool.js";
import { showArtifactsBrowser } from "../../src/artifacts-ui.js";
import type { AgyArtifact } from "../../src/artifacts.js";
import { showTasksBrowser } from "../../src/tasks-ui.js";
import type { AgyTask } from "../../src/tasks.js";
import { __setHostForTests } from "../../src/omp/host.js";
import { ompSettingsMenu } from "../../src/omp/pickers.js";
import { loadTextWrap, textRows } from "../../src/omp/rows.js";

interface SelectOption {
	label: string;
	description?: string;
}

const plain = (row: string): string => row.replace(/\x1b\[[0-9;]*m/g, "");

const artifact: AgyArtifact = {
	name: "plan.md",
	absolutePath: "/tmp/plan.md",
	kind: "conversation",
	mediaType: "markdown",
	bytes: 42,
	modifiedMs: Date.UTC(2026, 10, 27, 12, 0),
};

const task: AgyTask = {
	id: 7,
	logPath: "/tmp/task-7.log",
	bytes: 42,
	modifiedMs: Date.UTC(2026, 10, 27, 12, 0),
	active: true,
	livenessKnown: true,
};

afterEach(() => __setHostForTests(undefined));

function captureCustom<T>(): { ui: unknown; view: () => unknown } {
	let captured: unknown;
	const ui = {
		custom: (
			factory: (host: unknown, theme: unknown, keys: unknown, done: (value: T) => void) => unknown,
			_options?: unknown,
		) =>
			new Promise<T>((resolve) => {
				const done = (value: T) => resolve(value);
				captured = factory(
					{ requestRender() {} },
					{ fg: (_c: string, t: string) => t, bold: (t: string) => t },
					undefined,
					done,
				);
			}),
	};
	return { ui, view: () => captured };
}

describe("OMP 19.2 native browsers", () => {
	it("opens the artifact selected by its label", async () => {
		__setHostForTests("omp");
		const ui = {
			select: async (_title: string, options: SelectOption[]) => options[0]?.label,
		};
		await expect(showArtifactsBrowser(ui as never, [artifact])).resolves.toEqual({ type: "open", artifact });
	});

	it("maps the artifact browser's rescan action", async () => {
		__setHostForTests("omp");
		const ui = {
			select: async (_title: string, options: SelectOption[]) => options.at(-1)?.label,
		};
		await expect(showArtifactsBrowser(ui as never, [artifact])).resolves.toEqual({ type: "rescan" });
	});

	it("maps the task browser's rescan action", async () => {
		__setHostForTests("omp");
		const ui = {
			select: async (_title: string, options: SelectOption[]) => options.at(-1)?.label,
		};
		await expect(showTasksBrowser(ui as never, [task], true)).resolves.toEqual({ type: "rescan" });
	});

	it("keeps task descriptions and moves the lsof warning and tail hint into the subtitle", async () => {
		__setHostForTests("omp");
		let title = "";
		let options: SelectOption[] = [];
		const ui = {
			select: async (t: string, o: SelectOption[]) => {
				title = t;
				options = o;
				return undefined;
			},
		};
		await expect(showTasksBrowser(ui as never, [{ ...task, livenessKnown: false }], false)).resolves.toEqual({ type: "close" });
		expect(title.split("\n")).toEqual([
			"Antigravity tasks (1)",
			"lsof not found; liveness unknown (install lsof for ACTIVE/idle)",
			"/agy tasks tail <id> for a log",
		]);
		expect(options[0]?.description).toMatch(/^42B · last write \d\d:\d\d$/);
	});
});

describe("OMP settings menu", () => {
	it("shows each row's value in its label, which survives OMP hiding descriptions, and cycles it on enter without asking when nothing changed net", async () => {
		const shown: string[][] = [];
		const picks = [1, 1, undefined];
		const ui = {
			select: async (_title: string, options: SelectOption[], dialog: { initialIndex?: number }) => {
				shown.push(options.map((option) => option.label));
				const pick = picks.shift();
				if (shown.length > 1) expect(dialog.initialIndex).toBe(1);
				return pick === undefined ? undefined : options[pick]?.label;
			},
		};
		const changes: Array<[string, string]> = [];
		const resolved = await ompSettingsMenu(ui, {
			title: "Antigravity provider",
			subtitle: "",
			rows: [
				{ id: "engine", label: "Switch engine", currentValue: "acp" },
				{ id: "digest", label: "Context digest", currentValue: "on", values: ["on", "off"] },
			],
			onChange: (id, value) => changes.push([id, value]),
		});
		expect(resolved).toBeUndefined();
		expect(changes).toEqual([]);
		expect(shown.map((labels) => labels[1])).toEqual(["Context digest  on", "Context digest  off", "Context digest  on"]);
		expect(shown[0]?.[0]).toBe("Switch engine   acp");
	});

	it("resolves a value-less row's id", async () => {
		const ui = { select: async (_title: string, options: SelectOption[]) => options[0]?.label };
		const rows = [{ id: "engine", label: "Switch engine", currentValue: "acp" }];
		await expect(ompSettingsMenu(ui, { title: "t", subtitle: "", rows, onChange: () => {} })).resolves.toBe("engine");
	});

	/** A menu with one cycling row; `answers` are picked option labels, undefined = esc. */
	async function runMenu(answers: Array<string | undefined>) {
		const titles: string[] = [];
		const changes: Array<[string, string]> = [];
		const ui = {
			select: async (title: string, options: SelectOption[]) => {
				titles.push(title);
				const answer = answers.shift();
				return answer === undefined ? undefined : options.find((option) => option.label.startsWith(answer))?.label;
			},
		};
		const resolved = await ompSettingsMenu(ui, {
			title: "Antigravity provider",
			subtitle: "",
			rows: [
				{ id: "engine", label: "Switch engine", currentValue: "acp" },
				{ id: "turn-cap", label: "Turn time cap", currentValue: "0", values: ["0", "1", "5"] },
			],
			onChange: (id, value) => changes.push([id, value]),
		});
		return { resolved, changes, titles, unanswered: answers.length };
	}

	it("asks before saving on esc and reports only the confirmed net change", async () => {
		const run = await runMenu(["Turn time cap", undefined, "Save changes"]);
		expect(run.titles[2]).toBe("Antigravity provider: save 1 changed setting?\nTurn time cap: 0 → 1");
		expect(run.changes).toEqual([["turn-cap", "1"]]);
		expect(run.resolved).toBeUndefined();
	});

	it("discards cycled values on Discard changes", async () => {
		const run = await runMenu(["Turn time cap", undefined, "Discard changes"]);
		expect(run.changes).toEqual([]);
		expect(run.resolved).toBeUndefined();
	});

	it("returns to the menu on Keep editing or esc in the confirmation", async () => {
		const run = await runMenu(["Turn time cap", undefined, "Keep editing", undefined, undefined, "Turn time cap", "Turn time cap", undefined]);
		expect(run.changes).toEqual([]);
		expect(run.unanswered).toBe(0);
	});

	it("asks before opening a value-less row with pending changes", async () => {
		const run = await runMenu(["Turn time cap", "Switch engine", "Save changes"]);
		expect(run.changes).toEqual([["turn-cap", "1"]]);
		expect(run.resolved).toBe("engine");
	});

	it("opens a value-less row without saving on Discard changes and pluralizes multiple changes", async () => {
		const discard = await runMenu(["Turn time cap", "Switch engine", "Discard changes"]);
		expect(discard.changes).toEqual([]);
		expect(discard.resolved).toBe("engine");

		const titles: string[] = [];
		const changes: Array<[string, string]> = [];
		const answers: Array<string | undefined> = ["Turn time cap", "Context digest", undefined, "Save changes"];
		const ui = {
			select: async (title: string, options: SelectOption[]) => {
				titles.push(title);
				const answer = answers.shift();
				return answer === undefined ? undefined : options.find((o) => o.label.startsWith(answer))?.label;
			},
		};
		await ompSettingsMenu(ui, {
			title: "Antigravity provider",
			subtitle: "",
			rows: [
				{ id: "turn-cap", label: "Turn time cap", currentValue: "0", values: ["0", "1"] },
				{ id: "digest", label: "Context digest", currentValue: "on", values: ["on", "off"] },
			],
			onChange: (id, value) => changes.push([id, value]),
		});
		expect(titles.at(-1)).toBe(
			"Antigravity provider: save 2 changed settings?\nTurn time cap: 0 → 1\nContext digest: on → off",
		);
		expect(changes).toEqual([
			["turn-cap", "1"],
			["digest", "off"],
		]);
	});

	it("leaves caller-owned rows unmodified on Discard changes and terminates if the UI keeps returning undefined", async () => {
		const rows = [{ id: "turn-cap", label: "Turn time cap", currentValue: "0", values: ["0", "1", "5"] }];
		const discardAnswers: Array<string | undefined> = ["Turn time cap", undefined, "Discard changes"];
		const discardUi = {
			select: async (_title: string, options: SelectOption[]) => {
				const answer = discardAnswers.shift();
				return answer === undefined ? undefined : options.find((o) => o.label.startsWith(answer))?.label;
			},
		};
		await ompSettingsMenu(discardUi, { title: "t", subtitle: "", rows, onChange: () => {} });
		expect(rows[0]!.currentValue).toBe("0");

		// A torn-down UI returning undefined forever after an edit must not spin forever.
		let calls = 0;
		const deadUi = {
			select: async (_title: string, options: SelectOption[]) => {
				calls += 1;
				return calls === 1 ? options[0]!.label : undefined;
			},
		};
		const changes: Array<[string, string]> = [];
		const resolved = await ompSettingsMenu(deadUi, {
			title: "t",
			subtitle: "",
			rows,
			onChange: (id, value) => changes.push([id, value]),
		});
		expect(resolved).toBeUndefined();
		expect(changes).toEqual([]);
		expect(calls).toBeLessThan(20);
	});
});

describe("textRows", () => {
	it("wraps styled text to the render width", async () => {
		__setHostForTests("pi");
		await loadTextWrap();
		const rows = textRows(`\x1b[31m${"word ".repeat(20).trim()}\x1b[0m\nshort`);
		const narrow = rows.render(12);
		expect(narrow.length).toBeGreaterThan(3);
		for (const row of narrow) expect(plain(row).length).toBeLessThanOrEqual(12);
		expect(plain(narrow.join(" ")).replace(/\s+/g, " ").trim()).toBe(`${"word ".repeat(20)}short`);
		expect(rows.render(200).map(plain)).toEqual(["word ".repeat(20).trim(), "short"]);
	});
});

describe("pi overlays", () => {
	it("drives the artifact overlay's rescan action", async () => {
		__setHostForTests("pi");
		const { ui, view } = captureCustom<unknown>();
		const pending = showArtifactsBrowser(ui as never, [artifact]);
		await vi.waitFor(() => {
			if (!view()) throw new Error("overlay not captured");
		});
		(view() as { handleInput(data: string): void }).handleInput("r");
		await expect(pending).resolves.toEqual({ type: "rescan" });
	});

	it("drives the task overlay's rescan action", async () => {
		__setHostForTests("pi");
		const { ui, view } = captureCustom<unknown>();
		const pending = showTasksBrowser(ui as never, [task], true);
		await vi.waitFor(() => {
			if (!view()) throw new Error("overlay not captured");
		});
		(view() as { handleInput(data: string): void }).handleInput("r");
		await expect(pending).resolves.toEqual({ type: "rescan" });
	});
});

describe("AskAntigravity renderResult on OMP tool cards", () => {
	function captureAskTool() {
		let registered: {
			renderResult?: (
				result: { content: Array<{ type: "text"; text: string }>; details?: unknown },
				options: { expanded: boolean; isPartial: boolean; cancelled?: boolean },
				theme: { fg: (c: string, t: string) => string; bold: (t: string) => string },
				contextOrArgs?: unknown,
			) => { render(width: number): string[] };
		} | undefined;
		const pi = {
			registerTool: (def: typeof registered) => {
				registered = def;
			},
			registerCommand: () => {},
			on: () => {},
		};
		registerAskAntigravityTool(pi as never, [], () => {});
		if (!registered?.renderResult) throw new Error("AskAntigravity renderResult was not registered");
		return registered.renderResult;
	}

	const theme = { fg: (_c: string, t: string) => t, bold: (t: string) => t };

	it("renders collapsed multi-line results when OMP passes tool args instead of pi context", () => {
		const renderResult = captureAskTool();
		const longBody = Array.from({ length: 8 }, (_, i) => `line ${i + 1}`).join("\n");
		const view = renderResult(
			{
				content: [{ type: "text", text: longBody }],
				details: { exitCode: 0, model: "gemini-4-hydrogen", thinking: "medium", durationMs: 1200 },
			},
			{ expanded: false, isPartial: false },
			theme,
			{ prompt: "hello" },
		);
		const rendered = view.render(120).join("\n");
		expect(rendered).toContain("✓ AskAntigravity");
		expect(rendered).toContain("line 1");
		expect(rendered).toContain("Ctrl+O to expand");
	});

	it("renders cancelled results as stopped error cards even if isPartial or exitCode=0", () => {
		const renderResult = captureAskTool();
		const view = renderResult(
			{
				content: [{ type: "text", text: "still running..." }],
				details: { exitCode: 0, model: "gemini-4-hydrogen" },
			},
			{ expanded: false, isPartial: true, cancelled: true },
			theme,
			{ prompt: "hello" },
		);
		const rendered = view.render(120).join("\n");
		expect(rendered).toContain("✗ AskAntigravity error");
		expect(rendered).not.toContain("◉");
		expect(rendered).not.toContain("✓");
	});
});
