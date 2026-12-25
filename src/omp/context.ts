// OMP context normalization. OMP hands providers `context.systemPrompt:
// string[]` and `context.tools` instead of pi's leading system message, and
// maps custom/extension messages to role `developer` where pi uses `user`.
// The provider reads its context through these helpers; under pi every
// helper returns exactly what the upstream code read before.

import { getCurrentSystemPrompt, getCurrentTools, type TranscriptContext } from "@earendil-works/pi-ai";
import { isOmpHost } from "./host.js";
import { ompLabelPeerMessage } from "./peer-messages.js";

/** Replaces OMP's "MUST read skill://<name>" line: agy loads skills through
 *  the bridge's activate_skill tool, not OMP's internal URLs. */
export const OMP_SKILLS_INTRO =
	"Skills: when a skill below matches the task, call the `activate_skill` tool with its name first; it returns the skill's instructions.";

/** "user" always; "developer" too under OMP (custom messages, hook
 *  messages, background wakes). */
export function isUserLikeRole(role: unknown): boolean {
	return role === "user" || (role === "developer" && isOmpHost());
}

/** Leading line of OMP's snapcompact archive: the user's own earlier prompts
 *  and tool output, not a template with a wrapper to strip. */
const OMP_SNAPCOMPACT_PREFIX = "Resume prior conversation. Earlier turns archived under HISTORY below";

/** Leading lines of OMP's compaction and handoff summary messages: the
 *  summary template (soft, remote, smolscan and other summarizing methods),
 *  the handoff template, and the snapcompact archive. Branch summaries are
 *  not compactions; see OMP_BRANCH_SUMMARY_PREFIX. */
export const OMP_COMPACTION_PREFIXES: readonly string[] = [
	"Prior model work/tool state available.",
	"Context replaced. The <handoff>",
	OMP_SNAPCOMPACT_PREFIX,
];

/** Leading line of OMP's branch-return summary message. */
export const OMP_BRANCH_SUMMARY_PREFIX = "Branch-return summary:";

const LEADING_SYSTEM_REMINDER = /^\s*<system-reminder>[\s\S]*?<\/system-reminder>\s*/;

/** The text without the `<system-reminder>` blocks OMP puts in front of the
 *  first user message ("Today: …; current working directory: …"; seen on
 *  OMP 19.5.1).
 *  After a compaction that message is the summary, so its text no longer
 *  starts with the summary template. Unchanged under pi. */
export function stripOmpSystemReminders(text: string): string {
	if (!isOmpHost()) return text;
	let rest = text;
	for (let match = LEADING_SYSTEM_REMINDER.exec(rest); match; match = LEADING_SYSTEM_REMINDER.exec(rest)) {
		rest = rest.slice(match[0].length);
	}
	return rest;
}

/** True for the text of an OMP snapcompact archive. Its body is archived
 *  history that may contain `<summary>` or `<handoff>` markup of its own, so
 *  no template wrapper is stripped from it. */
export function isOmpSnapcompactSummary(text: string): boolean {
	return isOmpHost() && stripOmpSystemReminders(text).trimStart().startsWith(OMP_SNAPCOMPACT_PREFIX);
}

/** The rollover summary is a fixed instruction. The actual notebook travels in a separate developer message. */
export function isOmpNotebook(role: unknown, text: string): boolean {
	return role === "developer" && isOmpHost() && text.trimStart().startsWith("<experimental-context-notes>");
}

/** True for the text of an OMP compaction or handoff summary message. */
export function isOmpCompactionSummary(text: string): boolean {
	if (!isOmpHost()) return false;
	const head = stripOmpSystemReminders(text).trimStart();
	return OMP_COMPACTION_PREFIXES.some((prefix) => head.startsWith(prefix));
}

/** True for the text of any OMP summary message (compaction, handoff or
 *  branch return): pi-side history, shipped through the digest, never part
 *  of the prompt. */
export function isOmpSummaryText(text: string): boolean {
	return isOmpCompactionSummary(text) || (isOmpHost() && stripOmpSystemReminders(text).trimStart().startsWith(OMP_BRANCH_SUMMARY_PREFIX));
}

/** First `<tag>` … `</tag>` block whose tags sit alone on their lines, the way
 *  OMP's templates render them. */
function lineBlock(text: string, tag: string): string | undefined {
	return new RegExp(`^<${tag}>\\n[\\s\\S]*?\\n</${tag}>$`, "m").exec(text)?.[0];
}

/** First line of OMP's default system prompt template
 *  (packages/coding-agent/src/prompts/system/system-prompt.md). Only a prompt
 *  built from that template is reduced; custom prompts pass through. */
export const OMP_DEFAULT_PROMPT_IDENTITY = "You are omp's trusted coding assistant.";

export interface OmpPromptOptions {
	/** The bridge offers `activate_skill` this session; without it the skills
	 *  list would point agy at a tool it does not have. */
	skillsTool: boolean;
}

/** Whether a `context.systemPrompt[]` element is OMP's rendered
 *  `project-prompt.md` (`<project-context>` … `</critical>`, then the session's
 *  append text). */
function isProjectPrompt(part: string): boolean {
	return part.trimStart().startsWith("<project-context>");
}

/** The parts of OMP's rendered project prompt agy can act on: `<repo-rules>`,
 *  `<dir-context>`, `<workspace-roots>`, and the append-prompt text
 *  (`--append-system-prompt`, APPEND_SYSTEM.md) that follows `</critical>`.
 *  The workstation, workspace tree and tool-bound notes are dropped. */
function projectPromptParts(part: string): { blocks: string[]; append: string } {
	const repoRules = lineBlock(part, "repo-rules");
	// AGENTS.md text lives inside repo-rules; search everything else outside it.
	const rest = repoRules ? part.replace(repoRules, "") : part;
	const close = /^<\/project-context>$/m.exec(rest);
	const body = close ? rest.slice(0, close.index) : rest;
	const afterClose = close ? rest.slice(close.index + close[0].length) : "";
	const critical = /^<critical>\n[\s\S]*?\n<\/critical>$/m.exec(afterClose);
	const append = critical ? afterClose.slice(critical.index + critical[0].length).trim() : "";
	const blocks = [repoRules, lineBlock(body, "dir-context"), lineBlock(body, "workspace-roots")].filter(
		(piece): piece is string => piece !== undefined,
	);
	return { blocks, append };
}

/** Strip OMP's generated `## MCP Tool Commands` section (up to ~20 KB of bash
 *  command summaries duplicating `bridge_tool_info` / `bridge_call_tool`),
 *  keeping `## MCP Server Instructions`, comments, and user-authored text. */
function stripMcpToolCommandsSection(text: string): string {
	if (!text.includes("## MCP Tool Commands")) return text;
	const lines = text.split(/\r?\n/);
	const out: string[] = [];
	for (let i = 0; i < lines.length; i++) {
		if (lines[i] === "## MCP Tool Commands") {
			let j = i + 1;
			while (j < lines.length && lines[j].trim() === "") j++;
			if (j < lines.length && lines[j].startsWith("Run each as a command with the bash tool.")) {
				j++;
				while (j < lines.length) {
					const line = lines[j];
					if (line.trim() === "" || line.startsWith("- ") || line.startsWith("Additional mounted MCP tools omitted:")) {
						j++;
						continue;
					}
					break;
				}
				if (out.length > 0 && out[out.length - 1] !== "" && j < lines.length) out.push("");
				i = j - 1;
				continue;
			}
		}
		out.push(lines[i]);
	}
	return out.join("\n").replace(/\n{3,}/g, "\n\n").trim();
}

const MCP_MOUNT_NOTICE_BULLET = /^- `mcp__[^`]+`(?:[\s—–-]|$)/;

/** OMP's mount notice opens its removed-tools list with this header. */
const MCP_MOUNT_NOTICE_UNAVAILABLE = /^Unavailable\b/;
const MCP_MOUNT_NOTICE_AVAILABLE = /^Available\b/;

/** The text agy receives for one OMP user-message text: peer messages from
 *  other agents get a label (see ompLabelPeerMessage), and OMP's
 *  `tool-command-mount-notice` `<system-notice>` (which lists every mounted
 *  `mcp__*` bash command, ~60+ KB with large MCP servers) folds into one
 *  summary bullet while keeping non-MCP commands. Leaves pi untouched. Only
 *  added commands fold into the summary: the `Unavailable; invocations fail:`
 *  section names removed tools agy must stop calling, so its entries stay as
 *  written. */
export function compactOmpUserMessageText(text: string): string {
	if (!isOmpHost()) return text;
	text = ompLabelPeerMessage(text, stripOmpSystemReminders(text));
	if (!text.includes("Tool command inventory changed.")) return text;
	return text.replace(/<system-notice>\r?\n[\s\S]*?\r?\n<\/system-notice>/g, (block) => {
		const lines = block.split(/\r?\n/);
		const firstBody = lines.slice(1, -1).find((line) => line.trim().length > 0);
		if (firstBody !== "Tool command inventory changed.") return block;
		let mcpCount = 0;
		let insertAt = -1;
		let unavailable = false;
		const kept: string[] = [];
		for (const line of lines) {
			if (MCP_MOUNT_NOTICE_UNAVAILABLE.test(line)) unavailable = true;
			else if (MCP_MOUNT_NOTICE_AVAILABLE.test(line)) unavailable = false;
			if (!unavailable && MCP_MOUNT_NOTICE_BULLET.test(line)) {
				if (insertAt < 0) insertAt = kept.length;
				mcpCount++;
				continue;
			}
			kept.push(line);
		}
		if (mcpCount === 0) return block;
		kept.splice(
			insertAt,
			0,
			`- (${mcpCount} mounted MCP tool commands omitted; use \`bridge_tool_info\` / \`bridge_call_tool\` or run \`<tool-name> --help\` via bash)`,
		);
		return kept.join("\n");
	});
}

/** The part of OMP's system prompt agy can act on. OMP renders
 *  `systemPrompt[]` as the default template body, eval-prelude guidance
 *  blocks, the project prompt, and (subagents) the subagent prompt. From the
 *  default body this keeps the always-apply rules (`<generic-rules>`) and, when
 *  `activate_skill` is offered, the skills list introduced for it; from the
 *  project prompt, see projectPromptParts (the append text follows the
 *  rules). OMP's tool and protocol instructions and the eval guidance are
 *  dropped. Every element after the project prompt
 *  (a subagent's role, context, working-tree rules and completion contract) is
 *  agy's brief and passes through unchanged. Any other prompt (a custom prompt
 *  or a user SYSTEM.md template) is returned joined and otherwise unchanged. */
export function ompSystemPromptText(systemPrompt: string | readonly string[] | undefined, opts: OmpPromptOptions): string {
	if (systemPrompt === undefined) return "";
	const parts = typeof systemPrompt === "string" ? [systemPrompt] : systemPrompt;
	const body = parts[0] ?? "";
	if (!body.trimStart().startsWith(OMP_DEFAULT_PROMPT_IDENTITY)) return parts.join("\n\n");
	const projectIdx = parts.findIndex((part, i) => i > 0 && isProjectPrompt(part));
	const afterBody = (projectIdx < 0 ? parts.slice(1) : parts.slice(projectIdx + 1)).map(stripMcpToolCommandsSection);
	const project = projectIdx < 0 ? { blocks: [], append: "" } : projectPromptParts(parts[projectIdx] ?? "");
	const append = stripMcpToolCommandsSection(project.append);
	const skills = opts.skillsTool ? lineBlock(body, "skills") : undefined;
	const genericRules = lineBlock(body, "generic-rules");
	return [...project.blocks, skills && `${OMP_SKILLS_INTRO}\n${skills}`, genericRules, append, ...afterBody]
		.filter((part): part is string => typeof part === "string" && part.length > 0)
		.join("\n\n");
}

/** OMP's raw `context.systemPrompt`, when it has one of the accepted shapes. */
function rawSystemPrompt(context: TranscriptContext): string | string[] | undefined {
	const raw: unknown = "systemPrompt" in context ? context.systemPrompt : undefined;
	if (typeof raw === "string") return raw;
	if (Array.isArray(raw) && raw.every((part): part is string => typeof part === "string")) return raw;
	return undefined;
}

/** System prompt for agy, or undefined when there is none: pi's transcript
 *  system message, else (OMP) the reduced `context.systemPrompt`. Under OMP a
 *  default-template prompt with nothing agy can use reduces to "" (still a
 *  system prompt: the tool-priority note ships); a missing or empty
 *  `context.systemPrompt` is undefined, as before. */
export function contextSystemPrompt(context: TranscriptContext, opts: OmpPromptOptions): string | undefined {
	const fromTranscript = getCurrentSystemPrompt(context.messages);
	if (fromTranscript || !isOmpHost()) return fromTranscript || undefined;
	const raw = rawSystemPrompt(context);
	const joined = raw === undefined ? "" : typeof raw === "string" ? raw : raw.join("\n\n");
	if (!joined.trim()) return undefined;
	return ompSystemPromptText(raw, opts);
}

/** Tools declared for this call: pi's transcript tool state, else (OMP)
 *  `context.tools`. Only names are read by the provider. */
export function contextTools(context: TranscriptContext): Array<{ name: string }> {
	const fromTranscript = getCurrentTools(context.messages);
	if (fromTranscript.length > 0 || !isOmpHost()) return fromTranscript;
	const raw: unknown = "tools" in context ? context.tools : undefined;
	if (!Array.isArray(raw)) return [];
	return raw.flatMap((tool: unknown) =>
		typeof tool === "object" && tool !== null && "name" in tool && typeof tool.name === "string" ? [{ name: tool.name }] : [],
	);
}
