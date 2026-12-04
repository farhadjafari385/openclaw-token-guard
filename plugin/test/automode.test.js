// The automatic mode: with no mode in the plugin's config, a gateway that has no agent with the orchestrator's id
// (default "coordinator") runs as "solo". A mode in the config always wins, and a gateway that has that agent, or
// whose config cannot be read, behaves as before (mode unset, which every check treats as "enforce").
import test from "node:test";
import assert from "node:assert/strict";
import { hasAgent, resolveMode } from "../safety.js";
import { policyDecide } from "../policy.js";
import { decide, createState } from "../guard.js";
import { loadPlugin } from "./_load.js";

const TEAM = { agents: { defaults: {}, entries: { coordinator: { workspace: "~/w/coordinator" }, writer: { workspace: "~/w/writer" } } } };
const TEAM_LIST = { agents: { list: [{ id: "coordinator" }, { id: "writer" }] } };
const ONE = { agents: { defaults: { model: "anthropic/claude-sonnet-5-5" } }, plugins: { entries: { "token-guard": { enabled: true } } } };
const FRESH = { gateway: { mode: "local" } }; // no agents section at all

test("hasAgent reads agents.entries and agents.list, like the installer", () => {
  assert.equal(hasAgent(TEAM, "coordinator"), true);
  assert.equal(hasAgent(TEAM_LIST, "coordinator"), true);
  assert.equal(hasAgent(TEAM, "lead"), false);
  assert.equal(hasAgent(TEAM_LIST, "lead"), false);
  assert.equal(hasAgent(ONE, "coordinator"), false);
  assert.equal(hasAgent(FRESH, "coordinator"), false);
  assert.equal(hasAgent({ agents: { entries: {}, list: [] } }, "coordinator"), false);
  // when in doubt there is a team: other letter case, an entry of an odd shape
  assert.equal(hasAgent({ agents: { entries: { Coordinator: {} } } }, "coordinator"), true);
  assert.equal(hasAgent({ agents: { list: [{ id: " Coordinator " }] } }, "coordinator"), true);
  assert.equal(hasAgent({ agents: { entries: { coordinator: true } } }, "coordinator"), true);
});

test("hasAgent says null when the gateway's config cannot be read", () => {
  for (const cfg of [undefined, null, "", "agents", 7, [], () => ({})]) assert.equal(hasAgent(cfg, "coordinator"), null, String(cfg));
  for (const agents of ["coordinator", 7, [], true]) assert.equal(hasAgent({ agents }, "coordinator"), null, JSON.stringify(agents));
  assert.equal(hasAgent({ agents: { entries: [] } }, "coordinator"), null);
  assert.equal(hasAgent({ agents: { entries: "x" } }, "coordinator"), null);
  assert.equal(hasAgent({ agents: { list: {} } }, "coordinator"), null);
});

test("no mode and no coordinator: solo", () => {
  assert.deepEqual(resolveMode({}, ONE), { mode: "solo", auto: true });
  assert.deepEqual(resolveMode({}, FRESH), { mode: "solo", auto: true });
  assert.deepEqual(resolveMode(undefined, FRESH), { mode: "solo", auto: true });
  assert.deepEqual(resolveMode({ mode: "" }, ONE), { mode: "solo", auto: true });
  // the orchestrator has another id here and that agent does not exist
  assert.deepEqual(resolveMode({ orchestratorAgent: "lead" }, TEAM), { mode: "solo", auto: true });
});

test("a mode in the config always wins", () => {
  for (const mode of ["enforce", "safety", "solo", "warn"]) {
    for (const gateway of [ONE, FRESH, TEAM, TEAM_LIST, undefined]) assert.deepEqual(resolveMode({ mode }, gateway), { mode, auto: false });
  }
});

test("a coordinator in the gateway, or a config that cannot be read: nothing changes", () => {
  const same = { mode: undefined, auto: false };
  assert.deepEqual(resolveMode({}, TEAM), same);
  assert.deepEqual(resolveMode({}, TEAM_LIST), same);
  assert.deepEqual(resolveMode(undefined, TEAM), same);
  assert.deepEqual(resolveMode({ orchestratorAgent: "writer" }, TEAM), same);
  assert.deepEqual(resolveMode({}, undefined), same);
  assert.deepEqual(resolveMode({}, null), same);
  assert.deepEqual(resolveMode({}, { agents: "broken" }), same);
});

// ---- the whole plugin, loaded as OpenClaw loads it ----

const MAIN = { agentId: "main", sessionKey: "agent:main:main", runId: "r1" };
const exec = (command) => ({ toolName: "exec", params: { command } });
const SLEEP = exec("sleep 600");
const PUSH = exec("git push origin main"); // gitSafety: a team rule, refused in enforce and off in solo
const SPAWN = { toolName: "sessions_spawn", params: { agentId: "main", task: "Fix the failing test in src/app.test.js" } }; // orchestratorOnly
const rule = (r) => (r && r.block ? r.rule || /token-guard/.exec(r.blockReason || "")?.[0] || "blocked" : null);
const blocked = (r) => Boolean(r && r.block);
// What the checks say for one call with a given plugin config, without the plugin around them.
const direct = (event, cfg) => policyDecide(event, MAIN, {}, cfg) || decide(event, MAIN, createState(), cfg);

test("a registry install on one agent (no mode, no coordinator) runs as solo", async () => {
  for (const config of [ONE, FRESH]) {
    const p = await loadPlugin({ config });
    assert.equal(blocked(p.call("before_tool_call", SLEEP, MAIN)), true, "a long sleep is still refused");
    for (const e of [PUSH, SPAWN, exec("npm run build")]) {
      const r = p.call("before_tool_call", e, MAIN);
      assert.equal(blocked(r), false, `${e.toolName} ${JSON.stringify(e.params)} -> ${rule(r)}: ${r && r.blockReason}`);
    }
    assert.ok(p.logs.some((l) => /^info token-guard registered .*"mode":"solo"/.test(l)), p.logs.join("\n"));
    assert.ok(p.logs.some((l) => /no agent called "coordinator", so it runs in solo mode/.test(l)), p.logs.join("\n"));
    assert.equal(p.api.pluginConfig.mode, undefined, "the config object OpenClaw handed over is not changed");
  }
});

test("a team (a coordinator, no mode) is exactly as before: every rule", async () => {
  // these two calls are refused when mode is unset; that is what "as before" means here
  assert.equal(blocked(direct(PUSH, {})), true);
  assert.equal(blocked(direct(SPAWN, {})), true);
  for (const config of [TEAM, TEAM_LIST]) {
    const p = await loadPlugin({ config });
    assert.equal(blocked(p.call("before_tool_call", SLEEP, MAIN)), true);
    assert.equal(blocked(p.call("before_tool_call", PUSH, MAIN)), true, "git push to main is refused in a team");
    assert.equal(blocked(p.call("before_tool_call", SPAWN, MAIN)), true, "only the coordinator dispatches in a team");
    assert.ok(p.logs.some((l) => /^info token-guard registered .*"mode":"enforce"/.test(l)), p.logs.join("\n"));
    assert.equal(p.logs.some((l) => /solo mode/.test(l)), false);
  }
});

test("a gateway config the plugin cannot read keeps the default", async () => {
  for (const config of [undefined, null, "not a config", { agents: "broken" }]) {
    const p = await loadPlugin({ config });
    assert.equal(blocked(p.call("before_tool_call", PUSH, MAIN)), true, JSON.stringify(config));
    assert.ok(p.logs.some((l) => /^info token-guard registered .*"mode":"enforce"/.test(l)), p.logs.join("\n"));
  }
});

test("an explicit mode wins over what the gateway looks like", async () => {
  // enforce on a gateway with no coordinator: the team rules stay on
  let p = await loadPlugin({ pluginConfig: { mode: "enforce" }, config: ONE });
  assert.equal(blocked(p.call("before_tool_call", PUSH, MAIN)), true);
  assert.equal(p.logs.some((l) => /solo mode/.test(l)), false);
  // solo on a gateway with a coordinator: the team rules are off
  p = await loadPlugin({ pluginConfig: { mode: "solo" }, config: TEAM });
  assert.equal(blocked(p.call("before_tool_call", PUSH, MAIN)), false);
  assert.equal(blocked(p.call("before_tool_call", SLEEP, MAIN)), true);
  // warn on a gateway with no coordinator: nothing is refused
  p = await loadPlugin({ pluginConfig: { mode: "warn" }, config: ONE });
  assert.equal(blocked(p.call("before_tool_call", SLEEP, MAIN)), false);
  assert.ok(p.logs.some((l) => /^info token-guard registered .*"mode":"warn"/.test(l)));
});

test("the orchestrator's id comes from the config: a team whose coordinator has another name is still a team", async () => {
  const gateway = { agents: { entries: { lead: {}, writer: {} } } };
  let p = await loadPlugin({ pluginConfig: { orchestratorAgent: "lead" }, config: gateway });
  assert.equal(blocked(p.call("before_tool_call", PUSH, { agentId: "writer", sessionKey: "agent:writer:main", runId: "r1" })), true);
  assert.equal(p.logs.some((l) => /solo mode/.test(l)), false);
  // the same gateway without orchestratorAgent set: no agent called "coordinator", so solo
  p = await loadPlugin({ config: gateway });
  assert.equal(blocked(p.call("before_tool_call", PUSH, { agentId: "writer", sessionKey: "agent:writer:main", runId: "r1" })), false);
});
