# Notes checkpoints

notes-compaction gives the model a `notes` tool for checkpoint notes that belong to the session, and the user a `/notes` panel that shows continuity status and how many notes the session holds.

## Sub-features

- `checkpoint-write` saves a note at a relative path through `notes` `write`.
- `checkpoint-append` adds to an existing note through `append`.
- `checkpoint-read` reads a note back and lists notes by prefix.
- `checkpoint-panel` opens `/notes` with status, counts and the settings buttons.
- `checkpoint-help` returns help when `notes` is called with no arguments.
- `checkpoint-earlier-names` still accepts the names from before 0.3.0 (`write_file`, `append_to_file`, `read_file`, `list_files_by_prefix` with `prefix` and `max_results`, `search_contents` with `path_prefix` and `max_files`), and `content` for a note's `text`.
- `checkpoint-search` finds a note whatever the case of the query.
- `checkpoint-delete` removes a note through `delete`; a second delete of the same path fails, and a delete does not count as the save `new_context` needs.
- `checkpoint-all-agents` makes `list` and `search` without a path cover every agent of the session, so the main conversation finds a subagent's notes.

## How to get to it (user POV)

- Ask the agent in plain words to save, read or list notes; it calls the `notes` tool.
- Type `/notes` at the prompt.

## Driving it with vmod

Preconditions:

- `RUN=$($V launch notes-compaction)` and `$V doctor "$RUN"` pass.
- The session has no notes yet (fresh launch).

- **Write.** Ask for a note. Run `$V prompt "$RUN" "Use the notes tool to write path checkpoint/verify.md with text 'Verification checkpoint: step 1 done'. Then reply with exactly: saved"`, then `$V snap "$RUN" checkpoint-write-01`. The screen shows `notes-compaction - notes (MCP)(action: "write", path: "checkpoint/verify.md", ...)` with a result naming `"/root/notes/checkpoint/verify.md"`, then `saved`.
- **Stored.** Check the side effect. Run `cat "$DATA"/claude-notes-compaction/sessions/$SESSION/notes/*.json`. It holds `"path":"checkpoint/verify.md","text":"Verification checkpoint: step 1 done"`. The folder name is this run's `$SESSION`.
- **Append.** Run `$V prompt "$RUN" "Use the notes tool to append path checkpoint/verify.md with text ' step 2 done'. Then reply with exactly: appended"`. The stored `text` now ends with ` step 2 done`.
- **Read back.** Run `$V prompt "$RUN" "Use the notes tool to read path checkpoint/verify.md and quote its text verbatim."`. The reply quotes both steps.
- **Panel.** Run `$V type "$RUN" /notes`, `$V wait "$RUN" "Continuity active"`, then `$V snap "$RUN" checkpoint-panel-01`. The panel reads `Continuity active · window 1 · 1 notes in this session` and `1 sessions · 2 fork records` (one per write or append, so 2 after the steps above, 1 when only **Write** ran), with buttons `[ Normal compaction before new windows: off ]` (or `on`, see Gotchas), `[ Task-completion rollover: off ]`, `[ Rollover reminders: at 85% and 90% ]`, `[ Task-boundary reminder: off ]`, `[ Rollover tail: off ]`, `[ Prune missing sessions ]` and `[ Close ]`. The transcript row reads `notes-compaction: Notes panel opened.`
- **Close panel.** Run `$V keys "$RUN" esc`. The prompt takes keys again.
- **Help.** Run `$V prompt "$RUN" "Call the notes tool with no arguments and quote the first line of its result."`. The reply quotes the tool's help text.
- **Earlier names.** Run `$V prompt "$RUN" "Compatibility probe: use these older argument names literally even though they are not in the schema; do not correct them. One call per message to the notes tool. Call 1: {\"action\":\"write_file\",\"path\":\"old/c.md\",\"text\":\"delta\"}. Call 2: {\"action\":\"read_file\",\"path\":\"old/c.md\"}. Call 3: {\"action\":\"list_files_by_prefix\",\"prefix\":\"old/\"}. Then reply with the raw result of calls 2 and 3."`. The reply shows the text `delta` and one file, `/root/notes/old/c.md`. To prove a fork restores from such a write, make it the session's latest write, run `$V type "$RUN" /branch`, then ask for `notes` `list`: the fork lists every note, and its `state.json` names that call's ID as `restoredFrom`.
- **Alias and search.** Run `$V prompt "$RUN" "Compatibility probe for the notes tool; use the argument names literally, do not correct them. One call per message. Call 1: {\"action\":\"write\",\"path\":\"alias/a.md\",\"content\":\"Codeword PLUM-42 lives here\"}. Call 2: {\"action\":\"search\",\"query\":\"codeword plum\"}. Then reply with the raw result of call 2."`. The search result names `/root/notes/alias/a.md` with the stored line.
- **Delete.** Run `$V prompt "$RUN" "Notes tool, one call per message, all in this same turn. Call 1: write path drop.md text 'Drop me'. Call 2: delete path drop.md. Call 3: delete path drop.md again (expect an error, go on). Call 4: new_context (if denied do not retry). Call 5: list with no path. Then reply with exactly: done"`. The transcript shows `"deleted":true`, then `No note at /root/notes/drop.md`, then the `new_context` denial, and a list without `drop.md`; its file is gone from `$DATA/claude-notes-compaction/sessions/$SESSION/notes/`. To prove a fork restores from a delete, make it the session's latest notes change, run `$V type "$RUN" /branch` and ask for `list`: the deleted note stays gone and the fork's `state.json` names the delete call as `restoredFrom`.
- **All agents.** Run `$V prompt "$RUN" "Launch one general-purpose subagent with the Agent tool and this exact task: 'Call the notes tool with action write, path findings.md, text \"Subagent finding ZEBRA-9\".' After it has finished, call the notes tool yourself with action list and no path, then with action search and query 'zebra'. Reply with exactly: done"`. Both results name `/root/<agentId>/notes/findings.md`.
- **Proof.** Run `$V cleanup "$RUN"`. `.verify/$RUN/` holds both snaps, `transcript.jsonl` with the `write` call and result, and `data/claude-notes-compaction/sessions/<session>/notes/*.json`.

## Gotchas

- Stored note files are named by a hash of the path; match the `path` field inside them, not the file name.
- `1 sessions` in the panel counts the run's own data dir only. A higher count means `XDG_DATA_HOME` did not reach the instance and it is reading your real notes: stop and relaunch.
- On a Team or Enterprise account, or a machine with managed settings, the panel adds `Claude Code keeps plugins out of compaction here...`. That is the mod's reduced mode, expected there; it changes window behavior, not notes.
- The `Normal compaction before new windows` setting is stored in your real Claude Code config, not the run's data dir, so the run inherits your choice and pressing `n` changes it for every session. Assert whatever it reads, and never toggle it in a journey.
- The panel's bracketed-letter keys work only with the panel focused (`ctrl+x tab`). `p` then `y` prunes stored sessions whose transcripts are gone; in the run's isolated data dir that touches nothing of yours, but never press it in an instance launched without the helper.
- `prompt` returns `"done"` when the turn settles, not when the tool succeeded. Assert the tool result on screen or in the transcript.
