# How this fork differs from upstream

This fork runs the Antigravity bridge inside [OMP (oh-my-pi)](https://github.com/can1357/oh-my-pi). Features match upstream; the differences below come from how OMP differs from pi. Install and usage: [README](../README.md).

Tested with OMP 19.8.16 and agy 1.6.5.

Security guarantees the fork adds or changes under OMP, each tied to a regression test, are listed in [OMP-security-guarantees.md](OMP-security-guarantees.md), an addendum to upstream's [security-guarantees.md](security-guarantees.md).

Settings, logs and session bindings live under OMP's directories: `~/.omp/agent/antigravity-bridge/` and `~/.omp/extensions-data/estebanforge/pi-antigravity-bridge/logs/`. Model ids leave out the thinking tier (`antigravity/gemini-4-hydrogen`, not `antigravity/gemini-4-hydrogen-low`); choose the tier with OMP's thinking level (`--thinking low`, `--thinking xhigh`, …).

## Differences from upstream

### Approval gate

Upstream gates agy's native commands and file writes by temporarily replacing pi's `bash`, `write` and `edit` tools. Under OMP the bridge leaves OMP's own tools alone and registers one extra tool, `antigravity_native_approval`, that OMP's approval system decides on:

- agy's `run_command` is treated as a command (OMP's `exec` tier); file creation and edits as writes. With `approvals.gateTools: "all"`, native file reads (`read_file`, `view_file`) use OMP's `read` tier and mirror `tools.approval.read`, while other native tools use the `write` tier and show their arguments in the prompt.
- OMP's prompt shows what agy wants to do: the command, or the file and a short diff.
- `always-ask-cached` grants and `tools.restrictedFolders` apply to agy's writes.
- Your `tools.approval` policies for `bash`, `write` and `edit` apply to the matching agy action (`run_command`, file creation, edits) under `approvals.mode: inherit`, unless you set a policy for `antigravity_native_approval` itself, which wins.
- agy's own permission requests follow the gate. While the gate is on, `skipPermissions` no longer auto-allows them: `approvals.mode: allow` allows, `deny` denies, and `ask` opens the ACP permission dialog (headless runs deny). `inherit` allows them only when OMP itself would not gate (yolo mode, no restrictive policy, no restricted folder) and otherwise opens the dialog. When agy asks for an action OMP already prompted for, you may be asked twice.

`approvals.mode` (or `AGY_APPROVALS_MODE`) accepts `inherit`, the default under OMP: OMP's approval mode decides. `allow` and `deny` still force a decision (they do not consult your `tools.approval` policies), except that a file in a `tools.restrictedFolders` folder still prompts under `allow`, because OMP's restricted-folder check overrides a tool's `allow`. With `approvals.gateMode: auto` (the default) the gate turns on when OMP's approval mode is anything other than `yolo`, when `tools.restrictedFolders` is set, or when `tools.approval` sets `bash`, `write`, `edit`, `antigravity_native_approval` (or `read`, when `approvals.gateTools: "all"`) to `prompt` or `deny`.

Whether the gate is on is decided when a session starts; after changing OMP's approval mode, start a new session for the gate to follow it.

OMP's plan mode does not see agy's writes, because they never pass through OMP's tools. Use `readOnly` (`/agy readonly on`) when agy must not write.

### System prompt

With `systemPrompt: on`, agy receives the parts of OMP's system prompt it can use:

- your context files (AGENTS.md and similar) and the list of directories with their own rules;
- the additional workspace directories, when you added any;
- the skills list, pointed at the bridge's `activate_skill` tool (left out when the bridge offers no skills);
- the always-apply rules;
- the text you appended with `--append-system-prompt`, `APPEND_SYSTEM.md`, or per-model instructions using the default `at: append` placement.

Everything else in OMP's default prompt is left out (including per-model instructions anchored to OMP's built-in template slots) because agy cannot follow it: the tool and harness instructions, the domain-rule list, the workstation summary, the workspace tree, the eval helper notes, and OMP's generated `## MCP Tool Commands` bash list (those tools already ride `bridge_tool_info` / `bridge_call_tool`, while `## MCP Server Instructions` are kept). A subagent's own prompt (its role, context, working-tree limits and completion instructions) is sent to agy as is. If you replaced OMP's system prompt with your own (a custom prompt or a `SYSTEM.md` template), it is sent to agy as is.

`systemPrompt: off` applies to the agent's own turns only. OMP's one-shot calls (session titles, compaction and branch summaries) always send their system prompt, because it holds their instructions.

OMP sends your latest message, plus any notices it attached after it, as the prompt (compacting `mcp__*` entries in OMP's `tool-command-mount-notice` `<system-notice>` into one summary line so large MCP servers do not exhaust the ACP message budget on Turn 1). With `digest: on` (the default), the earlier conversation reaches agy as a context summary, which does not repeat that message. After `/compact` or a branch return, OMP's summary goes into the context summary rather than the prompt.

After compaction the bridge starts a fresh agy conversation. Its summary can use all the space the prompt leaves, instead of the usual 24,000 characters on ACP or 8,000 on stream-json. The bridge counts the system prompt, attachment notes, staged paths and omission notices when fitting the summary. The stream-json prompt limit stays at 25,000 bytes.

OMP's `snapcompact` stores the middle of the old history as images. The bridge sends those pages in order. Pages that do not fit move to disk, and the summary lists their paths. On stream-json agy's own file viewer opens the staged pages and user attachments. On ACP the bridged `read` tool must be available (`bridgeTools: all`) and the turn must allow tool calls. If no reader is available, the summary says so and ships once without the missing pages. If staging fails or the summary itself does not fit, the bridge retries delivery on a later turn, even with ordinary digests off.

ACP has two separate limits:

- **160,000 UTF-8 bytes for prompt and context text together.** On agy 1.6.0 the model answered the trailing question at 190,000 bytes but missed it at 192,000 with both mixed and multibyte text. The bridge shrinks the digest to leave room for the question. A `/handoff` can use all the remaining space. If the prompt alone exceeds the text budget, it still ships as written, without a digest and with a warning.
- **3 MiB for the serialized frame**, including images. The bridge moves older images out of the frame first. A prompt that still exceeds this limit fails visibly.

With `handoff: sync`, if the history no longer fits, the bridge switches to a digest until compaction. A fresh conversation can use the entire remaining text budget for that digest. With digests disabled and no compaction summary due, the turn fails rather than silently dropping the history.

### OMP's own tools

On the ACP engine agy calls OMP's file tools directly, as upstream does with pi's: `read`, `bash`, `edit`, `write`, `grep`, `find` and OMP's `glob`; on stream-json it uses its own file tools instead. OMP's other builtins that only run inside OMP, such as `ask`, `task`, `todo`, `wait`, `lsp`, `eval`, `web_search`, `ast_edit`, `debug`, `context_notes`, `memory_edit`, `goal` and `yield`, normally run through `bridge_tool_info` and `bridge_call_tool` on both engines (`/agy bridge all` or `codemode`). `checkpoint`, `rewind` and `new_context` are never offered, because they rewrite OMP's transcript while agy keeps its own copy of the conversation. A bridged `task` call gets the same wait as other subagent tools (`escalateLongToolsMs`, two minutes by default).

OMP runs a `bash` command in the foreground for up to 60 seconds and then moves it to the background, so a longer command agy runs through the bridge returns `[backgrounded as <job> …; result arrives as follow-up]` instead of its output. agy can collect the result with OMP's `wait` tool through `bridge_call_tool`, or end its turn: OMP then sends the job's completion notice as the next message, and the bridge passes it to agy.

### Skills

The `activate_skill` catalog is the session's real skill list, including skills from installed plugins, and leaves out skills OMP hides from the model. It follows the skills list in OMP's system prompt: when OMP lists no skills there (every skill hidden, or no active tool can read `skill://`), the bridge offers none. If you replaced OMP's system prompt with your own, the bridge cannot tell and offers every skill.

### Staged-home paths

agy names its own files (brain artifacts, linked config directories such as skills) through the private home the bridge stages for it, and that home is removed when OMP exits. When agy passes such a path to a bridged tool after a restart, the bridge points it at the same file under the shared `~/.gemini` instead. This applies only to path arguments (`path`, `file_path`, `cwd`, `uri`, ...), shell commands and the file headers of an `edit` input, and only while the staged home is gone: a live home still resolves through its own links. File contents, code and prompts that quote such a path, the bare link paths themselves (with or without a trailing `/`), paths with a `..` segment and files private to the home (its `config/mcp_config.json`) are left as written. Each rewrite is logged as `staged-path-canonicalized` with the path before and after (`AGY_DEBUG=1`).

### Requests without tools

A request that disables tools (`toolChoice: "none"`, as OMP's `/handoff` sends) cannot run a tool loop, so a bridged tool call agy makes during it gets an error result telling it to answer in text, and the prompt says the same. agy's own native tools are not blocked by this; with the approval gate on they still need approval.

### Native tool steps

OMP shows an Antigravity reply as one message, and anything an extension adds while that message is streaming waits until it ends. Cards for agy's native tool steps (ACP engine) and bridge poll runs would therefore all appear below the finished reply. Under OMP the bridge writes each step into the reply's thinking instead: a `✓`/`✗` line with the tool name and its file or command, plus the diff for an edit, in the order the steps ran, so the reply's text stays directly above the input. Hide thinking and the steps are hidden too. A poll run shows only in the footer while it lasts; the polled tool's result arrives as a normal OMP tool card.

`/agy steps cards` (or `acp.nativeSteps: "cards"`, `AGY_NATIVE_STEPS=cards`) brings back the separate cards, drawn below the reply (including shell cards with output tails, exit codes and durations for `run_command`). Cards from either setting, and from earlier sessions, are kept out of the model's context and redrawn on resume.

### Dialogs

The `/agy` settings menu, the first-run engine picker and the `/agy artifacts` and `/agy tasks` browsers use OMP's own selector instead of upstream's framed dialogs. In the settings menu, Enter cycles the highlighted setting to its next value (or opens the engine picker from **Switch engine**). Nothing is saved while you cycle: when you leave the menu with changed values (Esc, or **Switch engine**), it lists them and asks to **Save changes**, **Discard changes** or **Keep editing** (Esc in that prompt keeps editing). Rescan is a row in the artifact and task browsers.

### Model-switch notice

The notice about switching into an Antigravity model mid-session appears when you send the next prompt, not at the moment you pick the model.

### Subagents

Subagents can use Antigravity models and the bridged tools. All sessions in one OMP process share one bridge; each session keeps its own agy process and tool catalog, and the bridge shuts down when the last session ends. Model calls OMP does not tie to a known session (advisors, subagents running on worker threads) use the main session's agy process and tools: they wait for its open turn, and on the stream-json engine each switch between their conversation and the main session's restarts that agy process.

On the stream-json engine each session's agy reaches the bridge through its own isolated home. If agy refuses `--gemini_dir` or `AGY_AGENTS_ROOT` is set, every agy reads the one global `pi-bridge-<pid>` entry instead, and the bridge cannot tell which session a call comes from: while two sessions are mid-turn at once it refuses their bridged tool calls and lists no tools.

### Messages from other agents

OMP lets agents message each other (it labels this IRC): another omp instance on the machine (`task.crossInstance`, on by default) or a subagent's parent. OMP hands these to the model as user messages in its own template. The bridge labels each one for agy as coming from that agent, not from you; a note from another session also says it does not change your request. A peer message that lands while agy waits on a bridged tool still reaches it right away, but it no longer gets the "you sent this; it supersedes the current plan" framing that your own mid-turn messages get. To stop sessions messaging each other at all, set `task.crossInstance: false`.

### One-shot calls

Compaction, title and branch-summary calls use throwaway conversations. With an isolated stream-json home they run in separate processes without bridged tools. On ACP they wait for the session's open turn to end. When the approval gate is on, a native action requiring approval goes to the session with an open turn and is denied if the bridge cannot identify one.

### Side questions

OMP 19.8.2 and newer can offer `read`, `grep` and `glob` to `/btw`. On ACP and isolated stream-json, each read-enabled question gets its own agy process and a temporary route on the existing listener. Only the offered, active, visible builtins in `bridgeTools: all` are available through that route. OMP runs the lookup, and the bridge returns the result to the waiting question without resuming or changing the main conversation. A follow-up gets OMP's topic history, not a persistent agy binding.

The private home excludes inherited MCP servers and asks agy to deny native file changes and commands. The read-only restriction on bridged tools is enforced by the bridge; agy's native tools are not an OS sandbox. Without a read-enabled side request or an isolated home, the bridge asks for text and refuses bridged calls instead of waiting for results OMP cannot deliver.

### Web tools

`agy_web_search` and `agy_read_url` (off by default; `/agy web on`) accept an answer only when agy actually ran that tool's own native step: `search_web` for a search, `read_url_content` for a URL read. agy 1.5.14 never offers `read_url_content` to a headless run, so on that version `agy_read_url` fails with "refusing it as unverified" instead of returning text agy found through search. `agy_web_search` works.

