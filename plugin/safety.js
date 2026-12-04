// Mode "safety" (owner 2026-11-22: "I don't want a babysitter for 11 senior agents").
//
// In this mode the guard stops only what can hurt the owner or break the team's structure: secrets, the gateway,
// access tokens, protected rules and config, git history, real usage limits, a restart in progress, and who does what
// (the orchestrator dispatches, a worker works). Every other rule (queues, budgets, brief format, waiting, polling,
// models, topics) is off: `on(rule)` is false for it, so its check never fires and the agents decide.
//
// Measured 2026-11-20..22: of 971 dispatches 270 started; about 580 of the refusals were the guard's own process rules.

const SAFETY_RULES = new Set([
  // secrets (secrets.js enforces all of its rules in every mode)
  "secretRead", "secretInPush", "secretInFile", "secretInCommand", "secretOutbound",
  // the gateway, the host and access
  "gatewayControl", "tokenRotate", "vmOnHost", "protectedFile", "protectedConfig", "backChannel", "modelPin", "spawnRuntime",
  // git history and main
  "gitSafety",
  // what really cannot run now: a usage limit, the weekly reserve, a restart, a task at its time limit
  "claudeLimited", "bothLimited", "weeklyPace", "maintenance", "taskTime",
  // who does what
  "orchestratorOnly", "subagentsOff", "spawnByWorker", "sendByWorker", "sendToStandingChat", "sendToSpent",
  // the board is the record: a task has an item, a real project, and only checked work is approved
  "boardItems", "unknownProject", "boardApproval", "userPathProof",
  // the same call or the same message again and again
  "retryBlocked", "repeatMessage",
  // the orchestrator's posts (owner 2026-11-28: "too many spam messages in the team topic"): no acknowledgements,
  // a cap per hour (posts.js)
  "ackPost", "postLimit",
  // the owner's limit on tasks at once for the whole team (2026-11-28: 3)
  "maxRunning",
  // fuses against a runaway (owner 2026-11-22: "no loop wasting, no call wasting"): set far above normal work, they end
  // a task or an orchestrator run that will not stop, and a third try on an item whose last tries moved nothing
  // (2026-11: one woken run made 617 Opus calls in six hours; items past 10 tasks took half of all tasks)
  "taskBudget", "runBudget", "loopBreak",
]);

// Mode "solo": for one person or a few agents with no coordinator, board or team chat. It keeps what saves tokens
// (bad waiting, polling, repeats, runaway runs) and what keeps secrets in, and switches off every rule about who
// may do what, so nothing here assumes an agent called "coordinator" or a task board.
const SOLO_RULES = new Set([
  // secrets (secrets.js enforces all of its rules in every mode)
  "secretRead", "secretInPush", "secretInFile", "secretInCommand", "secretOutbound",
  // waiting badly: sleeps, sleep loops, polling a job or a status again and again
  "foregroundSleep", "backgroundSleep", "sleepLoop", "maxPollsPerRun", "maxPollsPerJob", "maxStatusChecksPerRun",
  // the same call or the same message again and again
  "repeatCommand", "retryBlocked", "repeatMessage",
  // runaway runs: a checkpoint every N tool calls and a hard stop
  "checkpoint", "maxToolCallsPerRun",
]);

const QUIET = { safety: SAFETY_RULES, solo: SOLO_RULES };

// A mode that switches whole rules off (safety, solo), as opposed to enforce (all on) and warn (all logged).
function quietMode(mode) {
  return Object.prototype.hasOwnProperty.call(QUIET, mode);
}

// Does this rule stop a call in this mode? warn: never; safety and solo: only their own rules; otherwise always.
function enforces(mode, rule) {
  if (mode === "warn") return false;
  if (quietMode(mode)) return QUIET[mode].has(rule);
  return true;
}

// Is this rule's check evaluated at all? Only safety and solo switch checks off; warn still evaluates and logs them.
function ruleOn(mode, rule) {
  return !quietMode(mode) || QUIET[mode].has(rule);
}

// Is there an agent with this id in the gateway's config? Like the installer's test (install/_plan.py, has_agent):
// agents.entries keyed by id, or the older agents.list. When in doubt it says yes (the id in other letter case, an
// entry of an odd shape), so a team is never taken for one person. true or false, or null when the config cannot be
// read (not an object, or an agents section of a shape this does not know).
function hasAgent(gatewayConfig, agentId) {
  const plain = (v) => Boolean(v) && typeof v === "object" && !Array.isArray(v);
  if (!plain(gatewayConfig)) return null;
  const agents = gatewayConfig.agents;
  if (agents === undefined || agents === null) return false; // a fresh config: only the built-in agent
  if (!plain(agents)) return null;
  const want = String(agentId || "").trim().toLowerCase();
  const same = (id) => typeof id === "string" && id.trim().toLowerCase() === want;
  const { entries, list } = agents;
  if (entries !== undefined && entries !== null && !plain(entries)) return null;
  if (list !== undefined && list !== null && !Array.isArray(list)) return null;
  if (entries && Object.keys(entries).some(same)) return true;
  return (list || []).some((e) => plain(e) && same(e.id));
}

// The mode the guard runs in. A mode set in the plugin's config always wins. With none set, a gateway that has no
// agent with the orchestrator's id is one person's setup, not a team, so the guard runs as "solo": the default
// ("enforce": every rule) assumes a coordinator, a board and a team chat, and would stop a single agent's normal work.
// With that agent present, or when the gateway's config cannot be read, nothing changes: mode stays unset, which every
// check treats as "enforce". Returns { mode, auto }; auto is true only when solo was chosen here.
function resolveMode(pluginConfig, gatewayConfig) {
  const cfg = pluginConfig || {};
  if (cfg.mode) return { mode: cfg.mode, auto: false };
  if (hasAgent(gatewayConfig, cfg.orchestratorAgent || "coordinator") === false) return { mode: "solo", auto: true };
  return { mode: undefined, auto: false };
}

export { SAFETY_RULES, SOLO_RULES, enforces, ruleOn, quietMode, hasAgent, resolveMode };
