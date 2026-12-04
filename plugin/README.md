# openclaw-token-guard

**Stop OpenClaw agents from burning your Claude / Codex token limits.**

A gateway plugin on `before_tool_call`. Every tool call re-sends the whole session, so an agent that waits badly
(polling a process, `sleep`-looping until CI finishes, re-running the same status check) spends millions of tokens
and produces nothing. Rules in a prompt do not stop this; this plugin stops it in code.

## What it blocks

- Long foreground sleeps and `while … sleep` loops
- Polling the same job or status again and again
- The same command repeated in one run
- Runaway runs: a checkpoint every 120 tool calls and a hard stop at 400
- Secrets leaving the secrets folder through a message, a command line, a file write or a `git push`

For a team of agents it can also enforce who does what, keep a task board and mirror work into a chat.

## Install

The full install adds the plugin, the background waiters the block messages point to (`oc-wait`,
`oc-wait-pipeline`), the task inbox and short AGENTS.md rules. It shows every change first and takes a backup:

```bash
git clone https://github.com/farhadjafari385/openclaw-token-guard.git && cd openclaw-token-guard
./install.sh --dry-run
./install.sh
```

This package holds the plugin alone. Without the helper scripts from the repository, the refusals still work but
the waiters they recommend (`~/.openclaw/bin/oc-wait`) and the `task_inbox` tool (which needs Python 3 and
`~/.openclaw/bin/oc-inbox`) are missing, so use the repository install unless you only want the blocking.

## Modes

Set `plugins.entries.token-guard.config.mode`:

| Mode | For | What it stops |
|---|---|---|
| `solo` | One person, or a few agents with no coordinator | The token-saving rules and the secret rules only |
| `safety` | A team that wants few rules | Secrets, the gateway, git history, real limits, who does what |
| `enforce` | A team with a coordinator and a task board (the default when unset) | Every rule |
| `warn` | Trying it out | Nothing; it logs what it would have stopped |

On a single agent, start with `solo`:

```bash
openclaw config set plugins.entries.token-guard.config.mode '"solo"' --strict-json
```

## Requirements

OpenClaw 2026.10.5 or newer, Node 20+. Linux is tested; macOS is not.

Documentation, rules, tests and the audit tools: <https://github.com/farhadjafari385/openclaw-token-guard>

MIT licence. Not affiliated with or endorsed by OpenClaw.
