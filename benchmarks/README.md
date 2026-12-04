# Measuring the guard on your own usage

No synthetic benchmark here: the honest number is what your own agents used before and after you installed the
guard. `tools/token-audit.py` reads the transcripts Claude Code already keeps (`~/.claude/projects`) and counts
tokens, so this costs nothing and sends nothing anywhere.

## 1. Compare two windows

Pick the day you installed the guard (UTC) and two windows of the same length on either side of it, with the
same kind of work in both:

```bash
INSTALL=2026-11-18          # the day you installed the guard
tools/token-audit.py --since 2026-11-04 --until "$INSTALL" --json > before.json
tools/token-audit.py --since "$INSTALL" --until 2026-12-02 --json > after.json
benchmarks/compare.py before.json after.json
```

`compare.py` prints the two windows side by side: weighted units, tokens by kind, the share of tool calls that
were polling, and how many sessions grew past 200k tokens of context.

## 2. Read the result honestly

- **Same work in both windows.** A quiet week after a busy one proves nothing. If the amount of work changed,
  compare per finished task or per day worked, not the totals.
- **Weighted units are price ratios, not your plan's limit accounting** (input 1, cache read 0.1, cache write
  1.25 or 2, output 5). A change of model mix moves the total on its own; check the `by_model` part.
- **Polling share** counts shell calls that sleep (OpenClaw's `exec`, Claude Code's `Bash`), `process` polls and
  the same command repeated in one turn. It is the number the guard acts on most directly.
- **Old transcripts may be gone.** OpenClaw and Claude Code both clean up old sessions. If the "before" window is
  empty, save a `--json` report today and compare again later.
- Report the window dates, the number of sessions and the mode you ran (`solo`, `safety`, `enforce`) next to any
  percentage you publish.

## 3. Share it

If you publish a result, attach both JSON files (they hold counts, session ids and agent names: check them for
anything you would not post) so others can see how the number was made.
