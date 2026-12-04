# Contributing

Bug reports and small, focused pull requests are welcome.

## Before you open a pull request

```bash
tests/run-all.sh        # plugin tests (Node 20+) and script tests (Python 3); no OpenClaw and no tokens needed
```

- A false block is a bug. Open an issue with the exact tool call that was refused, the refusal text, your mode
  (`solo`, `safety`, `enforce`, `warn`) and what you expected.
- Every rule change needs a test in `plugin/test/` that fails without the change.
- Keep refusal messages short: an agent pays for every word on every refusal.
- Never put a real token, host name, chat id or person's name in code, tests or commit messages. Use made-up values
  (`example.com`, `/home/user`, `-1001111111111`).

## Where things are

- `plugin/guard.js`: the waiting, polling, repeat and runaway rules.
- `plugin/safety.js`: which rules each mode enforces, and the mode used when none is set.
- `plugin/secrets.js`: the secret rules.
- `plugin/policy.js`: the team rules (who dispatches, the board, git safety).
- `bin/`: the helper scripts. The package ships copies in `plugin/bin/` (`plugin/helpers.js` puts them in place when
  the plugin loads). After changing one, run `cp -p bin/<name> plugin/bin/<name>`; a test fails while they differ.
- `install/`: dry run, apply, verify, rollback.
