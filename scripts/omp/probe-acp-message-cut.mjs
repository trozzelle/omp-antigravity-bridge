// Live probe: how much of one ACP session/prompt message does agy read? The
// source of ACP_MESSAGE_BUDGET_BYTES (src/acp/message-budget.ts). Gated:
// AGY_ACP_LIVE=1 (spends quota, one inference per case).
//
//   AGY_ACP_LIVE=1 npx tsx scripts/omp/probe-acp-message-cut.mjs
//
// Each case sends one embeddedContext block of AGY_PROBE_SIZES chars built
// from one AGY_PROBE_FILLERS filler, with needles at its start, middle and
// end, followed by a question asking for the END needle. A message agy reads
// whole gets the end needle back; a cut message loses the end needle and the
// question with it, and the model usually says so, often naming what it got
// (2026-12-02, agy 1.5.22: a 500,096-byte prose block came back with "the
// remaining 308,695 bytes" truncated, so 191,401 bytes kept; prose blocks of
// 300k to 1M chars all lost the end needle, while 100k-char prose and dense
// JSON blocks kept both ends).
// Re-run after an agy upgrade and keep the budget well under the smallest
// size that still recalls the end needle.
//
// Env: AGY_BIN (default agy), AGY_PROBE_MODEL (default gemini-4-hydrogen-medium),
//      AGY_PROBE_SIZES (chars, comma-separated; default 100000,300000,500000),
//      AGY_PROBE_FILLERS (prose|json|hex|longword, comma-separated; default prose,json).

import { AcpDriver } from "../../src/acp/driver.js";

if (process.env.AGY_ACP_LIVE !== "1") {
	console.error("refusing to run: set AGY_ACP_LIVE=1 (spends quota)");
	process.exit(1);
}

const FILLERS = {
	prose: "The supply ledger lists bolt torque, cable lacing, and fan curves per rack. ",
	json: '{"id":"r42","path":"src/acp/driver.ts","line":417,"col":9,"ok":true,"tags":["a","b"]}\n',
	hex: Array.from({ length: 16 }, (_, i) => ((i * 2654435761) >>> 0).toString(16).padStart(8, "0")).join(" ") + " ",
	longword: "Thesupplyledgerlistsbolttorque,cablelacing,andfancurvesperrack. ",
};
const NEEDLE_START = "NEEDLE-START-7f3a91";
const NEEDLE_MID = "NEEDLE-MID-2b94cd";
const NEEDLE_END = "NEEDLE-END-d41e08";
const list = (value, fallback) => (value ?? fallback).split(",").map((s) => s.trim()).filter(Boolean);
const sizes = list(process.env.AGY_PROBE_SIZES, "100000,300000,500000").map(Number);
const fillers = list(process.env.AGY_PROBE_FILLERS, "prose,json");
const model = process.env.AGY_PROBE_MODEL || "gemini-4-hydrogen-medium";
for (const name of fillers) if (!(name in FILLERS)) throw new Error(`unknown filler: ${name}`);

function block(chars, filler) {
	const parts = [];
	let size = 0;
	const mid = Math.floor(chars / 2);
	const end = chars - 400;
	while (size < chars) {
		if (size < 400) parts.push(`CONTEXT HEADER. First needle: ${NEEDLE_START}. `);
		else if (size >= mid - 400 && size < mid) parts.push(`Middle needle: ${NEEDLE_MID}. `);
		else if (size >= end) parts.push(`Final needle: ${NEEDLE_END}. `);
		parts.push(filler);
		size = parts.reduce((n, p) => n + p.length, 0);
	}
	return parts.join("");
}

const driver = new AcpDriver({ bin: process.env.AGY_BIN || "agy", binArgs: ["acp"], isolateHome: true, log: () => {} });
const results = [];
try {
	for (const name of fillers) {
		for (const chars of sizes) {
			const text = block(chars, FILLERS[name]);
			const handle = await driver.run({
				cwd: process.cwd(),
				model,
				effort: "low",
				mode: "accept-edits",
				skipPermissions: true,
				prompt: "A reference document follows as an embedded resource. Read it, then answer with ONLY the exact final needle string it contains. No tools.",
				contextBlock: { uri: "urn:pi-bridge:probe/context", text },
				timeoutMin: 6,
				inactivityMin: 4,
			});
			const reply = [];
			for (let activity = await handle.next(); activity; activity = await handle.next()) if (activity.type === "text") reply.push(activity.delta);
			const outcome = await handle.outcome;
			const joined = reply.join("");
			const result = { filler: name, chars: text.length, bytes: Buffer.byteLength(text, "utf8"), status: outcome.status, endRecall: joined.includes(NEEDLE_END), reply: joined.slice(0, 400) };
			results.push(result);
			console.log(`[probe] ${JSON.stringify(result)}`);
		}
	}
} finally {
	await driver.close("shutdown");
}
process.exit(results.every((r) => r.status === "OK") ? 0 : 1);
