# notes-compaction

Keep working across fresh context windows. The agent saves checkpoint notes, starts a new window that contains only a pointer to those notes, and can still search what happened in earlier windows.

Ported from [pi-notes-compaction](https://github.com/IgorWarzocha/howaboua-pi-stuff/tree/main/packages/pi-notes-compaction), a Pi extension by [howaboua](https://github.com/IgorWarzocha) in [howaboua-pi-stuff](https://github.com/IgorWarzocha/howaboua-pi-stuff).

## Install

```
/plugin install notes-compaction --marketplace ramtinJ95/claude-mods
```

## What the agent gets

- `notes`: `list`, `read`, `search`, `write`, `append` and `delete` on virtual paths. `write` replaces; `append` adds; `delete` removes a note for good. One `path` names the file to read, write, append to or delete, and the prefix to list or search under; without a path, `list` and `search` cover every agent of the session. Search ignores case.
- `new_context`: accepted only when the tool calls just before it, in the same batch or the one before, saved a note (a delete is not a save) and no notes write among them failed, so a new window never starts from stale notes. It ends the turn once its tool batch has run, then opens a new context window with the agent name, window IDs and recent note paths, and tells the agent to continue. A write that fails later in that batch withdraws the request. With task-completion rollover on (see Management), `new_context({resume: false})` lets the agent finish its reply first; the new window then waits for your next prompt.
- `history`: lists, searches and reads earlier windows of this session, or a subagent's transcript (`list_windows`, `list`, `read`, `search`; a query alone searches, ignoring case, and `read` needs only the item's ID). Loaded on demand.
- `get_context_remaining`: remaining tokens in the current window. Loaded on demand.

Tool calls with no arguments return help. The action and argument names from before 0.3.0 (`write_file`, `read_item`, `prefix`, `max_results` and the like) are still accepted, so a session that was running during the upgrade keeps working, as is `content` for a note's `text`. The `notes` tool's description explains how to keep checkpoints, so a fresh session needs no extra instructions.

## Agents

The main conversation is `/root`; a subagent is `/root/<agentId>`. Relative note paths belong to the calling agent. `<agent>/notes/<path>` reads another agent's notes in the same session, so a parent reads what its subagent saved and a subagent reads its parent's checkpoint. Writes and deletes stay in the caller's own notes. `list` and `search` without a path show every agent's notes under these full paths, which is how a parent finds what its subagents saved. `history` takes the same names as `agent_name`. Only the main conversation starts new windows.

## Windows and compaction

A new window replaces the conversation with one marker message; no summary is generated. The full transcript stays in the session, which `history` reads.

- Reminders ride on tool results, or on your message when a turn starts, at 85% and 90% of the context Claude Code compacts at (later if you choose so, see Management), once each per window. With an auto-compact window set (for example 400k), that is its threshold, so the checkpoint comes first; otherwise it is the model's window. Use counts the tool results of the current batch and the size of your message, so a run of large file reads or a large paste still triggers them. `get_context_remaining` measures against the same limit.
- With a task-boundary reminder set (see Management), the agent is told once per window, on a tool result after the context passes that many tokens, to check its checkpoint and to start a new window when it switches focus or finishes the work. It is not repeated after the first of those reminders, which already asks for the rollover, or after Claude Code compacts the window.
- Ask the agent for a new window in plain words; it saves a checkpoint and calls `new_context`.
- `/compact` asks the agent to save a checkpoint, then opens a new window only if that turn completed with a saved note. If the latest turn already saved notes and no instructions were given, it opens the new window at once. Instructions after `/compact` become checkpoint guidance. Like Claude Code's own `/compact`, the new window waits for your next prompt.
- Idle compaction, which Claude Code runs on a long conversation left idle until shortly before the prompt cache expires, opens a new window instead when the latest turn saved notes. Otherwise it asks the agent for a checkpoint and then opens one. That happens once per context: if the checkpoint fails, the next idle compaction is Claude Code's own. The agent ended its turn before going idle, perhaps short of your request, so the new window starts by asking it to continue from its checkpoint if your latest request is unfinished and needs nothing more from you, and otherwise to say in one line what it is waiting for. `"idleCompaction": false` in Claude Code's settings turns idle compaction off altogether.
- With a rollover tail chosen (see Management), a window opened by `/compact` or idle compaction also carries the conversation since the window's last notes save, right after the marker, which counts those messages. `conversation` keeps your messages and the agent's replies without their tool calls; `full` keeps the tool calls and results too. A window that holds a saved note then needs no checkpoint turn: `/compact` without instructions and idle compaction open the new window at once, even when the turns since that save saved nothing. A window with no saved note still gets its checkpoint first. The tail is not saved anywhere: it lasts for that one window, and the rows stay in `history` under the window that made them. Windows opened by `new_context` carry no tail, and neither do windows with normal compaction on.
- Compaction at the auto-compact threshold stays Claude Code's own summary. The window marker is put back ahead of it, so the agent keeps its window IDs and recent note paths, and is told to recover from history if no checkpoint covers the work.
- Interrupting a turn that called `new_context`, or the checkpoint turn, cancels the rollover and keeps the old context.

### Where Claude Code keeps plugins out of compaction

From 2.1.299, on a machine with managed settings and for Team and Enterprise organizations, Claude Code's built-in security plugin skips installed plugins' compaction hooks. The mod then runs in a reduced mode and says so once with a notice and in `/notes`:

- A new window starts from Claude Code's own summary, told to keep only what the notes lack, followed by the window marker and "Continue." in place of a notes-only window. After `/compact` the window waits instead, and the marker leads your next prompt. The rollover costs one summarization request.
- `/compact` still asks for a checkpoint first, and instructions after it still become checkpoint guidance.
- Idle compaction goes unseen, so the mod runs its own idle rollover first: 50 minutes after a turn, on a context Claude Code would compact while idle (200k tokens, or `CLAUDE_CODE_IDLE_COMPACT_MIN_TOKENS`), it checkpoints and opens a new window as above. `"idleCompaction": false` turns it off too.
- Compaction at the auto-compact threshold is Claude Code's own, as in full mode, but without the window marker ahead of it. Reminders start over after it.
- A rollover tail has no effect: nothing can be carried, and Claude Code's summary is already told to cover what followed the last save.

According to Claude Code's setting descriptions, an administrator can restore the full behavior by enabling the mod in managed settings and seating it with `"appendPlugins": ["notes-compaction@claude-mods"]`; this is untested. Claude Code reads only the highest-priority managed source, so on a machine with an MDM profile these keys belong in that profile.

## Management

`/notes` opens a panel with continuity status and storage counts. Changes save immediately; with the panel focused (ctrl+x tab), the bracketed letters press its buttons.

- **Normal compaction before new windows** (`n`): off by default. On, each new window keeps Claude Code's summary ahead of the window message, and `/compact` is Claude Code's own.
- **Task-completion rollover** (`t`): off by default. On, `new_context` takes `resume: false`, which the agent uses once your whole request is done: it finishes its reply and the fresh window waits for you, so a follow-up about that work starts from the notes, not the conversation. An interrupted or failed turn cancels it.
- **Rollover reminders** (`m`): at 85% and 90% by default; each press moves to 90% and 95%, then 95% and 98%, then back. The first reminder asks the agent to save its state and call `new_context`, the second says so urgently. A later pair uses more of a large window before rolling over: with a 400k auto-compact window the limit is 367k tokens, so the first reminder moves from about 312k to about 349k. It also leaves less room: past the limit Claude Code compacts on its own, and at 95% one large tool result can get there before the agent has saved.
- **Task-boundary reminder** (`b`): off by default; each press moves to the next of 64k, 128k, 250k, 500k and 750k tokens, then back to off. Useful on a large window, where the rollover reminders come long after turns have become expensive.
- **Rollover tail** (`r`): off by default; each press moves to `conversation`, `full`, then back to off. Off, `/compact` and idle compaction spend a model turn on a checkpoint unless the latest turn saved notes, and the new window holds the marker alone. `conversation` skips that turn in a window that holds a save and adds little to the new window. `full` also brings every tool result since the save, so the new window starts as large as those results were. Either way the agent's notes are only as current as its last save.
- **Prune missing sessions** (`p`, then `y` to confirm): removes stored notes and fork records of sessions whose Claude Code transcript no longer exists, and subagent notes no remaining session names. The active session stays. Uses the `rm` command.

## Sessions and storage

Notes belong to one session: resuming keeps them, `/clear` starts empty. A fork (`--fork-session`, `/branch`) starts with the notes as they stood at the fork point and continues the window chain; afterwards the fork and its parent write independently.

Everything is plaintext JSON under `$XDG_DATA_HOME/claude-notes-compaction/`, defaulting to `~/.local/share`: `sessions/<session id>/` holds the main conversation's notes and window state, `agents/<agentId>/` a subagent's notes, and `revisions/` one record per write or delete, which forks rebuild from.

`history` reads the newest 4096 messages Claude Code keeps for the session and says so once a session is longer.
