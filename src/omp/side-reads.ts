// OMP 19.8.2 supplies the full cached tool list on /btw, but only executes
// the read slate named in its developer reminder. Each round gets a new
// signal. Keep the driver and its MCP route for one question, not one topic.
import type { Api, AssistantMessageEventStream, Model, SimpleStreamOptions, TranscriptContext } from "@earendil-works/pi-ai";
import { AcpDriver } from "../acp/driver.ts";
import { stageAgyHome, removeStagedAgyHome } from "../acp/home.ts";
import { bridgeCatalogSplit, type BridgeToolInfo } from "../bridge-catalog.ts";
import { loadConfig, type Engine } from "../config.ts";
import { StreamDriver } from "../driver.ts";
import type { TurnDriver } from "../driver-types.ts";
import { LEAN_AGENT_NAME } from "../lean-agent.ts";
import { TOKEN_HEADER } from "../mcp-server.ts";
import { createStreamSimple, ToolRoundTrips } from "../provider.ts";
import type { BridgeStreamSimple, RealmSession } from "../runtime.ts";
import { canonicalToolArgPaths } from "./edit-paths.ts";
import type { OneshotProviderDeps } from "./oneshot-driver.ts";

export interface SideReadDeps extends OneshotProviderDeps {
	bin: string;
	engine: Engine;
	leanAgent: boolean;
	attachSideReads: RealmSession["attachSideReads"];
	/** Live authorized tools, including visibility and session hides. */
	tools(): BridgeToolInfo[];
	/** Effective approval gate coverage (matches realm.approvalGateTools when
	 *  the approval gate is active, otherwise live config). */
	gateTools?: () => "changes" | "all";
	/** True while the parent session holds a pending bridge park, so foreign
	 *  nested completions on stream-json bypass OneshotDriver into the parent
	 *  provider's sealed isolated lane (issue #92). */
	hasPendingPark?: () => boolean;
}

export interface SideReads {
	tryStream(model: Model<Api>, context: TranscriptContext, options?: SimpleStreamOptions): AssistantMessageEventStream | undefined;
	close(): Promise<void>;
}

/** Lean-agent body for `/btw` side-read turns: names only the actually
 *  authorized read-only tools on `"pi-bridge"` and scopes native `read_file`
 *  (declared in leanAgentMd for agy 1.6.4+) strictly to offloaded `file://`
 *  tool-result links. */
export function sideReadLeanAgentBody(toolNames: readonly string[], allowOffloadedRead = toolNames.includes("read")): string {
	const available = toolNames.length > 0
		? `Only ${toolNames.join(", ")} via call_mcp_tool on "pi-bridge" are available for workspace reads.`
		: 'No workspace tools are available on "pi-bridge" for this side question.';
	const readGuidance = allowOffloadedRead
		? 'When a tool result says a resource was offloaded to a file:// link (large images are), call read_file with the local path (without the file:// prefix) to view it; use read_file only for offloaded resources, and keep workspace reads on the "pi-bridge" tools above.'
		: "Native read_file is disabled for this side question; do not call it.";
	return `Answer the side question. ${available} ${readGuidance}`;
}

function readSlate(context: TranscriptContext): Set<string> | undefined {
	for (let i = context.messages.length - 1; i >= 0; i--) {
		const message = context.messages[i];
		if (String(message.role) !== "developer" || !Array.isArray(message.content)) continue;
		for (const block of message.content) {
			if (block.type !== "text" || !block.text.startsWith("<system-reminder>\nEphemeral side-channel turn;")) continue;
			const listed = /^Only these tools run this turn, read-only: ([\w, ]+)\./m.exec(block.text)?.[1];
			if (!listed) return undefined;
			const offered = listed.split(", ");
			return new Set(["read", "grep", "glob"].filter(name => offered.includes(name)));
		}
	}
	return undefined;
}

interface Question {
	stream: BridgeStreamSimple;
	trips: ToolRoundTrips;
	driverSignal: AbortSignal;
	roundSignal?: AbortSignal;
	cancel(): void;
	close(): Promise<void>;
}

export function createSideReads(deps: SideReadDeps): SideReads {
	const active = new Map<string, Question>();
	const closing = new Set<Promise<void>>();
	function start(id: string, slate: Set<string>): Question {
		const tools = () => deps.tools().filter(tool => tool.sourceInfo?.source === "builtin" && slate.has(tool.name));
		const route = deps.attachSideReads({
			listTools: () => bridgeCatalogSplit(tools(), { mode: "all", lean: false }).directDefs,
			onToolCall: async (callId, name, args, signal) => {
				if (!tools().some(tool => tool.name === name)) {
					return { isError: true, content: [{ type: "text", text: "Only the offered read-only tools are available for this side question." }] };
				}
				const result = await trips.onToolCall(callId, name, canonicalToolArgPaths(name, args), signal);
				if ("escalated" in result) throw new Error("Unexpected poll handle for a side read");
				return result;
			},
		});
		const cfg = loadConfig();
		const effectiveGateTools = deps.gateTools?.() ?? cfg.approvals.gateTools;
		const denyNativeReads = effectiveGateTools === "all";
		// Snapshot authorized tools once so the staged side-guard hook and the
		// lean-agent prompt always share identical permissions.
		const authorizedNames = tools().map(tool => tool.name);
		const allowOffloadedRead = deps.leanAgent && !denyNativeReads && authorizedNames.includes("read");
		const readOnlySide = denyNativeReads || deps.leanAgent
			? { denyAllNative: true, allowOffloadedRead }
			: true;
		let driver: TurnDriver;
		if (deps.engine === "acp") {
			const { acp } = cfg;
			driver = new AcpDriver({
				bin: deps.bin, binArgs: ["acp"], isolateHome: { readOnlySide },
				usageEstimate: acp.usageEstimate, sessionOpTimeoutMs: acp.sessionTimeoutMs,
				sessionRetryOnTimeout: acp.sessionRetryOnTimeout,
				gateActive: () => true, permissionPolicy: () => "deny",
				mcpServers: () => route ? [{
					name: "pi-bridge", type: "http", url: `http://127.0.0.1:${route.port}/mcp`,
					headers: [{ name: TOKEN_HEADER, value: route.token }],
				}] : [],
				leanAgent: deps.leanAgent && route
					? () => ({ name: LEAN_AGENT_NAME, body: sideReadLeanAgentBody(authorizedNames, allowOffloadedRead) })
					: undefined,
				log: deps.driverLog,
			});
		} else {
			const stream = new StreamDriver();
			stream.log = deps.driverLog;
			stream.stagedHome = () => stageAgyHome({
				prefix: "agy-home", readOnlySide,
				ownBridge: route ? { pid: process.pid, port: route.port, token: route.token, tokenHeader: TOKEN_HEADER } : undefined,
			});
			stream.releaseStagedHome = removeStagedAgyHome;
			driver = stream;
		}
		// The side loop has no poll or late-delivery path. Its tool result
		// always belongs to this driver, never to the live session's trips.
		const trips = new ToolRoundTrips(driver, deps.log, { escalateAfterMs: 0 });
		const stream = createStreamSimple({
			entries: deps.entries, store: deps.store, driver, engine: deps.engine, sideReads: true,
			acpDriver: deps.engine === "acp" ? driver : undefined, leanAgent: deps.leanAgent,
			catalogHasTool: name => tools().some(tool => tool.name === name),
			roundTrips: trips, gateUnavailable: deps.gateUnavailable, log: deps.log,
		});
		// Reentry continues the original driver turn, including its signal.
		// Cancel that turn, not the driver: shutdown reports an error to OMP.
		const controller = new AbortController();
		const question: Question = {
			stream, trips, driverSignal: controller.signal,
			cancel() {
				if (controller.signal.aborted) return;
				route?.remove();
				controller.abort();
				trips.dropPending("side question ended");
			},
			async close() {
				if (active.get(id) !== question) return;
				active.delete(id);
				question.roundSignal?.removeEventListener("abort", question.cancel);
				question.cancel();
				const done = driver.close("shutdown");
				closing.add(done);
				try {
					await done;
				} finally {
					closing.delete(done);
				}
			},
		};
		active.set(id, question);
		driver.onTurnEnd = () => { void question.close(); };
		return question;
	}
	return {
		tryStream(model, context, options) {
			const id = options?.sessionId;
			if (!id?.includes(":side:conversation:btw:") || options?.toolChoice === "none") return undefined;
			const tail = context.messages.at(-1);
			let question = active.get(id);
			if (tail?.role === "toolResult") {
				if (!question?.trips.pendingIds.includes(tail.toolCallId)) return undefined;
			} else {
				const slate = readSlate(context);
				if (!slate || tail?.role !== "user") return undefined;
				if (question) void question.close();
				question = start(id, slate);
			}
			// Keep cancellation wired while OMP executes the read, then transfer
			// it to the next round. Terminal results include pre-dispatch refusals.
			const current = question;
			current.roundSignal?.removeEventListener("abort", current.cancel);
			current.roundSignal = options?.signal;
			const stream = current.stream(model, context, { ...options, signal: current.driverSignal });
			if (current.roundSignal?.aborted) current.cancel();
			else current.roundSignal?.addEventListener("abort", current.cancel, { once: true });
			void stream.result().then(message => {
				if (message.stopReason !== "toolUse") void current.close();
			}, current.close);
			return stream;
		},
		async close() {
			await Promise.all([...closing, ...Array.from(active.values(), question => question.close())]);
		},
	};
}
