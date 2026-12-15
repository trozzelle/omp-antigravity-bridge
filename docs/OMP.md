# How this fork differs from upstream

This fork runs the Antigravity bridge inside [OMP (oh-my-pi)](https://github.com/can1357/oh-my-pi). Features match upstream; the differences below come from how OMP differs from pi. Install and usage: [README](../README.md).

Tested with OMP 19.6.1 and agy 1.5.31.

Security guarantees the fork adds or changes under OMP, each tied to a regression test, are listed in [OMP-security-guarantees.md](OMP-security-guarantees.md), an addendum to upstream's [security-guarantees.md](security-guarantees.md).

Settings, logs and session bindings live under OMP's directories: `~/.omp/agent/antigravity-bridge/` and `~/.omp/extensions-data/estebanforge/pi-antigravity-bridge/logs/`. Model ids leave out the thinking tier (`antigravity/gemini-3-8-flash`, not `antigravity/gemini-3-8-flash-low`); choose the tier with OMP's thinking level (`:low`, `:high`, …).

## Differences from upstream

### Approval gate

Upstream gates agy's native commands and file writes by temporarily replacing pi's `bash`, `write` and `edit` tools. Under OMP the bridge leaves OMP's own tools alone and registers one extra tool, `antigravity_native_approval`, that OMP's approval system decides on:

- agy's `run_command` is treated as a command (OMP's `exec` tier); file creation and edits as writes.
- OMP's prompt shows what agy wants to do: the command, or the file and a short diff.
- `always-ask-cached` grants and `tools.restrictedFolders` apply to agy's writes.
- Your `tools.approval` policies for `bash`, `write` and `edit` apply to the matching agy action (`run_command`, file creation, edits) under `approvals.mode: inherit`, unless you set a policy for `antigravity_native_approval` itself, which wins.
- agy's own permission requests follow the gate. While the gate is on, `skipPermissions` no longer auto-allows them: `approvals.mode: allow` allows, `deny` denies, and `ask` opens the ACP permission dialog (headless runs deny). `inherit` allows them only when OMP itself would not gate (yolo mode, no restrictive policy, no restricted folder) and otherwise opens the dialog. When agy asks for an action OMP already prompted for, you may be asked twice.

`approvals.mode` (or `AGY_APPROVALS_MODE`) accepts `inherit`, the default under OMP: OMP's approval mode decides. `allow` and `deny` still force a decision (they do not consult your `tools.approval` policies), except that a file in a `tools.restrictedFolders` folder still prompts under `allow`, because OMP's restricted-folder check overrides a tool's `allow`. With `approvals.gateMode: auto` (the default) the gate turns on when OMP's approval mode is anything other than `yolo`, when `tools.restrictedFolders` is set, or when `tools.approval` sets `bash`, `write`, `edit` or `antigravity_native_approval` to `prompt` or `deny`.

Whether the gate is on is decided when a session starts; after changing OMP's approval mode, start a new session for the gate to follow it.

OMP's plan mode does not see agy's writes, because they never pass through OMP's tools. Use `readOnly` (`/agy readonly on`) when agy must not write.

### System prompt

With `systemPrompt: on`, agy receives the parts of OMP's system prompt it can use:

- your context files (AGENTS.md and similar) and the list of directories with their own rules;
- the additional workspace directories, when you added any;
- the skills list, pointed at the bridge's `activate_skill` tool (left out when the bridge offers no skills);
- the always-apply rules;
- the text you appended with `--append-system-prompt` or `APPEND_SYSTEM.md`.

Everything else in OMP's default prompt is left out because agy cannot follow it: the tool and harness instructions, the domain-rule list, the workstation summary, the workspace tree, the eval helper notes, and OMP's generated `## MCP Tool Commands` bash list (those tools already ride `bridge_tool_info` / `bridge_call_tool`, while `## MCP Server Instructions` are kept). A subagent's own prompt (its role, context, working-tree limits and completion instructions) is sent to agy as is. If you replaced OMP's system prompt with your own (a custom prompt or a `SYSTEM.md` template), it is sent to agy as is.

`systemPrompt: off` applies to the agent's own turns only. OMP's one-shot calls (session titles, compaction and branch summaries) always send their system prompt, because it holds their instructions.

OMP sends your latest message, plus any notices it attached after it, as the prompt (compacting `mcp__*` entries in OMP's `tool-command-mount-notice` `<system-notice>` into one summary line so large MCP servers do not exhaust the ACP message budget on Turn 1). With `digest: on` (the default), the earlier conversation reaches agy as a context summary, which does not repeat that message. After `/compact` or a branch return, OMP's summary goes into the context summary rather than the prompt.

After a compaction the bridge starts a fresh agy conversation, and that conversation knows only what the context summary tells it, so the summary there may fill the whole message instead of the usual 24,000-character limit (on stream-json, the whole prompt under its 25,000-byte limit instead of the usual 8,000 characters). OMP's `snapcompact` compaction stores the middle of the old history as pages of text rendered into images; the bridge sends those pages to agy with the summary, in order (on stream-json as staged files agy opens with its own file viewer). Pages that do not fit one message move to disk, and the summary lists where they are. The digest is fitted to the message as it ships: the staged-path lists, omission notices, attachment notes, inline system text and request-image notes all count against the 96,000-byte (ACP) and 25,000-byte (stream-json) limits below, and a digest that is too long is rebuilt smaller, not dropped. Staged pages need a reader and a turn allowed to call tools (OMP's `toolChoice: none` turns are not). On stream-json agy's own file viewer reads them, so no bridged tool is needed; images you attach on stream-json are staged and opened the same way. On ACP the bridged `read` tool must be in the live tool catalog (it is with `bridgeTools: all`; the `mcp` and `codemode` modes leave it out). Without one, nothing is staged and the summary text ships once, saying its pages are unavailable (no reader is a configuration state, so it is not resent every turn). A summary counts as delivered when its text shipped and each page reached the model inline or at a staged path the message names, or was unavailable for that reason; a page lost to a failed staging write, or a summary left out for lack of room, is sent again by a later turn (also when `digest` is off, which keeps an owed summary after the compaction rotation until it is delivered). The message names the true reason a page is missing (staging failed, or no reader).

On the ACP engine one turn travels as one message, and agy (measured on 1.5.22 and again on 1.5.30) cuts a message past roughly 190,000 bytes of prose, its end included, so the question at the end would be lost. The bridge keeps each message within 96,000 bytes (as many characters of English text, fewer of scripts that take several bytes per character): the context summary shrinks to the room the system prompt and your message leave, and a `/handoff` may use the whole budget for it. A message longer than the budget by itself (your text plus the system prompt or tool results sent with it) is still sent, without a context summary and with a warning. With `handoff: sync`, a session whose history no longer fits one message (or 3 MiB once its images are counted) switches to the context summary until it is compacted; when that switch starts a new agy conversation, the summary may fill the whole message, since it is all that conversation knows.

### OMP's own tools

On the ACP engine agy calls OMP's file tools directly, as upstream does with pi's: `read`, `bash`, `edit`, `write`, `grep`, `find` and OMP's `glob`; on stream-json it uses its own file tools instead. OMP's other builtins that only run inside OMP, such as `ask`, `task`, `todo`, `wait`, `lsp`, `eval`, `web_search`, `ast_edit`, `debug`, `context_notes`, `memory_edit`, `goal` and `yield`, are listed in `bridge_tool_info` and run through `bridge_call_tool` on both engines (`/agy bridge all` or `codemode`). `checkpoint`, `rewind` and `new_context` are never offered, because they rewrite OMP's transcript while agy keeps its own copy of the conversation. A bridged `task` call gets two minutes before it hands agy a poll handle, like other subagent tools.

OMP runs a `bash` command in the foreground for up to 60 seconds and then moves it to the background, so a longer command agy runs through the bridge returns `[backgrounded as <job> …; result arrives as follow-up]` instead of its output. agy can collect the result with OMP's `wait` tool through `bridge_call_tool`, or end its turn: OMP then sends the job's completion notice as the next message, and the bridge passes it to agy.

### Skills

The `activate_skill` catalog is the session's real skill list, including skills from installed plugins, and leaves out skills OMP hides from the model. It follows the skills list in OMP's system prompt: when OMP lists no skills there (every skill hidden, or no active tool can read `skill://`), the bridge offers none. If you replaced OMP's system prompt with your own, the bridge cannot tell and offers every skill.

### Staged-home paths

agy names its own files (brain artifacts, linked config directories such as skills) through the private home the bridge stages for it, and that home is removed when OMP exits. When agy passes such a path to a bridged tool after a restart, the bridge points it at the same file under the shared `~/.gemini` instead. This applies only to path arguments (`path`, `file_path`, `cwd`, `uri`, ...), shell commands and the file headers of an `edit` input, and only while the staged home is gone: a live home still resolves through its own links. File contents, code and prompts that quote such a path, the bare link paths themselves (with or without a trailing `/`), paths with a `..` segment and files private to the home (its `config/mcp_config.json`) are left as written. Each rewrite is logged as `staged-path-canonicalized` with the path before and after (`AGY_DEBUG=1`).

### Requests without tools

A request that disables tools (`toolChoice: "none"`, as OMP's `/handoff` sends) cannot run a tool loop, so a bridged tool call agy makes during it gets an error result telling it to answer in text, and the prompt says the same. agy's own native tools are not blocked by this; with the approval gate on they still need approval.

### Native tool steps

OMP shows an Antigravity reply as one message, and anything an extension adds while that message is streaming waits until it ends. Cards for agy's native tool steps (ACP engine) and bridge poll runs would therefore all appear below the finished reply. Under OMP the bridge writes each step into the reply's thinking instead: a `✓`/`✗` line with the tool name and its file or command, plus the diff for an edit, in the order the steps ran, so the reply's text stays directly above the input. Hide thinking and the steps are hidden too. A poll run shows only in the footer while it lasts; the polled tool's result arrives as a normal OMP tool card.

`/agy steps cards` (or `acp.nativeSteps: "cards"`, `AGY_NATIVE_STEPS=cards`) brings back the separate cards, drawn below the reply. Cards from either setting, and from earlier sessions, are kept out of the model's context and redrawn on resume.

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

Compaction, title and branch-summary calls and `/btw` side turns run in a throwaway agy conversation. On the stream-json engine (with its isolated home) each also gets its own agy process, without the bridged tools, so it neither waits for the session's turn nor restarts the session's agy; with the approval gate on, an action that agy wants approved is put to the session that has a turn open, and denied when no session or several sessions do. On ACP they use the session's agy process and wait until its open turn ends, parked tool calls included.

### Web tools

`agy_web_search` and `agy_read_url` (off by default; `/agy web on`) accept an answer only when agy actually ran that tool's own native step: `search_web` for a search, `read_url_content` for a URL read. agy 1.5.14 never offers `read_url_content` to a headless run, so on that version `agy_read_url` fails with "refusing it as unverified" instead of returning text agy found through search. `agy_web_search` works.

