#!/usr/bin/env bash
# Load smoke: load this package into a real `omp` with extension discovery off
# and check that the antigravity provider registers with zero load errors.
#
# Hermetic: HOME points at a throwaway dir, so omp's config, sessions, caches
# and the bridge's own state land there instead of ~/.omp; AGY_BIN points at a
# missing binary, so the bridge always registers its fallback catalog
# (FALLBACK_MODELS in src/models.ts) whether or not agy is installed.
#
# Usage: npm run smoke:omp   (or: bash scripts/omp/smoke-load.sh [dir])
# With a dir argument the smoke loads that directory instead of this checkout.
# Use it for the marketplace bundle layout (package.json + dist/, no
# node_modules); see scripts/omp/smoke-bundle.sh.
# Env:   OMP_BIN (default: omp on PATH), SMOKE_TIMEOUT_SECS (default 120)
set -euo pipefail

cd "$(dirname "$0")/../.."
repo="$(pwd)"
root="$repo"
if [[ $# -gt 0 ]]; then
	root="$(cd "$1" && pwd)"
fi

fail() {
	echo "FAIL: $*" >&2
	exit 1
}

omp_bin="${OMP_BIN:-$(command -v omp || true)}"
[[ -n "$omp_bin" ]] || fail "omp not found on PATH (install: bun install -g @oh-my-pi/pi-coding-agent)"
if [[ "$root" == "$repo" ]]; then
	[[ -d node_modules/@modelcontextprotocol/sdk ]] || fail "dependencies missing; run npm install first"
else
	# A dir argument stands for a marketplace install, which never runs npm install.
	[[ ! -e "$root/node_modules" ]] || fail "$root has node_modules; the layout under test must be self-contained"
fi

# Expected models: every id and effort ladder in FALLBACK_MODELS, as antigravity/<id>\t<efforts|none>.
expected="$(node -e '
	const src = require("node:fs").readFileSync("src/models.ts", "utf8");
	const block = src.match(/export const FALLBACK_MODELS[^=]*=\s*\[([\s\S]*?)\];/)?.[1] ?? "";
	const rows = [];
	for (const line of block.split("\n")) {
		const id = /\bid:\s*"([^"]+)"/.exec(line)?.[1];
		if (!id) continue;
		const effRaw = /\befforts:\s*\[([^\]]*)\]/.exec(line)?.[1];
		const efforts = effRaw ? [...effRaw.matchAll(/"([^"]+)"/g)].map((m) => m[1]) : [];
		rows.push(`antigravity/${id}\t${efforts.length ? efforts.join(",") : "none"}`);
	}
	console.log(rows.sort().join("\n"));
')"
[[ -n "$expected" ]] || fail "could not read FALLBACK_MODELS from src/models.ts"

scratch="$(mktemp -d)"
trap 'rm -rf "$scratch"' EXIT
mkdir -p "$scratch/home"

# omp_isolated <args...>: omp with a throwaway HOME and no inherited profile,
# agent-dir or XDG overrides, bounded by SMOKE_TIMEOUT_SECS when a timeout
# command exists (GNU timeout, or gtimeout from Homebrew coreutils).
omp_isolated() {
	local limit=()
	if command -v timeout >/dev/null 2>&1; then
		limit=(timeout "${SMOKE_TIMEOUT_SECS:-120}")
	elif command -v gtimeout >/dev/null 2>&1; then
		limit=(gtimeout "${SMOKE_TIMEOUT_SECS:-120}")
	fi
	${limit[@]+"${limit[@]}"} env -u PI_CODING_AGENT_DIR -u PI_CONFIG_DIR -u OMP_PROFILE -u PI_PROFILE \
		-u XDG_CONFIG_HOME -u XDG_DATA_HOME -u XDG_STATE_HOME -u XDG_CACHE_HOME \
		HOME="$scratch/home" AGY_BIN="$scratch/no-agy" "$omp_bin" "$@"
}

echo "smoke: $(omp_isolated --version 2>/dev/null || echo "omp ?") loading $root"
set +e
# `models` flags must follow the subcommand: placed before it, -e is silently ignored.
omp_isolated models find antigravity --json --no-extensions -e "$root" >"$scratch/stdout" 2>"$scratch/stderr"
rc=$?
set -e

show_output() {
	echo "--- stdout ---" >&2
	head -c 4000 "$scratch/stdout" >&2
	echo >&2
	echo "--- stderr ---" >&2
	head -c 4000 "$scratch/stderr" >&2
}

[[ $rc -ne 124 ]] || { show_output; fail "omp timed out after ${SMOKE_TIMEOUT_SECS:-120}s"; }
[[ $rc -eq 0 ]] || { show_output; fail "omp exited $rc"; }
if grep -q "Failed to load extension" "$scratch/stdout" "$scratch/stderr"; then
	show_output
	fail "omp reported an extension load error"
fi

actual="$(node -e '
	const out = JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8"));
	const rows = [];
	for (const m of out.models ?? []) {
		if (m.provider !== "antigravity") continue;
		const thinking = Array.isArray(m.thinking) && m.thinking.length ? m.thinking.join(",") : "none";
		rows.push(`${m.selector}\t${thinking}`);
	}
	console.log(rows.sort().join("\n"));
' "$scratch/stdout")" || { show_output; fail "omp output is not the expected JSON"; }

if [[ "$actual" != "$expected" ]]; then
	show_output
	echo "--- expected ---" >&2
	echo "$expected" >&2
	echo "--- actual ---" >&2
	echo "${actual:-<none>}" >&2
	fail "antigravity models or thinking tiers differ from FALLBACK_MODELS"
fi

echo "PASS: $(wc -l <<<"$actual" | tr -d ' ') antigravity models registered with exact thinking tiers, no extension load errors"
while IFS=$'\t' read -r selector thinking; do echo "  $selector ($thinking)"; done <<<"$actual"

# Builtin tripwire (checkout only: it loads scripts/omp/*.ts): the bridge
# catalog bridges every OMP builtin it has not classified, so a builtin new to
# this omp release must be reviewed in src/omp/tool-catalog.ts first. A
# hermetic session creates only the default builtins, so omp's full tool list
# (printed when --tools names an unknown tool) is checked too. Then one
# offline print-mode turn runs on the probe extension's scripted model.
if [[ "$root" == "$repo" ]]; then
	set +e
	omp_isolated --no-extensions --tools __tripwire_unknown_tool__ -p "tripwire" >"$scratch/stdout" 2>"$scratch/stderr"
	set -e
	listed="$(cat "$scratch/stdout" "$scratch/stderr" | node -e '
		const text = require("node:fs").readFileSync(0, "utf8");
		const names = [/Built-in tools: ([^.]*)\./, /Other registered tools: ([^.]*)\./].flatMap((re) => (re.exec(text)?.[1] ?? "").split(",").map((s) => s.trim()).filter(Boolean));
		console.log(names.join(","));
	')"
	[[ -n "$listed" ]] || { show_output; fail "could not read omp's tool list from --tools (output format changed?)"; }
	set +e
	OMP_TRIPWIRE_OUT="$scratch/builtins.json" OMP_TRIPWIRE_LISTED="$listed" omp_isolated --no-extensions -e scripts/omp/builtin-tripwire.ts -e scripts/omp/probe-extension.ts \
		-p --model probe/scripted "tripwire" >"$scratch/stdout" 2>"$scratch/stderr"
	rc=$?
	set -e
	[[ $rc -eq 0 && -s "$scratch/builtins.json" ]] || { show_output; fail "builtin tripwire run failed (exit $rc)"; }
	read -r live_count listed_count unclassified < <(node -e '
		const r = JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8"));
		console.log(r.live.length, r.listed.length, r.unclassified.join(" "));
	' "$scratch/builtins.json")
	[[ "$live_count" -gt 0 ]] || fail "the tripwire session listed no OMP builtins"
	[[ -z "$unclassified" ]] || fail "OMP builtins not classified in src/omp/tool-catalog.ts (agy would get them unreviewed): $unclassified"
	echo "PASS: OMP builtins all classified ($live_count in the session, $listed_count in omp's tool list)"
fi
