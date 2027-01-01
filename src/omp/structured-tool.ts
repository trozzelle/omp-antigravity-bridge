// OMP forced single-tool structured-output side requests (e.g. job_widget's
// `respond` tool). OMP's completeSideRequest passes a single schema tool with
// `toolChoice: { type: "tool", name }` and no sessionId. Antigravity's sealed
// isolated ACP lane has no caller-defined tools, so we instruct the sealed
// model to reply with a single JSON object matching the schema and project a
// parsed plain object back into a synthetic `toolCall` block.

import { getCurrentTools, type JsonValue, type TranscriptContext } from "@earendil-works/pi-ai";
import { isOmpHost } from "./host.ts";
import { isOmpAgentLoopCall } from "./oneshot.ts";

export interface StructuredToolSpec {
	name: string;
	description?: string;
	parameters?: unknown;
}

const MAX_INLINE_SCHEMA_BYTES = 32_768;

/** Extract the forced tool name when `toolChoice` targets one specific tool. */
export function forcedToolChoiceName(toolChoice: unknown): string | undefined {
	if (typeof toolChoice !== "object" || toolChoice === null) return undefined;
	const rec = toolChoice as { type?: unknown; name?: unknown; function?: unknown };
	if ((rec.type === "tool" || rec.type === "function") && typeof rec.name === "string" && rec.name.length > 0) {
		return rec.name;
	}
	if (rec.type === "function" && typeof rec.function === "object" && rec.function !== null) {
		const fnName = (rec.function as { name?: unknown }).name;
		if (typeof fnName === "string" && fnName.length > 0) return fnName;
	}
	return undefined;
}

function rawDeclaredTools(context: TranscriptContext): StructuredToolSpec[] {
	const fromTranscript = getCurrentTools(context.messages);
	if (fromTranscript.length > 0) {
		return fromTranscript.map((tool) => ({
			name: tool.name,
			description: tool.description,
			parameters: tool.parameters,
		}));
	}
	const raw: unknown = "tools" in context ? context.tools : undefined;
	if (!Array.isArray(raw)) return [];
	const out: StructuredToolSpec[] = [];
	for (const entry of raw) {
		if (typeof entry !== "object" || entry === null) continue;
		const rec = entry as { name?: unknown; description?: unknown; parameters?: unknown };
		if (typeof rec.name !== "string" || rec.name.length === 0) continue;
		out.push({
			name: rec.name,
			description: typeof rec.description === "string" ? rec.description : undefined,
			parameters: rec.parameters,
		});
	}
	return out;
}

/** Detect an OMP foreign side request that uses a single forced tool solely
 *  for structured JSON output (never an agent-loop turn, never multi-tool). */
export function resolveOmpStructuredTool(
	context: TranscriptContext,
	options: unknown,
	route?: { foreign?: boolean },
): StructuredToolSpec | undefined {
	if (!isOmpHost() || route?.foreign !== true || isOmpAgentLoopCall(options)) return undefined;
	if (typeof options !== "object" || options === null) return undefined;
	const forcedName = forcedToolChoiceName((options as { toolChoice?: unknown }).toolChoice);
	if (!forcedName) return undefined;
	const tools = rawDeclaredTools(context);
	if (tools.length !== 1 || tools[0]!.name !== forcedName) return undefined;
	return tools[0];
}

/** Prompt note appended to the isolated sealed turn so the model returns raw
 *  JSON matching the forced tool's schema instead of trying to call a tool. */
export function structuredToolPromptNote(tool: StructuredToolSpec): string {
	let schemaBlock = "";
	if (tool.parameters !== undefined) {
		try {
			const serialized = JSON.stringify(tool.parameters);
			if (serialized && Buffer.byteLength(serialized, "utf8") <= MAX_INLINE_SCHEMA_BYTES) {
				schemaBlock = `\nJSON Schema:\n${serialized}`;
			}
		} catch {
			/* ignore non-serializable schema */
		}
	}
	const desc = tool.description ? ` (${tool.description})` : "";
	return `[Structured output: the tool "${tool.name}"${desc} is not directly callable in this isolated turn. Reply with ONLY a single JSON object containing the exact arguments for "${tool.name}" (no markdown fences, no prose, no extra text).${schemaBlock}]`;
}

function asPlainJsonObject(value: unknown): Record<string, JsonValue> | null {
	if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
	return value as Record<string, JsonValue>;
}

function tryParseObject(text: string): Record<string, JsonValue> | null {
	try {
		return asPlainJsonObject(JSON.parse(text));
	} catch {
		return null;
	}
}

/** Scan balanced `{ ... }` slices (respecting JSON string escapes) and return
 *  the first slice that parses as a plain JSON object. */
function scanBalancedJsonObject(text: string): Record<string, JsonValue> | null {
	for (let start = text.indexOf("{"); start >= 0; start = text.indexOf("{", start + 1)) {
		let depth = 0;
		let inString = false;
		let escape = false;
		for (let i = start; i < text.length; i++) {
			const ch = text[i]!;
			if (inString) {
				if (escape) {
					escape = false;
				} else if (ch === "\\") {
					escape = true;
				} else if (ch === '"') {
					inString = false;
				}
				continue;
			}
			if (ch === '"') {
				inString = true;
			} else if (ch === "{") {
				depth += 1;
			} else if (ch === "}") {
				depth -= 1;
				if (depth === 0) {
					const parsed = tryParseObject(text.slice(start, i + 1));
					if (parsed) return parsed;
					break;
				}
			}
		}
	}
	return null;
}

/** Parse a model's isolated text reply into a plain JSON object suitable for
 *  a synthetic `ToolCall.arguments` payload, or null when unparseable. */
export function parseStructuredToolArgs(raw: string): Record<string, JsonValue> | null {
	const trimmed = raw.trim();
	if (!trimmed) return null;
	const direct = tryParseObject(trimmed);
	if (direct) return direct;
	const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
	if (fenced?.[1]) {
		const fromFence = tryParseObject(fenced[1].trim());
		if (fromFence) return fromFence;
	}
	return scanBalancedJsonObject(trimmed);
}
