# Security

This plugin runs inside the OpenClaw gateway and decides whether tool calls run, so a bug here can either block
work or let something through. Reports are welcome.

## Reporting a problem

Please do not open a public issue for a vulnerability (for example: a way to get a secret past the secret rules,
or a way for an agent to switch the guard off).

Use GitHub's private report form: **Security → Report a vulnerability** on
<https://github.com/farhadjafari385/openclaw-token-guard/security/advisories/new>.

Include the plugin version (`plugin/package.json`), your OpenClaw version, the guard mode, and the smallest tool
call that shows the problem. Never include a real secret: use a made-up value of the same shape.

## What the guard is and is not

- It fails open: if the guard itself throws, the tool call is allowed and the error is logged. It is a cost and
  hygiene control, not a sandbox.
- The secret rules match known token shapes and the files in your secrets folder. They reduce accidental leaks;
  they cannot catch a value they have never seen.
- Only the latest commit on `main` is supported.
