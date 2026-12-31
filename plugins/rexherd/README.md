# Rexherd

A native Claude Code controller and worker for [Rex](https://www.superlogical.com/rex). This mod uses the Rexherd board and Node bridge in the separate `rex-stuff` checkout. It does nothing without a local Rex terminal. No Herdr process is needed.

## Install

Use Claude Code with function hooks (tested on 2.1.358), Node 22.19+ and Rex Server 1.1 Preview. Keep `rex-stuff` at `~/personal/rex-stuff` or set the absolute `REX_STUFF_DIR` in the Rex and Claude environments. With the two repositories checked out side by side, run in `rex-stuff`:

```sh
node native/setup.mjs plan claude
node native/setup.mjs install claude
```

This links the local mod into Claude's skills directory and removes the previous Rexherd MCP registration and command hooks. Don't install both a marketplace copy and this link. Reload the Rex plugin when workers are idle, then start a new Claude Code session inside Rex. Run `/rexherd` to check the connection or restart delivery.

## Use

Rexherd and Herdr's Shepherdr can stay installed together. In a Herdr Core terminal (`HC_TERMINAL_ID`), Rexherd does not register its tool, join a board or start a listener, even if Rex variables were inherited. In Rex use `rexherd`, not Shepherdr's `agents`, which may still appear in the tool list.

Use the `rexherd` tool with `action: "help"` to see worker actions. Worker results and questions join the current turn after tools, or start a new turn when Claude is idle. This can spend tokens without another user prompt. Blocking assignments return their own result instead. Worker final answers are reported automatically. Permission and authentication prompts stay with the person.

Local Claude workers receive tasks and messages through Claude's own cross-session delivery. Other workers and remote boards use Rex mail. The mod never substitutes keystrokes or changes approval settings. If a send fails, inspect the worker before retrying.
