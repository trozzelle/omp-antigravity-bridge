import assert from "node:assert/strict";
import { describe, test } from "vitest";
import { mapNativeToShadow } from "../../src/approval-gate.js";
import { ompApprovalToolCall } from "../../src/omp/approval-tool.js";

describe("agy 1.5.22+ edit_file multi-edit approval mapping", () => {
	test("maps edit_file Edits arrays onto shadow edit entries", () => {
		const mapped = mapNativeToShadow("edit_file", {
			Path: "/w/app.ts",
			Edits: [
				{ Target: "const a = 1;", Replacement: "const a = 2;" },
				{ Target: "return a;", Replacement: "return a + 1;" },
			],
		});
		assert.deepEqual(mapped, {
			shadow: "edit",
			input: {
				path: "/w/app.ts",
				edits: [
					{ oldText: "const a = 1;", newText: "const a = 2;" },
					{ oldText: "return a;", newText: "return a + 1;" },
				],
			},
		});

		const ompCall = ompApprovalToolCall("edit_file", mapped!.input, "ticket-1");
		assert.deepEqual(ompCall.args.edits, mapped!.input.edits);
	});

	test("fails closed when edit_file Edits is empty, malformed, or carries no change text", () => {
		assert.equal(mapNativeToShadow("edit_file", { Path: "/w/app.ts", Edits: [] }), null);
		assert.equal(mapNativeToShadow("edit_file", { Path: "/w/app.ts", Edits: [{}, "junk"] }), null);
		assert.equal(mapNativeToShadow("edit_file", { Path: "/w/app.ts", Edits: "not-an-array" }), null);
	});

	test("keeps single-edit edit_file mapping when Edits is absent", () => {
		assert.deepEqual(
			mapNativeToShadow("edit_file", { Path: "/w/app.ts", Target: "old", Replacement: "new" }),
			{ shadow: "edit", input: { path: "/w/app.ts", edits: [{ oldText: "old", newText: "new" }] } },
		);
	});
});
