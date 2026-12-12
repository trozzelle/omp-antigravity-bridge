# omp-antigravity-bridge

OMP (oh-my-pi) port of [`@estebanforge/pi-antigravity-bridge`](https://github.com/EstebanForge/pi-extensions/tree/main/packages/pi-antigravity-bridge): a Gemini model provider plus the `AskAntigravity` delegation tool, built on Google's official `agy` CLI. This repository tracks upstream and carries a small stack of OMP-compatibility patches on top of it.

This file lives in `.omp/` on purpose: upstream ships its own root `AGENTS.md` and edits it often. Keeping fork guidance here means syncs never conflict on it. Upstream's codebase guide is imported below; it is written for pi. Where it conflicts with this file, this file wins.

@../AGENTS.md

## Corrections to the imported guide

- **ACP message budget.** Upstream enforces a 3 MiB outbound frame budget (`packPromptFrame` in `src/acp/frame-pack.ts`, offloading images oldest-first and throwing `OutboundFrameBudgetError` when text alone overflows). On top of that, this fork keeps one 96,000-byte (UTF-8) budget for every ACP `session/prompt` message's text, prompt and resource blocks together (`ACP_MESSAGE_BUDGET_BYTES` in `src/acp/message-budget.ts`, measured by `scripts/omp/probe-acp-message-cut.mjs`): agy 1.5.22 cuts longer messages, trailing question included. The digest is byte-fitted beside the prompt text (`acpDigest` in `src/provider.ts`, built by `acpDigestFit`), and prompt text that fills the message alone (system prompt and late results counted) ships without one while the watermark advances, with a warning once it is past the budget (frames whose text alone exceeds 3 MiB still fail visibly via `OutboundFrameBudgetError`). Sync history whose text overflows the 96,000-byte message budget throws `MessageBudgetError`; the provider falls back to the digest flow and latches the session (`sync.digestFallback`) until compaction, while oversized history images pack onto disk via `packPromptFrame`. A fallback whose plan refused the recorded conversation (a rebuild) runs unbound, as a fresh conversation, and a session-load fallback keeps its fresh conversation only once the prompt reached it. A sync prompt with no history owed is the user's own text and ships as written (still bounded by the 3 MiB frame budget). The 24k-char ACP digest cap stays the per-turn cap inside that budget; OMP's `/handoff` and a sync fallback onto a fresh conversation are uncapped (`ACP_DIGEST_UNCAPPED`).

## Branches and upstream sync

- **Downstream only (strict).** Never push to, open pull requests against, or merge changes into the upstream Pi project (`EstebanForge/pi-extensions` / `pi-antigravity-bridge`). All work, branches, and PRs remain strictly downstream in this repository (`trozzelle/omp-antigravity-bridge`).
- `upstream` (in this repository's `origin` only): read-only mirror of `git subtree split --prefix=packages/pi-antigravity-bridge` over upstream `main`. Never edit, commit to, or rebase it by hand; only the sync flow fast-forwards it so `main` stays a descendant of it.
- `main`: `upstream` plus the OMP changes. Never rewritten or force-pushed: each sync merges the new `upstream` into a `sync/<sha>` branch whose pull request is merged with a merge commit (never squash or rebase; `scripts/omp/sync-upstream.sh` refuses to run once `main` stops containing `upstream`). Every pull request merged into `main` is released by `release.yml` after CI passes: tagged `v<upstream-version>-omp.<N>`, with the annotated `latest` tag force-moved to it and a GitHub release marked latest. Never point `latest` at anything but a release tag's commit.
- `v<release>-bundle` tags: for each release, `release.yml` runs `scripts/omp/marketplace-release.sh <tag> --push`, which commits a prebuilt `dist/omp-antigravity-bridge.js` (built by `scripts/omp/build-bundle.mjs`, `dist/` is gitignored on main) plus a `package.json` whose `omp.extensions` points at it on top of the release commit, tags that commit `<tag>-bundle`, and uploads `marketplace.json` to the GitHub release (`scripts/omp/marketplace-catalog.mjs`). These commits are not on `main`. Marketplace installs clone the `-bundle` tag and never run `npm install`, so the bundle must inline every runtime dependency; `scripts/omp/smoke-bundle.sh` (run by CI) loads it from a layout with no `node_modules`. The catalog `version` is the release tag minus `v`; `omp plugin upgrade` needs it to be semver-newer than the installed one, which the `-omp.<N>` counter guarantees. Never delete or move a `-bundle` tag a published catalog points at.
- Marketplace: users add the separate repository `trozzelle/omp-plugins` (catalog at `.omp-plugin/marketplace.json`, marketplace name `trozzelle`). Its own **Sync catalog** workflow (every six hours and on demand) copies the plugin entry from this repository's latest release `marketplace.json` asset and commits it, so nothing here pushes to that repository. Keep publishing the asset with every release; renaming the plugin or marketplace breaks existing installs.
- `sync/<upstream-short-sha>`: candidate branches produced by the sync workflow, each with a pull request into `main`.
- To change behaviour, open a pull request against `main`. Never rewrite upstream commits or `main`'s history.

## Patch conventions

- One commit per area, subject prefixed `omp:`. Keep each commit independently reviewable and rebasable.
- Put OMP-specific logic in new files under `src/omp/`. Upstream files get only short call-outs into `src/omp/`, which keeps merge conflicts small: prefer a one-line hook that is a no-op under pi (see `src/omp/extension.ts`) over an inline `if (isOmpHost())` block.
- `extensions/index.ts` imports everything it needs from `src/omp/` through the one barrel import of `src/omp/index.ts`; add new exports there, never a new import line. Other upstream files import the specific `src/omp/` module (the barrel would create import cycles).
- `bash scripts/omp/fork-diff.sh --worktree --list` measures the fork's footprint on upstream files; CI writes it to the job summary and warns when a pull request grows it.
- Detect the host through the single helper in `src/omp/host.ts`. Every OMP branch is feature-checked, so behaviour under pi stays unchanged and the upstream test suite stays green.
- Keep host-independent bug fixes in their own commits and mark them `[upstreamable]` in `CHANGELOG-OMP.md` so they are easy to recognize and drop from the downstream stack if upstream later ships an equivalent fix (never submit them upstream).
- Every patch commit gets a `CHANGELOG-OMP.md` entry under `## Unreleased`. The release workflow moves a release's entries into its `## v<upstream-version>-omp.<N> - <date>` section in a `changelog: <tag> [skip ci]` commit on main and tags that commit (needs the `RELEASE_TOKEN` secret; without it, run `node scripts/omp/changelog.mjs cut` in a later pull request). Never hand-edit released sections into Unreleased, and settle an entry's wording before it ships: `cut` and the release notes match entries by exact line.
- Do not move or rename upstream files. Do not rename the data and log directories (`…/extensions-data/estebanforge/pi-antigravity-bridge`); existing installs depend on them.
- `README.md` is fork-owned: it is the fork's own distilled README, and the sync keeps it whenever upstream edits theirs (upstream's README stays readable on the `upstream` branch). Sync PRs list upstream README/docs changes; carry new features into `README.md` by hand. Fork-specific behaviour details go in `docs/OMP.md`. Upstream's root `AGENTS.md` and `docs/*` stay untouched.

## OMP versus pi: host facts the patches rely on

OMP loads pi extensions through a compatibility layer that rewrites `@earendil-works/*` imports to OMP's own copies. These differences from pi are verified against OMP 19.1.0:

- **Runtime is Bun, not Node.** Function declarations inside `switch`/block bodies can hit temporal-dead-zone errors under Bun that Node tolerates. Declare helpers at module scope.
- **Missing APIs.** `generateDiffString` is not exported. `pi.registerEntryRenderer` and the `model_select` event do not exist. `appendEntry` rows are never drawn. Display-only rows use `pi.registerMessageRenderer` plus `pi.sendMessage({ display: true, excludeFromContext: true, … })`.
- **Context shape.** The system prompt arrives as `context.systemPrompt: string[]`, never as a `system` message, and tools arrive as `context.tools`. Custom and extension messages use role `developer` where pi uses `user`.
- **Tool schemas.** `getAllTools()` returns `parameters` as schema objects exposing `.toJsonSchema()`, not plain JSON schema. MCP tools carry `source: "mcp"`.
- **OMP 19.2 TUI.** The loader parses every import in the extension graph (static, dynamic with a literal specifier, and type-only) and refuses `@earendil-works/pi-tui` outright, including through dependencies such as `@estebanforge/pi-tui-dialogs`. Renderers return `{ render(width) }` rows objects (`src/omp/rows.ts`), OMP pickers use `ctx.ui.select` with `{ label, description }` options (`src/omp/pickers.ts`), and pi-only UI loads through run-time specifiers (`src/omp/legacy-ui.ts`). Text-width helpers live in `@oh-my-pi/pi-tui/text/width` (`truncate`, `wrap`, `visibleWidth`).
- **Builtin tools differ.** `read` takes a `path:START-END` selector instead of offset/limit. There is no `ls`; listing a directory is `read` on it. OMP's `find` is a semantic search; the glob equivalent is `glob`. `edit` is hashline-based. Never register tools that shadow OMP builtins.
- **Subagents.** OMP re-runs the extension factory for every subagent session in the same process, with shared module state and a process-wide provider registry. Process-lifetime resources (drivers, MCP server, session store) must be singletons with refcounted teardown. Use `ctx.agent.kind === "main"` for once-per-process side effects.
- **One-shot model calls.** Compaction, branch-summary and title calls reuse the live session id without `cacheRetention: "none"`. `/btw` side turns use session ids containing `:side:`. Neither may bind an agy conversation.
- **Approval.** Read OMP's approval settings (`tools.approvalMode`, `tools.approval`, `tools.restrictedFolders`) with `lookup()` from `@oh-my-pi/pi-coding-agent/config/registry`, passing `pi.pi.settings` as the scope.
- **Skills.** `pi.getCommands()` filtered to `source: "skill"` lists the session's real skills. Directory scans miss plugin-provided skills.
- **OMP 19.4 builtins.** Every builtin tool reports `source: "builtin"`, and so do the harness tools `resolve`, `reject`, `propose` and `report_issue`, with path `<builtin:NAME>` (19.1 reported them as `source: "extension"` with path `<extension:NAME>`). `omp --tools <unknown>` prints the full list (`Built-in tools: …. Other registered tools: ….`), settings-gated builtins included; `smoke:omp` classifies every name on it.
- **`/handoff`.** OMP requests the handoff document as a side turn (session id `<id>:side:<hex>`) that keeps the session's tools on `context.tools` and sets `toolChoice: "none"`, so the reply must be text. `runEphemeralTurn({ tools: false })` also sets `toolChoice: "none"`, with no tools.
- **MCP listings.** The default system prompt carries a generated `## MCP Tool Commands` section: `Run each as a command with the bash tool.`, then `- ` bullets and an optional `Additional mounted MCP tools omitted:` line. Mount changes arrive in the transcript as a `<system-notice>` whose first line is `Tool command inventory changed.`, with ``- `mcp__…` — …`` bullets for added tools and removed ones under an `Unavailable; invocations fail:` header.

## Verification

- `npm run typecheck`: TypeScript against upstream pi dev dependencies.
- `npm test`: upstream Vitest suite plus `tests/omp/*.test.ts` (OMP-shaped contexts, schemas, approval tool, singleton teardown).
- `npm run test:bun`: the suite under the Bun runtime, which catches Bun-only failures.
- `npm run smoke:omp`: loads the extension in a real `omp` with no extension discovery and checks that `antigravity/*` models register with zero load errors. Works without `agy`, using the fallback catalog. In a checkout it also runs one offline print-mode turn with `scripts/omp/builtin-tripwire.ts` and fails when that omp lists a builtin `src/omp/tool-catalog.ts` has not classified: the catalog bridges unclassified builtins, so classify each new one there first.
- `bash scripts/omp/smoke-bundle.sh`: builds the marketplace bundle and runs the load smoke on a `package.json` + `dist/` layout with no `node_modules` (needs `bun`).
- `bash scripts/omp/smoke-live.sh`: manual live checklist. Needs an authenticated `agy`; run it before promoting a sync. Keep prompts tiny, because they spend Antigravity quota.

Install dependencies with `npm install --legacy-peer-deps`.

## Live testing safety

- Load the working tree explicitly: `omp --no-extensions -e . …`. Never install this plugin globally to test it.
- Run interactive TUI probes under a throwaway profile (`omp --profile agy-test …`). Pickers such as `/model` write the user's real `config.yml` when Enter is pressed.
- The stream-json engine registers `pi-bridge-<pid>` entries in `~/.gemini/config/mcp_config.json`. After a test, confirm they were swept, and remove only entries your run created.
- The bridge's debug log is at `~/.omp/extensions-data/estebanforge/pi-antigravity-bridge/logs/<date>.ndjson`; enable the full trail with `AGY_DEBUG=1`.
