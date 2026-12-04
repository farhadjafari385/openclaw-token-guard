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

```bash
curl -fsSLO https://github.com/farhadjafari385/openclaw-token-guard/releases/latest/download/openclaw-token-guard.tgz
openclaw plugins install --force --accept-capabilities ./openclaw-token-guard.tgz
```

`--force` confirms a package that does not come from ClawHub. `--accept-capabilities` accepts what the plugin asks
for. Without them OpenClaw stops and tells you to add them. The guard starts with the next gateway start.

That is a complete install for one person. The package carries the helper scripts its messages point to (`oc-wait`,
`oc-wait-pipeline`, `oc-inbox`, `oc-secret-save`, `oc-gateway-restart`). When the plugin loads it puts any that is
missing into `~/.openclaw/bin/` and never replaces a file that is already there. The helpers need Python 3. With no
agent called `coordinator` in your OpenClaw and no mode set, the guard runs in `solo` mode.

The repository installer adds three things on top. It writes short AGENTS.md rules that tell each agent how to wait.
It sets model and compaction settings, so a session is compacted at 200k tokens and a compaction has time to finish.
And it sets up the team modes: the coordinator's id, its task inbox tool, and
`plugins.entries.token-guard.hooks.allowConversationAccess`. The task board and the usage-limit detection need that
setting, because OpenClaw drops the two hooks behind them without it. It shows every change first and takes a backup:

```bash
git clone https://github.com/farhadjafari385/openclaw-token-guard.git && cd openclaw-token-guard
./install.sh --dry-run
./install.sh
```

## Modes

Set `plugins.entries.token-guard.config.mode`:

| Mode | For | What it stops |
|---|---|---|
| `solo` | One person, or a few agents with no coordinator | The token-saving rules and the secret rules only |
| `safety` | A team that wants few rules | Secrets, the gateway, git history, real limits, who does what |
| `enforce` | A team with a coordinator and a task board | Every rule |
| `warn` | Trying it out | Nothing; it logs what it would have stopped |

With no mode set, the guard looks for an agent called `coordinator` (or the id in `orchestratorAgent`). If there is
none it runs as `solo`; if there is one it runs as `enforce`. A mode you set always wins:

```bash
openclaw config set plugins.entries.token-guard.config.mode '"solo"' --strict-json
```

## Requirements

OpenClaw 2026.10.5 or newer, Node 20+. Linux is tested; macOS is not.

Documentation, rules, tests and the audit tools: <https://github.com/farhadjafari385/openclaw-token-guard>

MIT licence. Not affiliated with or endorsed by OpenClaw.
