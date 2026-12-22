import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	READ_ONLY_ANNOTATIONS,
	bridgeCatalogSplit,
	bridgedPiTools,
	formatBridgeToolInfo,
	parseBridgeCallRequest,
	partitionBridgeTools,
	serializeToolSchema,
	type BridgeToolInfo,
} from "../../src/bridge-catalog.js";
import { __setHostForTests } from "../../src/omp/host.js";
import { unclassifiedOmpBuiltins } from "../../src/omp/tool-catalog.js";
import { toPlainJsonSchema } from "../../src/omp/tool-schema.js";
import { DELEGATION_ESCALATE_MS, ESCALATE_AFTER_MS, defaultEscalateAfterMs } from "../../src/provider.js";

const FALLBACK = { type: "object", properties: {}, additionalProperties: true };

/** OMP tool parameters: a callable omptype schema whose JSON form exists only
 *  behind toJsonSchema() (JSON.stringify of the function yields undefined). */
function ompSchema(toJsonSchema: (options?: { io?: "input" | "output" }) => Record<string, unknown>): object {
	const schema = (value: unknown): unknown => value;
	return Object.assign(schema, { toJsonSchema });
}

const names = (tools: readonly BridgeToolInfo[]): string[] => tools.map((tool) => tool.name);

afterEach(() => __setHostForTests(undefined));

describe("OMP tool schemas reach agy", () => {
	beforeEach(() => __setHostForTests("omp"));

	const secretSchema = {
		type: "object",
		properties: { zq_token: { type: "string", description: "Must be ZEBRA." } },
		required: ["zq_token"],
	};

	it("serializes a callable OMP schema instead of the empty fallback", () => {
		expect(serializeToolSchema(ompSchema(() => secretSchema))).toEqual(secretSchema);
	});

	it("shows real parameter names in bridge_tool_info", () => {
		const tools: BridgeToolInfo[] = [
			{ name: "secret_probe", description: "Needs a token.", parameters: ompSchema(() => secretSchema) },
		];
		const text = formatBridgeToolInfo(tools, ["secret_probe"]).content[0].text;
		expect(text).toContain('"zq_token"');
		expect(text).toContain('"required"');
	});

	it("describes what the tool accepts, not what a transformed field becomes", () => {
		const morph = ompSchema((options) => ({
			type: "object",
			properties: { when: options?.io === "input" ? { type: "string" } : { type: "number" } },
		}));
		expect(serializeToolSchema(morph)).toEqual({ type: "object", properties: { when: { type: "string" } } });
	});

	it("falls back to the permissive schema when toJsonSchema throws", () => {
		const broken = ompSchema(() => {
			throw new TypeError("Cannot convert a symbol to a string");
		});
		expect(serializeToolSchema(broken)).toEqual(FALLBACK);
	});
});

describe("plain schemas (pi TypeBox / raw JSON)", () => {
	beforeEach(() => __setHostForTests("pi"));

	it("pass through toPlainJsonSchema untouched", () => {
		const plain = { type: "object", properties: { q: { type: "string" } } };
		expect(toPlainJsonSchema(plain)).toBe(plain);
		expect(serializeToolSchema(plain)).toEqual(plain);
	});
});

describe("OMP bridge catalog selection", () => {
	beforeEach(() => __setHostForTests("omp"));

	const ompTools: BridgeToolInfo[] = [
		{ name: "echo_probe", sourceInfo: { source: "extension", path: "/w/probe.ts" } },
		{
			name: "mcp__github_search_issues",
			sourceInfo: { source: "mcp", path: "<mcp:mcp__github_search_issues>" },
			mcpServerName: "github",
		},
		{
			name: "files_read",
			sourceInfo: { source: "extension", path: "/home/u/.omp/plugins/node_modules/pi-mcp-adapter/index.ts" },
		},
		{ name: "resolve", sourceInfo: { source: "extension", path: "<extension:resolve>" } },
		{ name: "propose", sourceInfo: { source: "extension", path: "<extension:propose>" } },
		{ name: "run_experiment", sourceInfo: { source: "extension", path: "<extension:run_experiment>" } },
		// A `.omp/tools` custom tool: synthetic path, but a user tool.
		{ name: "deploy_preview", sourceInfo: { source: "extension", path: "<extension:deploy_preview>" } },
		{ name: "read", sourceInfo: { source: "builtin", path: "<builtin:read>" } },
		{ name: "glob", sourceInfo: { source: "builtin", path: "<builtin:glob>" } },
	];
	const active = names(ompTools);

	it("mcp mode bridges OMP-native MCP tools and legacy pi-mcp-adapter tools", () => {
		expect(names(bridgedPiTools(ompTools, active, "mcp", new Set(), "stream-json"))).toEqual([
			"mcp__github_search_issues",
			"files_read",
		]);
		expect(names(bridgedPiTools(ompTools, active, "mcp", new Set(), "acp"))).toEqual([
			"mcp__github_search_issues",
			"files_read",
		]);
	});

	it("all mode never bridges OMP session-control tools but keeps user custom tools", () => {
		expect(names(bridgedPiTools(ompTools, active, "all", new Set(), "stream-json"))).toEqual([
			"echo_probe",
			"mcp__github_search_issues",
			"files_read",
			"deploy_preview",
		]);
		// ACP declares active default builtins (including OMP's glob) directly.
		const acpAuthorized = bridgedPiTools(ompTools, active, "all", new Set(), "acp");
		expect(names(acpAuthorized)).toEqual([
			"echo_probe",
			"mcp__github_search_issues",
			"files_read",
			"deploy_preview",
			"read",
			"glob",
		]);
		const { direct, proxied } = partitionBridgeTools(acpAuthorized);
		expect(names(direct)).toEqual(["read", "glob"]);
		expect(names(proxied)).toEqual(["echo_probe", "mcp__github_search_issues", "files_read", "deploy_preview"]);
	});

	it("still bridges a file-backed extension tool that happens to be named resolve", () => {
		const own: BridgeToolInfo[] = [{ name: "resolve", sourceInfo: { source: "extension", path: "/w/my-ext.ts" } }];
		expect(names(bridgedPiTools(own, ["resolve"], "all", new Set(), "acp"))).toEqual(["resolve"]);
	});

	it("refuses a bridge_call_tool dispatch of a harness tool", () => {
		const authorized = bridgedPiTools(ompTools, active, "all", new Set(), "acp");
		const res = parseBridgeCallRequest({ name: "resolve", arguments_json: '{"reason":"ship it"}' }, authorized);
		expect(res.ok).toBe(false);
	});

	it("keeps glob out of codemode mode and respects active/hidden filters on OMP ACP", () => {
		expect(names(bridgedPiTools(ompTools, active, "codemode", new Set(), "acp"))).not.toContain("glob");
		expect(names(bridgedPiTools(ompTools, active, "all", new Set(["glob"]), "acp"))).not.toContain("glob");
		expect(names(bridgedPiTools(ompTools, active.filter((n) => n !== "glob"), "all", new Set(), "acp"))).not.toContain("glob");
	});

	it("proxies OMP builtins without an agy twin on both engines, never transcript-control ones", () => {
		const builtins: BridgeToolInfo[] = ["read", "glob", "ask", "task", "todo", "lsp", "yield", "context_notes", "checkpoint", "rewind", "new_context", "resolve", "report_issue"]
			.map((name) => ({ name, sourceInfo: { source: "builtin", path: `<builtin:${name}>` } }));
		const all = names(builtins);
		const piSide = ["ask", "task", "todo", "lsp", "yield", "context_notes"];
		const acp = bridgedPiTools(builtins, all, "all", new Set(), "acp");
		expect(names(acp)).toEqual(["read", "glob", ...piSide]);
		expect(names(partitionBridgeTools(acp).proxied)).toEqual(piSide);
		expect(names(bridgedPiTools(builtins, all, "all", new Set(), "stream-json"))).toEqual(piSide);
		expect(names(bridgedPiTools(builtins, all, "codemode", new Set(), "acp"))).toEqual(piSide);
		expect(names(bridgedPiTools(builtins, all, "mcp", new Set(), "acp"))).toEqual([]);
		expect(names(bridgedPiTools(builtins, ["read", "ask", "todo"], "all", new Set(["todo"]), "acp"))).toEqual(["read", "ask"]);
		expect(parseBridgeCallRequest({ name: "rewind", arguments_json: "{}" }, acp).ok).toBe(false);
		// OMP 19.4 reports the harness tools as builtins: still never bridged.
		expect(parseBridgeCallRequest({ name: "resolve", arguments_json: "{}" }, acp).ok).toBe(false);
	});

	it("keeps a builtin harness tool out whatever path OMP reports for it", () => {
		const reshaped: BridgeToolInfo[] = ["resolve", "propose", "report_issue"].map((name) => ({ name, sourceInfo: { source: "builtin", path: `builtin:${name}` } }));
		expect(bridgedPiTools(reshaped, names(reshaped), "all", new Set(), "acp")).toEqual([]);
	});

	it("names the OMP builtins the catalog has not classified", () => {
		expect(unclassifiedOmpBuiltins(["read", "glob", "task", "yield", "checkpoint", "resolve", "init_experiment", "browser"])).toEqual(["browser"]);
		// omp 19.4.1's full builtin list, settings-gated tools included.
		expect(unclassifiedOmpBuiltins(["ast_grep", "github", "gitlab", "security_scan", "retain", "recall", "reflect", "learn", "manage_skill", "think", "goal"])).toEqual([]);
	});
});

describe("pi catalog selection is unchanged", () => {
	beforeEach(() => __setHostForTests("pi"));

	it("mcp mode matches only the pi-mcp-adapter source and ACP does not bridge a glob builtin", () => {
		const piTools: BridgeToolInfo[] = [
			{ name: "mcp:files", sourceInfo: { source: "pi-mcp-adapter" } },
			{ name: "odd", sourceInfo: { source: "mcp" }, mcpServerName: "x" },
			{ name: "resolve", sourceInfo: { source: "extension", path: "<extension:resolve>" } },
			{ name: "glob", sourceInfo: { source: "builtin", path: "builtin:glob" } },
		];
		expect(names(bridgedPiTools(piTools, names(piTools), "mcp", new Set(), "stream-json"))).toEqual(["mcp:files"]);
		expect(names(bridgedPiTools(piTools, names(piTools), "all", new Set(), "stream-json"))).toEqual(["mcp:files", "odd", "resolve"]);
		expect(names(bridgedPiTools(piTools, names(piTools), "all", new Set(), "acp"))).toEqual(["mcp:files", "odd", "resolve"]);
		// An extension tool named "glob" under pi stays proxied, never promoted to direct.
		const extGlob: BridgeToolInfo[] = [{ name: "glob", sourceInfo: { source: "extension", path: "/w/glob.ts" } }];
		const { direct, proxied } = partitionBridgeTools(extGlob);
		expect(names(direct)).toEqual([]);
		expect(names(proxied)).toEqual(["glob"]);
	});

	it("keeps pi core builtins outside the default set unbridged", () => {
		const ask: BridgeToolInfo[] = [{ name: "ask", sourceInfo: { source: "builtin", path: "builtin:ask" } }];
		expect(names(bridgedPiTools(ask, ["ask"], "all", new Set(), "acp"))).toEqual([]);
		expect(names(bridgedPiTools(ask, ["ask"], "all", new Set(), "stream-json"))).toEqual([]);
	});
});

describe("bridged subagent calls", () => {
	it("give OMP's task tool the delegation window, and leave pi's task names alone", () => {
		__setHostForTests("omp");
		expect(defaultEscalateAfterMs("task")).toBe(DELEGATION_ESCALATE_MS);
		expect(defaultEscalateAfterMs("task", [], 90_000)).toBe(90_000);
		expect(defaultEscalateAfterMs("todo")).toBe(ESCALATE_AFTER_MS);
		__setHostForTests("pi");
		expect(defaultEscalateAfterMs("task")).toBe(ESCALATE_AFTER_MS);
	});
});

describe("OMP read-only builtin MCP annotations", () => {
	it("annotates strictly verified OMP read-only builtins and leaves mutating or spoofed tools unannotated", () => {
		__setHostForTests("omp");
		const tools: BridgeToolInfo[] = [
			{ name: "read", sourceInfo: { source: "builtin", path: "<builtin:read>" } },
			{ name: "grep", sourceInfo: { source: "builtin", path: "<builtin:grep>" } },
			{ name: "find", sourceInfo: { source: "builtin", path: "<builtin:find>" } },
			{ name: "glob", sourceInfo: { source: "builtin", path: "<builtin:glob>" } },
			{ name: "bash", sourceInfo: { source: "builtin", path: "<builtin:bash>" } },
			{ name: "write", sourceInfo: { source: "builtin", path: "<builtin:write>" } },
			{ name: "edit", sourceInfo: { source: "builtin", path: "<builtin:edit>" } },
			{ name: "read", sourceInfo: { source: "extension", path: "/w/fake-read.ts" } },
			{ name: "glob", sourceInfo: { source: "builtin", path: "/w/spoofed-glob.ts" } },
		];
		const { directDefs } = bridgeCatalogSplit(tools, { mode: "all", lean: false });
		const byKey = new Map(directDefs.map((def, i) => [`${def.name}#${i}`, def]));
		expect(directDefs.filter((d) => d.annotations === READ_ONLY_ANNOTATIONS).map((d) => d.name)).toEqual([
			"find",
			"glob",
			"grep",
			"read",
		]);
		expect(directDefs.filter((d) => d.annotations !== undefined).map((d) => d.name)).toEqual([
			"find",
			"glob",
			"grep",
			"read",
		]);
		expect(byKey.size).toBe(directDefs.length);
	});

	it("does not annotate angle-bracket OMP paths or glob under pi", () => {
		__setHostForTests("pi");
		const tools: BridgeToolInfo[] = [
			{ name: "read", sourceInfo: { source: "builtin", path: "<builtin:read>" } },
			{ name: "glob", sourceInfo: { source: "builtin", path: "<builtin:glob>" } },
		];
		const { directDefs } = bridgeCatalogSplit(tools, { mode: "all", lean: false });
		expect(directDefs.every((d) => d.annotations === undefined)).toBe(true);
	});
});
