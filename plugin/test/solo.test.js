// Mode "solo": one person, no coordinator and no board. The token-saving rules and the secret rules stop a call;
// nothing about who may do what does.
import test from "node:test";
import assert from "node:assert/strict";
import { policyDecide } from "../policy.js";
import { decide, createState } from "../guard.js";
import { secretReadViolation } from "../secrets.js";
import { SOLO_RULES, SAFETY_RULES, enforces, ruleOn, quietMode } from "../safety.js";

const MAIN = { agentId: "main", sessionKey: "agent:main:main", runId: "r1" };
const SOLO = { mode: "solo" };
const exec = (command) => ({ toolName: "exec", params: { command } });
const blocked = (r) => Boolean(r && r.block);
const rule = (r) => (r && r.rule) || null;
const both = (event, cfg = SOLO, ctx = MAIN, state = createState()) =>
  policyDecide(event, ctx, {}, cfg) || decide(event, ctx, state, cfg);

test("solo is a quiet mode with its own rule set", () => {
  assert.equal(quietMode("solo"), true);
  assert.equal(quietMode("safety"), true);
  assert.equal(quietMode("enforce"), false);
  assert.equal(quietMode("warn"), false);
  for (const r of ["foregroundSleep", "sleepLoop", "maxPollsPerRun", "repeatCommand", "maxToolCallsPerRun", "secretRead"]) {
    assert.equal(enforces("solo", r), true, r);
    assert.equal(ruleOn("solo", r), true, r);
  }
  for (const r of ["orchestratorOnly", "spawnByWorker", "sendByWorker", "boardItems", "gitSafety", "protectedConfig", "briefFields"]) {
    assert.equal(enforces("solo", r), false, r);
    assert.equal(ruleOn("solo", r), false, r);
  }
  // solo never switches on a team rule that safety mode leaves off
  for (const r of SOLO_RULES) assert.equal(typeof r, "string");
  assert.equal(SAFETY_RULES.has("foregroundSleep"), false);
});

test("solo: a long foreground sleep and a sleep loop are blocked", () => {
  const sleep = both(exec("sleep 300"));
  assert.equal(blocked(sleep), true);
  const loop = both(exec("while ! curl -sf localhost:3000/health; do sleep 5; done"));
  assert.equal(blocked(loop), true);
});

test("solo: an agent that is not called coordinator may spawn, message, push and change config", () => {
  const events = [
    { toolName: "sessions_spawn", params: { agentId: "main", task: "Fix the failing test in src/app.test.js" } },
    { toolName: "sessions_send", params: { sessionKey: "agent:main:main", message: "status?" } },
    exec("git push origin main"),
    exec("openclaw config set agents.defaults.thinking '\"high\"' --strict-json"),
    exec("npm run build"),
    exec("docker compose up -d"),
  ];
  for (const e of events) {
    const r = both(e);
    assert.equal(blocked(r), false, `${e.toolName} ${JSON.stringify(e.params)} -> ${rule(r)}: ${r && r.blockReason}`);
  }
});

test("solo: the same command over and over is stopped; a few runs are fine", () => {
  const state = createState();
  const results = [];
  for (let i = 0; i < 8; i += 1) results.push(both(exec("npm test"), SOLO, MAIN, state));
  assert.equal(blocked(results[0]), false);
  assert.equal(results.some(blocked), true);
});

test("solo: reading a secret to output is still refused (secrets.js applies in every mode)", () => {
  assert.notEqual(secretReadViolation("cat ~/.openclaw/secrets/deploy.token", {}), "");
  assert.equal(secretReadViolation("curl -sS -K - https://example.com <<< \"header = \\\"Authorization: Bearer $(cat ~/.openclaw/secrets/deploy.token)\\\"\"", {}), "");
});
