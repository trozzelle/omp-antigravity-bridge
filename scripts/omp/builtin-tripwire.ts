// Builtin tripwire for scripts/omp/smoke-load.sh. Load it into a real omp:
//   omp --no-extensions -e scripts/omp/builtin-tripwire.ts -e scripts/omp/probe-extension.ts -p --model probe/scripted hi
// At session start it writes {"live": [...], "listed": [...], "unclassified": [...]}
// to $OMP_TRIPWIRE_OUT: the builtins this session lists, the names passed in
// $OMP_TRIPWIRE_LISTED (comma-separated: omp's full tool list, which also
// names the builtins a hermetic session never creates because a setting
// gates them), and the ones src/omp/tool-catalog.ts has not classified. The
// catalog bridges unlisted builtins to agy, so an unclassified name needs a
// decision first.
// It is not part of the published package ("files" ships extensions/ and src/).
import fs from "node:fs";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { unclassifiedOmpBuiltins } from "../../src/omp/tool-catalog.js";

export default function builtinTripwire(pi: ExtensionAPI): void {
	pi.on("session_start", () => {
		const out = process.env.OMP_TRIPWIRE_OUT;
		if (!out) return;
		const live = pi
			.getAllTools()
			.filter((tool) => tool.sourceInfo?.source === "builtin")
			.map((tool) => tool.name);
		const listed = (process.env.OMP_TRIPWIRE_LISTED ?? "")
			.split(",")
			.map((name) => name.trim())
			.filter(Boolean);
		const unclassified = unclassifiedOmpBuiltins([...new Set([...live, ...listed])]);
		fs.writeFileSync(out, JSON.stringify({ live, listed, unclassified }));
	});
}
