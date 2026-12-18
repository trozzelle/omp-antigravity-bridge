import { describe, expect, it } from "vitest";
import { buildProbe, scoreProbe } from "../../scripts/omp/probe-acp-message-cut.mjs";

describe("ACP message-cut probe", () => {
	const expected = "NEEDLE-END-d41e08 CHECK-791bbe";
	const ok = { status: "OK", aborted: false, response: expected };

	it("rejects a marker quoted in a truncation report, even on a successful turn", () => {
		const response = `I see ${expected}. The end was truncated by 667 bytes. What would you like me to do?`;
		expect(scoreProbe(expected, { ...ok, response }, false)).toBe(false);
		expect(scoreProbe(expected, { ...ok, response: "NEEDLE-END-d41e08" }, false)).toBe(false);
		expect(scoreProbe(expected, { ...ok, response: `\n${expected}\n` }, false)).toBe(true);
	});

	it("does not accept exact text from an aborted, failed or tool-assisted turn", () => {
		expect(scoreProbe(expected, { ...ok, aborted: true }, false)).toBe(false);
		expect(scoreProbe(expected, { ...ok, status: "ERROR" }, false)).toBe(false);
		expect(scoreProbe(expected, ok, true)).toBe(false);
	});

	it.each(["mixed", "multibyte"])("sizes %s by combined UTF-8 bytes and requires both block tails", (filler) => {
		for (const size of [95_999, 96_000, 96_001, 160_000]) {
			const { text, prompt, expected } = buildProbe(filler, size);
			expect(Buffer.byteLength(text) + Buffer.byteLength(prompt)).toBe(size);
			expect(Buffer.from(text).toString("utf8")).toBe(text);
			expect(text).not.toContain("\uFFFD");
			if (filler === "multibyte") expect(Buffer.byteLength(text)).toBeGreaterThan(2 * text.length);
			const tail = text.slice(text.lastIndexOf(" ") + 1);
			const check = prompt.slice(prompt.lastIndexOf(" ") + 1);
			expect(prompt).not.toContain(tail);
			expect(text).not.toContain(check);
			expect(scoreProbe(expected, { ...ok, response: `${tail} ${check}` }, false)).toBe(true);
		}
	});
});
