// Live probe: how much of one ACP session/prompt message does agy read? The
// source of ACP_MESSAGE_BUDGET_BYTES (src/acp/message-budget.ts). Gated:
// AGY_ACP_LIVE=1 (spends quota, one inference per case).
//
//   AGY_ACP_LIVE=1 npx tsx scripts/omp/probe-acp-message-cut.mjs
//
// Each case ends the embedded resource and the following question with
// separate random tokens. Mentioning the needle in a truncation report is
// not recall: only the exact requested answer proves both tails were read.
// Exit 0: all recalled; 2: recall missed; 1: a turn failed or was aborted.
//
// Env: AGY_BIN (default agy), AGY_PROBE_MODEL (default gemini-4-hydrogen-medium),
//      AGY_PROBE_SIZES (combined UTF-8 bytes of resource + question, comma-separated;
//        default 100000,300000,500000; formerly approximate resource characters),
//      AGY_PROBE_FILLERS (prose|json|hex|longword|mixed|multibyte; default prose,json).

import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import { acpMessageBytes } from "../../src/acp/message-budget.js";

const FILLERS = {
	prose: "The supply ledger lists bolt torque, cable lacing, and fan curves per rack. ",
	json: '{"id":"r42","path":"src/acp/driver.ts","line":417,"col":9,"ok":true,"tags":["a","b"]}\n',
	hex: Array.from({ length: 16 }, (_, i) => ((i * 2654435761) >>> 0).toString(16).padStart(8, "0")).join(" ") + " ",
	longword: "Thesupplyledgerlistsbolttorque,cablelacing,andfancurvesperrack. ",
	mixed: [
		"## Rack 42 — cooling report",
		"The intake sensor stayed below 30 °C. The last sample follows.",
		"```ts",
		"const rpm = fans.map(fan => fan.speed ?? 0);",
		"```",
		'{"path":"src/sensors.ts","rack":42,"rpm":[930,910],"ok":true}',
		"12:34:56 INFO sensor[42] sample complete\n",
	].join("\n"),
	multibyte: "机架温度正常，风扇转速稳定。東京の観測記録。온도 센서 보고서。測点𠀀：28°C。café Zürich。\n",
};

const header = "Reference document. First needle: NEEDLE-START-7f3a91\n";
const middle = "\nMiddle needle: NEEDLE-MID-2b94cd\n";
const question = "No tools. Reply with ONLY the final NEEDLE-END token from the reference, one space, then this confirmation token: ";

// Repeat whole units, then fill the partial unit one Unicode scalar at a
// time. Up to three leftover bytes become spaces, never a split UTF-8 sequence.
function fillBytes(unit, bytes) {
	const width = Buffer.byteLength(unit);
	let remaining = bytes % width;
	let tail = "";
	for (const ch of unit) {
		const n = Buffer.byteLength(ch);
		if (n > remaining) break;
		tail += ch;
		remaining -= n;
	}
	return unit.repeat(Math.floor(bytes / width)) + tail + " ".repeat(remaining);
}

export function buildProbe(name, messageBytes) {
	const needle = `NEEDLE-END-${randomBytes(4).toString("hex")}`;
	const check = `CHECK-${randomBytes(4).toString("hex")}`;
	const prompt = question + check;
	const end = `\nFinal needle: ${needle}`;
	const room = messageBytes - acpMessageBytes(prompt, header + middle + end);
	if (!Number.isSafeInteger(messageBytes) || room < 0) throw new Error(`invalid message byte size: ${messageBytes}`);
	const half = Math.floor(room / 2);
	const unit = FILLERS[name];
	const text = header + fillBytes(unit, half) + middle + fillBytes(unit, room - half) + end;
	return { text, prompt, expected: `${needle} ${check}` };
}

export function scoreProbe(expected, outcome, usedTools) {
	return outcome.status === "OK" && !outcome.aborted && !usedTools && outcome.response.trim() === expected;
}

async function main() {
	if (process.env.AGY_ACP_LIVE !== "1") {
		console.error("refusing to run: set AGY_ACP_LIVE=1 (spends quota)");
		return 1;
	}
	const list = (value, fallback) => (value ?? fallback).split(",").map((s) => s.trim()).filter(Boolean);
	const sizes = list(process.env.AGY_PROBE_SIZES, "100000,300000,500000").map(Number);
	const fillers = list(process.env.AGY_PROBE_FILLERS, "prose,json");
	if (!sizes.length || !fillers.length) throw new Error("no probe cases configured");
	for (const name of fillers) if (!Object.hasOwn(FILLERS, name)) throw new Error(`unknown filler: ${name}`);
	const model = process.env.AGY_PROBE_MODEL || "gemini-4-hydrogen-medium";
	const { AcpDriver } = await import("../../src/acp/driver.js");
	const driver = new AcpDriver({ bin: process.env.AGY_BIN || "agy", binArgs: ["acp"], isolateHome: true, log: () => {} });
	let exitCode = 0;
	try {
		for (const filler of fillers) {
			for (const size of sizes) {
				const { text, prompt, expected } = buildProbe(filler, size);
				const handle = await driver.run({
					cwd: process.cwd(),
					model,
					effort: "low",
					mode: "accept-edits",
					skipPermissions: true,
					prompt,
					contextBlock: { uri: "urn:pi-bridge:probe/context", text },
					timeoutMin: 6,
					inactivityMin: 4,
				});
				let usedTools = false;
				for (let activity = await handle.next(); activity; activity = await handle.next()) {
					if (activity.type === "tool_start") usedTools = true;
				}
				const outcome = await handle.outcome;
				const endRecall = scoreProbe(expected, outcome, usedTools);
				if (outcome.status !== "OK" || outcome.aborted) exitCode = 1;
				else if (!endRecall && exitCode === 0) exitCode = 2;
				const result = {
					filler, chars: text.length, bytes: Buffer.byteLength(text), messageBytes: acpMessageBytes(prompt, text),
					status: outcome.status, aborted: outcome.aborted, usedTools, endRecall, expected, reply: outcome.response.slice(0, 400),
				};
				console.log(`[probe] ${JSON.stringify(result)}`);
			}
		}
	} finally {
		await driver.close("shutdown");
	}
	return exitCode;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
	process.exitCode = await main();
}
