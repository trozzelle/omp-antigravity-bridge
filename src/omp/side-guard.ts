// PreToolUse hook guard staged inside read-only `/btw` side homes when
// approvals.gateTools is "all" or lean-agent mode exposes native `read_file`.
// Runs as a standalone Node script invoked by agy's PreToolUse hook runner;
// exits 0 with an explicit JSON decision on every path (fail-closed for
// agy 1.5.25+, which fails open on non-zero exits or invalid JSON).
import fs from "node:fs";
import path from "node:path";
import { GATE_ALL_MATCHER } from "../approval-hook.ts";

export interface SideReadGuardOptions {
	stagedHome: string;
	stagedConfigDir: string;
	globalGeminiHome: string;
	allowOffloadedRead: boolean;
}

export function sideGuardScriptSource(opts: {
	allowedBrainDirs: readonly string[];
	allowOffloadedRead: boolean;
}): string {
	return `#!/usr/bin/env node
// Bridge side-read guard (generated; do not edit).
import fs from "node:fs";
import path from "node:path";

const ALLOW_OFFLOADED_READ = ${JSON.stringify(opts.allowOffloadedRead)};
const BRAIN_DIRS = ${JSON.stringify(opts.allowedBrainDirs)};
const MEDIA_EXT = /\\.(?:png|jpe?g|webp|gif|bmp|avif|heic|heif)$/i;
const allow = () => process.stdout.write(JSON.stringify({ decision: "allow" }) + "\\n");
const deny = (reason) => process.stdout.write(JSON.stringify({ decision: "deny", reason }) + "\\n");

function isBridgeOwnMcpCall(name, args) {
	if (/^mcp_pi-bridge(?:-\\d+)?_/.test(name)) return true;
	if (name !== "call_mcp_tool") return false;
	const raw = args && typeof args === "object" ? args : {};
	const server = raw.ServerName ?? raw.server_name ?? raw.server;
	return typeof server === "string" && /^pi-bridge(?:-\\d+)?$/.test(server);
}

function extractConversationId(parsed) {
	const raw = parsed?.conversationId ?? parsed?.conversation_id ?? parsed?.session_id;
	if (typeof raw !== "string") return null;
	const id = raw.trim();
	if (!id || id === "." || id === ".." || /[\\\\/]/.test(id)) return null;
	return id;
}

function isWithinAllowedConvMedia(rawPath, cwd, convId) {
	if (!convId || typeof rawPath !== "string") return false;
	const trimmed = rawPath.trim();
	if (!trimmed || /^file:\\/\\//i.test(trimmed)) return false;
	let resolved;
	try {
		resolved = fs.realpathSync(path.resolve(typeof cwd === "string" && cwd ? cwd : process.cwd(), trimmed));
	} catch {
		return false;
	}
	if (!MEDIA_EXT.test(resolved)) return false;
	for (const dir of BRAIN_DIRS) {
		let base;
		try {
			const convDir = path.join(dir, convId);
			if (!fs.existsSync(convDir)) continue;
			base = fs.realpathSync(convDir);
		} catch {
			continue;
		}
		const rel = path.relative(base, resolved);
		if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) continue;
		const norm = rel.split(path.sep).join("/");
		if (
			/^\\.system_generated\\/steps\\/[^/]+\\/[^/]+$/.test(norm) ||
			/^\\.tempmediaStorage\\/[^/]+$/.test(norm) ||
			/^media\\/[^/]+$/.test(norm)
		) {
			return true;
		}
	}
	return false;
}

try {
	let body = "";
	process.stdin.setEncoding("utf8");
	for await (const chunk of process.stdin) body += chunk;
	const parsed = JSON.parse(body);
	const toolCall = parsed?.toolCall ?? parsed?.tool_call;
	const name = typeof toolCall?.name === "string"
		? toolCall.name
		: (typeof parsed?.tool_name === "string" ? parsed.tool_name : "");
	const args = (toolCall?.args && typeof toolCall.args === "object")
		? toolCall.args
		: ((parsed?.tool_input && typeof parsed.tool_input === "object") ? parsed.tool_input : {});
	if (!name) {
		deny("This side question denied an invalid tool hook payload");
	} else if (isBridgeOwnMcpCall(name, args)) {
		allow();
	} else if (ALLOW_OFFLOADED_READ && name === "read_file") {
		const target = args.Path ?? args.AbsolutePath ?? args.TargetFile ?? args.path ?? args.file_path ?? args.filePath;
		const convId = extractConversationId(parsed);
		if (isWithinAllowedConvMedia(target, parsed?.cwd, convId)) {
			allow();
		} else {
			deny("This side question allows read_file only for this conversation's offloaded media resources; use pi-bridge tools for workspace reads");
		}
	} else {
		deny("This side question denies native tools; use the offered pi-bridge tools");
	}
} catch {
	deny("This side question failed closed while evaluating a native tool call");
}
process.exit(0);
`;
}

export function stageSideReadGuard(opts: SideReadGuardOptions): Record<string, unknown> {
	const scriptPath = path.join(opts.stagedConfigDir, "side-guard.mjs");
	const brainDirs = [
		path.join(opts.stagedHome, "antigravity-cli", "brain"),
		path.join(opts.globalGeminiHome, "antigravity-cli", "brain"),
	];
	const tmp = `${scriptPath}.${process.pid}.${Date.now()}.tmp`;
	fs.writeFileSync(
		tmp,
		sideGuardScriptSource({ allowedBrainDirs: brainDirs, allowOffloadedRead: opts.allowOffloadedRead }),
		{ mode: 0o700 },
	);
	fs.renameSync(tmp, scriptPath);
	return {
		enabled: true,
		PreToolUse: [
			{
				matcher: GATE_ALL_MATCHER,
				hooks: [{ type: "command", command: `node ${JSON.stringify(scriptPath)}` }],
			},
		],
	};
}
