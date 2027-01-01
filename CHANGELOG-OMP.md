# Changelog (OMP patch stack)

Changes this fork carries on top of upstream `@estebanforge/pi-antigravity-bridge`, one section per release tag (`v<upstream-version>-omp.<N>`). New entries go under Unreleased. Entries marked `[upstreamable]` are host-independent fixes offered upstream; once upstream ships one, the release that drops it lists it under Dropped.

## Unreleased

_No unreleased changes._

## v1.24.11-omp.1 - 2027-01-01

Upstream base: 1.24.11.

- omp: resolve Windows `taskkill.exe` via an absolute trusted `SystemRoot`/`WINDIR` path in `trackAgy` exit cleanup so workspace binaries are never executed, and scope codemode native-tool denial policies per realm member so prewarmed sessions cannot deny other sessions or survive reload (spawn, runtime, approval gate) [upstreamable]
- omp: tested with OMP 19.9.2 and agy 1.6.7; CI installs OMP 19.9.2 (packaging, docs)

## v1.24.10-omp.2 - 2027-01-01

Upstream base: 1.24.10.

- omp: support OMP forced single-tool structured-output side requests (such as `job_widget`'s `respond` tool) on the sealed isolated ACP lane by instructing JSON output and projecting valid JSON objects into synthetic `toolCall` blocks, and suppress noisy TUI toasts for `nested-completion-tools-unsupported` refusals already returned to the caller (provider, isolated, ui)

## v1.24.10-omp.1 - 2027-01-01

Upstream base: 1.24.10.

- omp: forward foreign nested-completion route metadata through OMP's oneshot wrapper (and bypass `OneshotDriver` while a `stream-json` parent turn is parked) so nested ephemeral calls isolate on both engines instead of preempting or running unsealed, while keeping tool-bearing OMP worker-thread subagents (`getToolContext`) and matching legacy no-`sessionId` continuations off the nested-completion refusal/oneshot path (runtime, oneshot, provider)
- omp: wire mid-turn ACP user steering to OMP's `options.liveSteering` channel (`src/omp/live-steering.ts`) so Enter steers cancel at safe tool boundaries without triggering on Ctrl+Enter follow-ups (acp, steering)
- omp: skip ACP `session_start` prewarm in OMP worker-thread subagent realms and fail-closed read-only/plan/unready-gate sessions (acp, runtime)
- omp: invalidate cached folded lean system-prompt pins when leaving folded mode, populate the `/agy` `AskAntigravity model` picker from discovered model slugs instead of retired aliases, and reject present non-array `Subagents` fields in codemode exemption rules (provider, settings, codemode) [upstreamable]
- omp: tested with OMP 19.9.1 and agy 1.6.7; CI installs OMP 19.9.1 (packaging, docs)

## v1.24.7-omp.1 - 2026-12-29

Upstream base: 1.24.7.

- omp: detect uncarried mid-park OMP `developer` notices in `planHistorySync` (`new-developer-during-turn`) so both OK and stalled ACP sync continuations invalidate instead of checkpointing past them, honor invalidated sync rebuilds on immediate `toolResult`-tailed retries, preserve `STALL_RETRY` and late-redelivery clean-stall exclusions across re-parked tools, and keep terminal refusal/limit error text during stall cancel grace (sync, acp) [upstreamable]
- omp: tested with OMP 19.8.16 and agy 1.6.5; CI installs OMP 19.8.16 (packaging, docs)

## v1.24.6-omp.1 - 2026-12-29

Upstream base: 1.24.6.

- omp: update `/agy inactivity` help copy, settings picker text, and README defaults for the 10-minute inactivity timeout and `read_file` in lean-agent mode, and verify deferred ACP stalls cancel in place with retryable wording (settings, docs)
- omp: fail-close late and cross-session ACP `session/request_permission` and `elicitation/create` requests (during cancel grace, abort, or after another session starts), keep explicit user aborts ahead of late `end_turn` replies, and require matching `conversationId` ownership for multi-session realm approvals (acp, runtime) [upstreamable]
- omp: preserve retryable timeout wording on silent resumed stream-json stalls so host auto-retry still fires after clearing a dead binding (provider) [upstreamable]
- omp: enforce native tool restrictions in `/btw` read-only side homes via `side-guard.mjs` under `approvals.gateTools: "all"` and lean-agent `read_file` mode (allowing `read_file` only for validated offloaded brain paths when `read` is authorized), and align the `/btw` lean prompt (side-reads)

## v1.24.5-omp.1 - 2026-12-28

Upstream base: 1.24.5.

- omp: render upstream ACP shell cards (command prompt, tail preview, exit note, duration, and background) in the shared card renderer for both OMP and pi (display)
- omp: support `approvals.gateTools: "all"` in the OMP approval gate and `antigravity_native_approval` tool (`read` tier for native reads, argument preview for other native tools), and wire `gate-tools` and `acp-elicitation` toggles in the shared settings menu (approval gate, settings)
- omp: adapt `/agy sessions` import to OMP's `newSession` and `SessionManager` API (`setSessionName` and post-`newSession` binding when `withSession` is absent) (sessions)
- omp: inline `typebox/*` submodules such as `typebox/value` in the marketplace bundle while keeping bare `typebox` external for OMP's host facade (packaging)
- omp: keep malformed known mutating tools fail-closed under `approvals.gateTools: "all"`, scope approval-hook deduplication by surface/conversation/tool/arguments, and route duplicate replay `toolCallId` updates to the active renamed call (approval gate, sessions) [upstreamable]
- omp: convert fork relative imports to explicit `.ts` specifiers matching upstream's module convention (packaging)
- omp: tested with OMP 19.8.15 and agy 1.6.4; CI installs OMP 19.8.15 (packaging, docs)

### Dropped (now shipped upstream)

- omp: upstream 1.24.1 adopted `shouldKeepHome` and stale-start settlement guards in `AcpDriver` / `AcpConnection` to coordinate deterministic `--gemini-dir` staged homes across failed-init retries. The fork keeps only the immediate `!child.pid` pre-spawn release guard in `AcpConnection.start()` for Bun spawn errors.

## v1.23.12-omp.2 - 2026-12-22

Upstream base: 1.23.12.

- omp: arm per-tool bridge escalation timers on dispatch and fail undispatched queued parallel calls when a turn closes instead of stranding them as running escalations (tools) [upstreamable]
- omp: tested with agy 1.6.2 (docs)

## v1.23.12-omp.1 - 2026-12-22

Upstream base: 1.23.12.

- omp: coordinate staged ACP home ownership across failed-init retries and release pre-spawn or exited `initialize` failures immediately, so a dying child never deletes a queued retry's `--gemini-dir` and Bun spawn errors leave no stale home behind (isolation) [upstreamable]
- omp: keep `/btw` read-only staged-home isolation intact across `AcpDriver`'s stable-home respawns and refresh side hooks atomically (side questions)
- omp: add MCP `readOnlyHint` annotations for verified OMP read-only builtins (`read`, `grep`, `find`, `glob`), sort command-derived skills deterministically by codepoint, and preempt parked turns before `/tree` branch summaries (tools, skills, compaction)
- omp: tested with OMP 19.8.9 and agy 1.6.1; CI installs OMP 19.8.9 (packaging, docs)

## v1.23.9-omp.1 - 2026-12-20

Upstream base: 1.23.9.

- omp: tested with OMP 19.8.6 and agy 1.6.1; CI installs OMP 19.8.6 (packaging, docs)

## v1.23.8-omp.1 - 2026-12-20

Upstream base: 1.23.8.

- omp: register OMP-native `thinking` effort ladders for `antigravity/*` models so `xhigh` is selectable on supported models and unsupported tiers like `minimal` are not advertised (models)
- omp: tested with OMP 19.8.4 and agy 1.6.1; CI installs OMP 19.8.4 (packaging, docs)

## v1.23.7-omp.1 - 2026-12-18

Upstream base: 1.23.7.

- omp: verify that stream-json actually discovers the requested private MCP home instead of trusting `--version`, which can ignore unknown flags (isolation) [upstreamable]
- omp: `/agy` points to an OMP restart for extension changes that `/reload` cannot apply (settings)
- omp: `/btw` can use OMP's read-only tools without waiting behind the main turn or consuming its tool results (side questions)
- omp: cancelled `/btw` reads stop without a shutdown error; ACP failures show the usual warnings, and malformed or read-only hook files no longer block side questions (side questions)
- omp: tested with OMP 19.8.2 and agy 1.6.0; CI installs OMP 19.8.2 (packaging, docs)

### Dropped (now shipped upstream)

- omp: upstream now handles friendly ACP stall and timeout notifications. The fork keeps error logging and its message-budget warnings.

## v1.23.6-omp.1 - 2026-12-18

Upstream base: 1.23.6.

- omp: ACP now fits up to 160,000 UTF-8 bytes of prompt and context together, up from 96,000. This gives handoffs, compaction summaries and sync history more room without changing the normal digest cap or the 3 MiB frame limit (context)
- omp: `task` uses the configurable delegation wait, and ACP keeps its pending-tool stall protection during native notification waits (tools)
- omp: the ACP message-cut probe now measures the combined UTF-8 size of the reference and question, supports mixed and multibyte text, and reports a miss when the reply quotes the marker without answering the question (diagnostics)

## v1.23.4-omp.1 - 2026-12-16

Upstream base: 1.23.4.

- omp: tested with OMP 19.7.0 (CI installs it) and agy 1.5.32: normal turns, bridged tools, snapcompact summaries on both engines and side-turn requests reach the provider as on 19.6.1 (packaging, docs)

## v1.23.3-omp.1 - 2026-12-15

Upstream base: 1.23.3.

- omp: tested with agy 1.5.31 (packaging, docs)
- omp: `docs/OMP-security-guarantees.md` adds the security guarantees the fork introduces or changes under OMP to upstream's table, each mapped to the regression test that pins it: the OMP approval tool and its fail-closed paths, harness tools never bridged, shared-process token isolation, staged-home path limits, labeled peer messages, hidden skills (docs)

## v1.23.2-omp.9 - 2026-12-14

Upstream base: 1.23.2.

- omp: tested with OMP 19.6.1 (CI installs it): normal turns, snapcompact summaries, `/handoff`, compaction and `/btw` side-turn requests reach the provider as on 19.6.0 (packaging, docs)

## v1.23.2-omp.8 - 2026-12-14

Upstream base: 1.23.2.

- omp: messages from other agents (OMP's agent messaging, labeled IRC) reach agy labeled as that agent's note and not the user's request; before, one that arrived while agy waited on a bridged tool was framed as the user's message superseding the current plan, so agy acted on another session's status note (context)

## v1.23.2-omp.7 - 2026-12-14

Upstream base: 1.23.2.

- omp: on stream-json, a snapcompact summary's pages and images you attach are staged for agy to open with its own file viewer, which shows it the pixels; before, the pages were withheld because stream-json does not bridge OMP's `read`, and attachment notes pointed agy at that unavailable tool (context)
- omp: a compaction summary agy already has is not sent again when OMP's provider image limit later drops some of its pages from the request; before, the changed message read as a new summary and was re-sent (context)

## v1.23.2-omp.6 - 2026-12-13

Upstream base: 1.23.2.

- omp: on stream-json, the fresh agy conversation after a compaction gets as much of the summary as fits under the 25,000-byte prompt limit instead of the usual 8,000 characters; before, it saw only the start of a long summary (context)

## v1.23.2-omp.5 - 2026-12-13

Upstream base: 1.23.2.

- omp: tested with OMP 19.6.0 (CI installs it): the requests OMP sends the provider match 19.5.1 apart from one new `git://` line in the system prompt, and a snapcompact summary arrives in the same shape (packaging, docs)

## v1.23.2-omp.4 - 2026-12-13

Upstream base: 1.23.2.

- omp: the digest fit and compaction-summary delivery bookkeeping move out of `src/provider.ts` into `src/omp/digest-shipment.ts` and `src/omp/compaction-delivery.ts`, shrinking the fork's changes to upstream's files; behaviour is unchanged (provider)

## v1.23.2-omp.3 - 2026-12-13

Upstream base: 1.23.2.

- omp: the fork's contributor guidance and README now describe it as OMP compatibility fixes plus OMP improvements; upstream files may change as much as an improvement needs, and CI's footprint warning reads as a sync-cost note rather than a limit (docs)
- omp: the compaction-summary tests wait for their session store's pending writes before removing their temp directory, which fixes the intermittent ENOTEMPTY cleanup failure the earlier retry did not (tests)

## v1.23.2-omp.2 - 2026-12-13

Upstream base: 1.23.2.

- omp: OMP compaction summaries reach agy again: the bridge finds a summary behind the `<system-reminder>` OMP now puts in front of it (and recognises `snapcompact` archives), sends a `snapcompact` summary's archive pages to agy with it, and lets a fresh conversation behind a compaction fill the whole message; before, agy's fresh conversation after a compaction got none of the summary and asked the user to restate the task (context)
- omp: the compaction-summary tests retry removing their temp staging directory, so a transient cleanup error on a CI runner no longer fails a passing test (tests)

## v1.23.2-omp.1 - 2026-12-13

Upstream base: 1.23.2.

- omp: tested with OMP 19.5.1 and agy 1.5.30: CI runs omp 19.5.1, the live smoke defaults to a model agy still offers and runs its approval checks with the bridge off so agy's native write meets the gate, and `docs/OMP.md` explains how OMP's 60-second bash limit reaches agy (packaging, docs)

## v1.23.1-omp.1 - 2026-12-12

Upstream base: 1.23.1.

- omp: guard `RealmSession.claim` against an undefined `AbortSignal` so `session_before_compact` and `session_before_tree` events without a signal do not throw before compaction hooks run (runtime) [upstreamable]
- omp: resolve physical `realpathSync` targets in `tests/tasks.test.ts` `procFdOwners` fixtures so the fake `/proc/<pid>/fd` readlinks match `realpath` on macOS where `os.tmpdir()` sits under symlinked `/var` (tests) [upstreamable]
- omp: adapt OMP ACP message-budget handling, tests, `.omp/AGENTS.md`, and `README.md` to upstream 1.22.1–1.23.1 (`packPromptFrame` image offloading, `backgroundWatch`, `prompt-append.md`, `direct-tools.txt`, and `/agy doctor` account status) (provider, docs, tests)

### Dropped (now shipped upstream)

- omp: replay-wrapper-declaration codemode catalog check for pi 1.9+ (replaced by upstream 1.22.2) (tests) [upstreamable]

## v1.22.0-omp.1 - 2026-12-10

Upstream base: 1.22.0.

- omp: adapt OMP settings, README, and test fixtures to upstream 1.21.4–1.22.0 (`acp.leanAgentOptIn` config/env-only opt-in and `BlockState.model` cost pricing) (settings, docs, tests)
- omp: guard `AskAntigravity` `renderResult` against OMP passing tool `args` (without `keyHint`) as the fourth parameter and honor OMP 19.4.10's `cancelled` render option so collapsed cards render instead of falling back and cancelled cards stop spinning (ask-tool) [upstreamable]
- omp: check both `codemode.description` and the system prompt in `replay-wrapper-declaration.test.ts` so the test stays green on `@earendil-works/pi-coding-agent` 1.9+, which moved codemode's tool catalog into the system prompt (tests) [upstreamable]

## v1.21.3-omp.1 - 2026-12-08

Upstream base: 1.21.3.

- omp: opt non-lean ACP sessions into `_meta.antigravity.eagerMcpServers` on `session/new` and `session/load` so `agy 1.5.26+` (which switched client-configured MCP servers to lazy `call_mcp_tool` loading by default) keeps `pi-bridge` tools declared directly while preserving `call_mcp_tool` in lean-agent mode (acp) [upstreamable]

## v1.21.1-omp.1 - 2026-12-06

Upstream base: 1.21.1.

- omp: preserve OMP's reduced-to-empty system prompt (`""`) through upstream 1.21.0's `planSystemPrompt` and measure mid-session ACP system-prompt update blocks inside the 96,000-byte ACP message budget (provider)
- omp: wrap the generated `PreToolUse` approval hook script in a top-level fail-closed `try/catch` and accept only `"allow"`/`"deny"` decisions so `agy 1.5.25+` (which fails open on hook execution errors or unrecognized decisions) always receives an exit-0 deny (approval-hook) [upstreamable]

### Dropped (now shipped upstream)

- omp: background-task watcher settled-at-arm ignore (replaced by upstream poll-1 baseline in 1.21.1) (background) [upstreamable]

## v1.20.1-omp.1 - 2026-12-05

Upstream base: 1.20.1.

- omp: map `edit_file`'s multi-edit `Edits` array (added in agy 1.5.22) into the approval gate's shadow and OMP approval edits, failing closed on empty or unresolvable chunks (approval-gate) [upstreamable]
- omp: clear the saved stream-json conversation binding when `agy` 1.5.20+ exits with `conversation "<id>" not found` and no model output, so the next turn opens a fresh conversation instead of staying wedged until `/agy clear` (provider) [upstreamable]

## v1.20.0-omp.1 - 2026-12-04

Upstream base: 1.20.0.

- omp: OMP compatibility for upstream 1.18–1.20: handle the `ACP lean agent` row in `/agy` settings (`applySettingsChange`), scope `/agy tasks` and `/agy artifacts` session lookup to the `@lean` key when `acp.leanAgent` is on, and wire `acp.digestMaxChars` into the ACP message-budget digest fitter (settings, commands, provider)

## v1.17.2-omp.4 - 2026-12-03

Upstream base: 1.17.2.

- omp: bridge OMP's pi-side builtins (`ask`, `task`, `todo`, `lsp`, `eval`, `web_search`, ...) to agy through `bridge_tool_info`/`bridge_call_tool` on both engines; `checkpoint`, `rewind`, `new_context` and OMP's harness tools stay unbridged, and `smoke:omp` fails on an unclassified builtin (catalog)
- omp: path arguments into a removed staged agy home resolve to the shared Gemini home it linked, so files agy names after a pi restart open; payloads, live homes, private files, bare link paths and `..` paths stay as written (bridge) [upstreamable]
- omp: honour `toolChoice: "none"`: bridged tool calls are refused in-turn and the model is told to answer in text, so OMP's `/handoff` on ACP no longer fails with "produced no content" (provider) [upstreamable]
- omp: keep each ACP message within 96,000 UTF-8 bytes, since agy 1.5.22 cuts longer ones along with the trailing question: the digest shrinks to fit, an oversized prompt ships alone with a warning, and sync history that no longer fits falls back to the digest flow until compaction (provider, sync) [upstreamable]
- omp: `handoff: sync` counts OMP notices after the user's message as current input, as the prompt does, so that message no longer ships twice and a large prompt no longer moves the session to the digest flow (sync)
- omp: OMP's `/handoff` on ACP may fill the whole ACP message with its context digest instead of the 24k-char per-turn cap (oneshot)
- omp: bridged calls to OMP's `task` tool get the 120 s delegation window before the poll handoff, like pi's subagent tools, instead of the 20 s early ack (catalog)
- omp: drop OMP's `## MCP Tool Commands` prompt section and fold the added `mcp__*` entries of MCP mount notices into one line; those tools ride the bridge pair, and large MCP servers pushed the first turn past the ACP message budget (context)
- omp: a session record written while a store write is in flight is no longer overwritten by the old disk value (sessions) [upstreamable]

## v1.17.2-omp.3 - 2026-12-01

Upstream base: 1.17.2.

- omp: emit `toolcall_delta` with the serialized JSON arguments between `toolcall_start` and `toolcall_end` so streaming argument consumers (OMP's `edit` tool via `openArgStream`) receive the payload instead of parsing an empty buffer (provider) [upstreamable]

## v1.17.2-omp.2 - 2026-12-01

Upstream base: 1.17.2.

- omp: each release commits its `CHANGELOG-OMP.md` section to main (`changelog: <tag> [skip ci]`, pushed atomically with the tags, which point at that commit) and its GitHub release notes list the release's new entries; needs the `RELEASE_TOKEN` secret, and without it the merge commit is tagged as before. `node scripts/omp/changelog.mjs cut` catches up by hand. The changelog is backfilled into sections for every release since `v1.13.1-omp.1`, with the two patch commits that shipped without an entry and the entries upstream absorbed restored under Dropped (release)

## v1.17.2-omp.1 - 2026-12-01

Upstream base: 1.17.2.

- omp: OMP compatibility for upstream 1.16–1.17: fold native ACP file reads/edits into compaction `preparation.fileOps` in both inline mode (lightweight non-display custom entry) and cards mode (`custom_message` details), omit the unused `antigravity` replay wrapper tool on OMP ACP (OMP ignores pi 1.x `prepareLoadout`/`exposure`), and admit OMP's `glob` builtin directly in ACP `bridgeTools: "all"` (compaction, catalog)
- omp: harden the approval gate and one-shot turns: non-first realm sessions stage the OMP approval hooks whenever they are missing (atomic script rename), OMP stream-json one-shot and `/btw` turns fail closed while the gate is unavailable, and persisted native-event payloads are validated before they feed compaction file lists, Windows brain-artifact paths included (approval, oneshot, compaction)

## v1.15.1-omp.6 - 2026-11-30

Upstream base: 1.15.1.

- omp: OMP one-shot calls (titles, compaction and branch summaries) send their system prompt even with `systemPrompt: off`; it holds their instructions, and without it agy treated the material as a task, so OMP 19.2 title calls ran the session's work with native tools and returned no title (oneshot)
- omp: the `/agy` settings menu no longer saves on Esc: cycled values stay local and leaving with changes asks Save / Discard / Keep editing, so browsing the menu cannot rewrite `config.json` (load)
- omp: defer the ACP idle stall up to the 30-minute cap while agy-native async work (`invoke_subagent`, `send_message`, `swarm`, `schedule`, backgrounded `run_command`/`run_workflow`, or active `manage_subagents` list) or post-thought buffered tool-call generation is running, expose `inactivityTimeoutMin` via `/agy inactivity` and the `/agy` settings menu, and format ACP `stall`/`timeout` warning toasts with the full message instead of raw event names (acp) [upstreamable]

## v1.15.1-omp.5 - 2026-11-27

Upstream base: 1.15.1.

- omp: stamp `usage.contextTokens` with the corrected total on finished turns, so OMP's auto-compaction and overflow check stop reading agy's multi-inference billing sums as context; upstream's clamp only covered sums past the full window, leaving 85-100% to trigger phantom compactions (usage)
- omp: keep the ACP idle guard from killing agy while one of its native tool calls is still open (agy sends no frames during a long foreground command); the turn waits up to 30 minutes of silence in that case, then stalls as before (acp) [upstreamable]
- omp: a background-task watcher armed right after a turn ignores tasks that already finished in-turn (no holder, log idle), instead of waking the model to report them; reload re-arms still report tasks that finished while OMP was down (background) [upstreamable]
- omp: write ACP and stream-json stall and timeout events to the default error-only log, keeping the toast (logging) [upstreamable]

## v1.15.1-omp.4 - 2026-11-27

Upstream base: 1.15.1.

- omp: show each `/agy` settings row's current value in its label on OMP 19.2: OMP's selector hides option descriptions once the list overflows, so Enter cycled values with no visible change (load)

## v1.15.1-omp.3 - 2026-11-27

Upstream base: 1.15.1.

- omp: load on OMP 19.2, which refuses `@earendil-works/pi-tui` anywhere in an extension's import graph: tool and card renders return width-wrapped rows objects, the `/agy` settings menu, engine picker and artifact/task browsers use OMP's native selector, and the pi dialog kit loads only under pi (load)
- omp: keep OMP 19.1 text wrapping by falling back from `/text/width` to the old root helper; CI tests 19.2.1 and the pi-only legacy modules are structurally typed (load)
- omp: add the `smoke:pi` npm script the contributor guides document; it runs `scripts/smoke-in-pi.sh` (packaging) [upstreamable]

## v1.15.1-omp.2 - 2026-11-25

Upstream base: 1.15.1.

- omp: the upstream sync accepts a hand-resolved conflict whose `upstream` branch was pushed ahead of main, instead of refusing it as a squash-merged sync before the pending-branch check, so the workflow opens the sync pull request (sync)

## v1.15.1-omp.1 - 2026-11-25

Upstream base: 1.15.1.

- omp: sync upstream by merging it into main instead of rebasing the fork onto it: main is never rewritten, sync pull requests are merged (with a merge commit) and released like any other, Promote sync is retired, and the sync refuses to run once main stops containing upstream (sync)
- omp: shrink the fork's changes to upstream files: one `src/omp/index.ts` import in `extensions/index.ts`, OMP config knobs in `src/omp/config.ts`, and one-line hooks (`src/omp/extension.ts`, `isOmpSummaryText`, `ompReexecArgs`) for the factory, prompt and re-exec branches; CI reports the footprint (`scripts/omp/fork-diff.sh`) and warns when a pull request grows it (sync)

## v1.13.3-omp.2 - 2026-11-23

Upstream base: 1.13.3.

- omp: release every pull request merged into main once CI passes on the merge commit, with the next `v<version>-omp.<N>` tag, `latest`, a GitHub release and the marketplace bundle; `skip-release` opts a pull request out (release)

## v1.13.3-omp.1 - 2026-11-23

Upstream base: 1.13.3.

- omp: route OMP subagents through upstream's realm runtime: unknown session ids ride the main session, one-shot calls and side turns get their own agy process, worker-thread realms tag their per-pid files (runtime)
- omp: point installs at the trozzelle/omp-plugins marketplace (docs)
- omp: replace upstream's README with a distilled OMP README; the sync keeps the fork's README and flags upstream doc changes (docs)
- omp: rewrite the README in plain prose, correct `AGY_EXTRA_ARGS` (it applies to `AskAntigravity` runs only) and document the agy version floors, setting values and `/agy` commands (docs)
- omp: native-event sinks may return text the provider appends to the reply's thinking at the step's position, for started, completed and failed steps alike (cards) [upstreamable]
- omp: show agy's native ACP steps as trace lines in the reply's thinking, in order, instead of cards OMP queues below the finished reply; `acp.nativeSteps` / `AGY_NATIVE_STEPS` / `/agy steps inline|cards` keeps cards available (cards)
- omp: keep native-event and poll-run card messages out of the model's context; OMP sends custom messages as developer messages regardless of `excludeFromContext` (cards)
- omp: rebase onto upstream 1.13.3: the prompt reads upstream's trailing user run with OMP developer messages and summaries, and the activate_skill catalog tolerates a host without a command list (sync)

### Dropped (now shipped upstream)

- omp: flush session bindings before shutdown (sessions) [upstreamable]
- omp: share one bridge runtime across subagent sessions (runtime)
- omp: re-execute agy `read_file` steps as native reads (re-exec) [upstreamable]
- omp: fail closed on agy's own permission requests while the approval gate is on: skipPermissions no longer auto-allows them, approvals.mode allow/deny decide, ask/inherit park on the permission dialog; permission log events carry the tool identity (approval) [upstreamable]

## v1.13.1-omp.5 - 2026-11-21

Upstream base: 1.13.1.

- omp: publish an OMP marketplace catalog and a self-contained bundle with each release, so `omp plugin upgrade` picks up new releases (release)

## v1.13.1-omp.4 - 2026-11-21

Upstream base: 1.13.1.

- omp: maintain a moving `latest` release tag and publish a GitHub release on promotion (release)

## v1.13.1-omp.3 - 2026-11-21

Upstream base: 1.13.1.

- omp: resolve /agy tasks and /agy artifacts from the session's bound conversation, not the ACP driver's last settled session that auxiliary calls overwrite (commands)
- omp: make `/agy tasks tail <id>` reachable: the tasks branch no longer treats its own subcommand word as the first argument (commands) [upstreamable]
- omp: track agy 1.5.14 subagent spawns (`step_type: subagent`) on stream-json so `/agy subagents` lists them like on ACP (stream-json) [upstreamable]

## v1.13.1-omp.2 - 2026-11-21

Upstream base: 1.13.1.

- omp: draw command output in expanded native-event cards without carriage returns or control bytes (cards) [upstreamable]
- omp: finish a call whose signal is already aborted as aborted and log it at debug instead of a driver-start-failed error (provider) [upstreamable]
- omp: count each bridge_poll_result poll once in the poll-run card instead of on both its started and completed events, and attribute a failed poll to its call (cards) [upstreamable]
- omp: verify each web run on its own tool's step: `agy_read_url` answered only by `search_web` (agy 1.5.14 never offers `read_url_content` headlessly) is refused as unverified instead of returned as a page read (web-tools) [upstreamable]

## v1.13.1-omp.1 - 2026-11-21

Upstream base: 1.13.1.

- omp: add fork guidance and ignore rules (repo)
- omp: package as omp-antigravity-bridge with a standalone test harness (packaging)
- omp: hoist ACP activity helpers out of the switch and sort ACP cleanup listings for Bun (runtime) [upstreamable]
- omp: detect the OMP host and load without generateDiffString or registerEntryRenderer (load)
- omp: upstream sync automation, CI workflows, load smoke and live checklist (sync)
- omp: read OMP's system prompt, tools and developer-role messages (context)
- omp: flush session bindings before shutdown (sessions) [upstreamable]
- omp: keep OMP one-shot calls and side turns off the session's conversation and recognise OMP compaction summaries (compaction)
- omp: share one bridge runtime across subagent sessions (runtime)
- omp: send real tool schemas to agy, match OMP MCP tools in `mcp` mode, never bridge OMP harness tools (catalog)
- omp: re-execute agy `read_file` steps as native reads (re-exec) [upstreamable]
- omp: re-execute agy read steps on OMP `read` selectors, `list_dir` on `read`, `find_by_name` on `glob`, without the pi-only reasoning argument (re-exec)
- omp: draw native-event and poll-run cards as display-only messages (cards)
- omp: dedicated approval tool deferring to the host approval mode; approvals.mode inherit; gate auto and ACP permission policy follow host approval settings (approval)
- omp: build the activate_skill catalog from the session's skill commands (skills) [upstreamable]
- omp: show the first-run engine picker and the model-switch handoff toast, skip patch-cleanup (ui-events)
- omp: claim AskAntigravity at import time so pi-ask-antigravity defers in any load order under OMP's batch loader (interop)
- omp: print /agy doctor to stdout in headless print mode (doctor) [upstreamable]
- omp: document installing and using the bridge with OMP (docs)
- omp: keep the user's message and OMP summary messages out of the digest (context)
- omp: fail closed on agy's own permission requests while the approval gate is on: skipPermissions no longer auto-allows them, approvals.mode allow/deny decide, ask/inherit park on the permission dialog; permission log events carry the tool identity (approval) [upstreamable]
- omp: point agy at activate_skill only once the bridge serves it (context)
- omp: wire the OMP approval gate and session teardown beside upstream's blocks instead of inside them (runtime)
