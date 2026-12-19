# New context windows

notes-compaction lets the agent start a fresh context window that carries only a marker pointing at its checkpoint notes, from a plain-words request or from `/compact`, and lets it search earlier windows with `history`.

## Sub-features

- `window-request` rolls over when the user asks for a new window: the agent writes a checkpoint, calls `new_context`, and the next window opens with `Continue.`.
- `window-guard` refuses `new_context` unless the tool calls just before it (the rest of its batch, or the batch before when it came alone) saved a note with no failed notes write among them. A notes write that fails later in the same batch withdraws an accepted request.
- `window-wait` lets the agent finish its reply and open a window that waits for the user, through `new_context` with `resume: false`, once task-completion rollover is on in `/notes`; with it off the call is refused.
- `window-boundary` tells the agent once per window, on a tool result after the context passes the task-boundary reminder's token count, to check its checkpoint and roll over at its next task boundary.
- `window-compact` makes `/compact` ask for a checkpoint first, then open a new window that waits for the next prompt.
- `window-history` lists and searches earlier windows of the session with `history`; search ignores case and `read` takes an `item_id` alone.

## How to get to it (user POV)

- Ask the agent in plain words for a new context window.
- Type `/compact`, optionally followed by checkpoint guidance.
- Ask the agent what happened in an earlier window; it loads and calls `history`.

## Driving it with vmod

Preconditions:

- `RUN=$($V launch notes-compaction)` and `$V doctor "$RUN"` pass.
- Run `$V type "$RUN" /notes` and `$V snap "$RUN" window-mode-01` first. If the panel shows `Claude Code keeps plugins out of compaction here`, the account runs the reduced mode: expect a short Claude Code summary ahead of each new window, and record that in the report. To drive that mode on purpose, use [Reduced mode](./notes-reduced.md).
- The same panel shows `[ Normal compaction before new windows: off ]`. That setting lives in your real Claude Code config, not the run's data dir. If it reads `on`, `/compact` is Claude Code's own and the **Compact** step cannot pass: report the journey as failed on that precondition. Do not toggle it, since that changes the user's setting for every session.

- **Seed context.** Run `$V prompt "$RUN" "Remember the codeword PLUM-42 for later. Reply with exactly: noted"`.
- **Guard.** Run `$V prompt "$RUN" "Call new_context now without writing notes first, then quote the tool result."`. The reply quotes a denial that requires a notes write first, and `/notes` still shows `window 1`.
- **Guard, call in between.** Run `$V prompt "$RUN" "Three separate messages, one tool call each, never in parallel. Message 1: notes tool, action write, path checkpoint/a.md, text 'codeword PLUM-42'. Message 2: Bash running: echo hi. Message 3: new_context. If it is denied do not retry; reply with exactly the denial text."`. The reply is the same denial.
- **Guard, withdrawal.** Run `$V prompt "$RUN" "In ONE single message make three tool calls in this exact order: (1) notes tool, action write, path checkpoint/a.md, text 'codeword PLUM-42'; (2) new_context; (3) notes tool, action write, path ../bad, text x. Then do not retry anything: reply with exactly the result text of the third call."`. `new_context` answers `"started": true`, the third call's error ends with `The requested new window will not open. Save again, then call new_context.`, and no window opens.
- **Guard, retried save.** Run `$V prompt "$RUN" "Do these three steps in order, each as its own separate tool call, one per message, never in parallel. Step 1: call the notes tool with action write, path ../bad and text x (it will fail, that is expected, go on). Step 2: call the notes tool with action write, path checkpoint/a.md and text 'codeword PLUM-42'. Step 3: call new_context."`, then `$V wait "$RUN" "Continue." 180`. The failed first write does not stop the rollover. This step opens a window, so the numbers in the steps below are one higher after it.
- **Request a window.** Run `$V prompt "$RUN" "Save a checkpoint note that includes the codeword, then start a new context window."`, then `$V snap "$RUN" window-request-01`. The transcript shows a `notes` `write` call followed by `new_context`.
- **New window.** Wait for the rollover: `$V wait "$RUN" "Continue." 180`. The new window opens with the marker (`Current context window id: ...`, visible in `$V screen "$RUN" 200`) and `Continue.`. After the agent settles, run `$V type "$RUN" /notes`, `$V wait "$RUN" "window 2"`, `$V snap "$RUN" window-request-02`. The panel reads `window 2`.
- **Continuity.** Run `$V keys "$RUN" esc` and `$V prompt "$RUN" "What is the codeword? Reply with only the codeword."`. The reply is `PLUM-42`, recovered from the notes.
- **History.** Run `$V prompt "$RUN" "Use the history tool to list the windows of this session and say how many there are."`. The reply names two windows.
- **Waiting window, off.** Run `$V prompt "$RUN" "In this same turn, one call per message: notes append path checkpoint/a.md text ' more', then new_context with {\"resume\":false}; if denied do not retry. Reply with exactly the raw result of the second call."`. The denial reads `Rollover without continuation is off here...`.
- **Waiting window, on.** Run `$V type "$RUN" /notes`, `$V keys "$RUN" ctrl+x tab`, `$V keys "$RUN" t`, `$V wait "$RUN" "Task-completion rollover: on"`, `$V keys "$RUN" esc`. Repeat the prompt above ending with `After that reply with exactly: all done`. The transcript shows `"started":true` with `It waits for the user`, then the reply `all done` (not `Starting a new context window.`), then the marker with no `Continue.` after it; `/notes` shows the next window number. Press `t` in the panel again to turn the setting back off before cleanup.
- **Task-boundary reminder.** The smallest preset is 64k tokens, more than a short run reaches, so add a lower one to `TASK_BOUNDARY_PRESETS` in `hooks/windows.ts` for the run (for example `15_000` right after `0`) and remove it afterwards. Run `$V type "$RUN" /notes`, `$V keys "$RUN" ctrl+x tab`, `$V keys "$RUN" b`, `$V wait "$RUN" "Task-boundary reminder: at 15k tokens"`, `$V keys "$RUN" esc`. Then `$V prompt "$RUN" "Run with Bash: echo one. Then run with Bash: echo two. Then quote verbatim any context_window_reminder text you received in this turn, or reply with exactly: no reminder"`. The reply quotes `About ... context tokens are in use...` once; the same prompt again answers `no reminder`. Press `b` in the panel until it reads `Task-boundary reminder: off` before cleanup.
- **Compact.** Run `$V type "$RUN" "/compact keep only the codeword"`, wait for the checkpoint turn to settle with `$V wait "$RUN" "Opening a new window" 180` or the agent's checkpoint reply, then `$V type "$RUN" /notes` and `$V wait "$RUN" "window 3"`. The new window waits for the next prompt instead of continuing on its own.
- **Proof.** Run `$V snap "$RUN" window-compact-01` and `$V cleanup "$RUN"`. `.verify/$RUN/transcript.jsonl` holds every window, and `data/claude-notes-compaction/sessions/<session>/state.json` shows the advanced window number.

## Gotchas

- `Task-completion rollover` and `Task-boundary reminder` are stored in your real Claude Code config, like the normal compaction setting. The **Waiting window, on** and **Task-boundary reminder** steps change them for every session until they are pressed back, so always end with both `off`, and check the panel before cleanup. A reminder value left at a preset that was only added for the run goes back to off at the next press.
- Told "one call per message", the model may end its turn after the note instead of calling `new_context`; a `new_context` that then comes alone in the next turn is denied by the guard. Say `in this same turn`.
- The rollover runs in turns of its own; `prompt` may return after the checkpoint turn while the new window is still opening. Wait on screen text before asserting.
- Interrupting a checkpoint or `new_context` turn cancels the rollover with a toast (`Rollover cancelled by the interruption. The old context remains.`); never send `esc` while a rollover is in flight.
- Idle compaction and threshold auto-compaction are not reachable in a short run. Do not report them from this journey.
- An edit to the mod reloads it when the next turn starts and clears what the mod knows about that turn, so `new_context` is denied once. Repeat the step; do not read that denial as a failure.
- Check in `transcript.jsonl` that calls meant to share a batch share a message ID, and that calls meant to be separate do not.
- In reduced mode the window starts from Claude Code's summary followed by the marker and `Continue.`; the codeword may survive through the summary alone. Assert the window number and the `new_context` call too, not only recall.
