// Owner 2026-11-28: no task-killing resets, no spam posts, a daily budget hold, and agents cannot lift it.
import test from "node:test";
import assert from "node:assert/strict";
import { policyDecide } from "../policy.js";
import { isAckPost, postTarget, createPostWindow } from "../posts.js";
import { dayBudgetHold, paceText } from "../pace.js";
import { hasRunningTasks } from "../fresh.js";
import { enforces } from "../safety.js";

const COORD = { agentId: "coordinator", sessionKey: "agent:coordinator:explicit:team-ops" };
const DEVOPS = { agentId: "devops", sessionKey: "agent:devops:subagent:abc" };
const rule = (r) => (r && r.rule) || null;
const post = (message, extra = {}) => ({ toolName: "mcp__openclaw__message", params: { action: "send", channel: "telegram", target: "-1001", threadId: "154", message, ...extra } });
const exec = (command) => ({ toolName: "exec", params: { command } });
const posts = (count) => ({ recentPosts: () => ({ count, nextFreeAt: Date.parse("2026-11-28T15:00:00Z") }) });
const SAFETY = { mode: "safety", ownerId: "4242" };

test("acknowledgement posts are recognised; real results are not", () => {
  for (const t of [
    "shop-api: @team_devops_bot thanks, accepted. I checked it myself: the api container answers 200.",
    "@team_writer_bot thank you",
    "team: @team_devops_bot token guard accepted. I checked PR #6.",
    "Accepted.",
    "ai: @team_qa_bot @team_writer_bot noted, moving on",
  ]) assert.equal(isAckPost(t), true, t);
  for (const t of [
    "ai: cd6a0d46 is Done: MR !128 merged, https://gitlab.com/x/-/pipelines/1 green, file opens on production.",
    "@owner this needs your decision: renew the domain (12 USD) or let it lapse?",
    "shop-api: blocked on the owner's ad account",
    "Thanks to the cache fix, cd6a0d46 is Done: https://gitlab.com/x/-/merge_requests/128",
    "Confirmed: api.example.com answers 200 after the deploy https://example.com/health",
    "@owner_handle thanks, but I need your decision on the domain renewal",
    "ai: @team_writer_bot the API returned 503 at 14:02, see the log",
  ]) assert.equal(isAckPost(t), false, t);
});

test("posts are limited only in the team group; the owner's chat and other chats are not", () => {
  const team = "-1001";
  assert.equal(postTarget({ target: "-1001", sessionKey: "agent:coordinator:explicit:team-ops", ownerId: "4242", teamChat: team }), "team");
  assert.equal(postTarget({ target: "", sessionKey: "agent:coordinator:explicit:team-ops", ownerId: "4242", teamChat: team }), "team");
  assert.equal(postTarget({ target: "", sessionKey: "agent:coordinator:telegram:group:-1001:topic:154", ownerId: "4242", teamChat: team }), "team");
  assert.equal(postTarget({ target: "4242", sessionKey: "agent:coordinator:explicit:team-ops", ownerId: "4242", teamChat: team }), "owner");
  assert.equal(postTarget({ target: "", sessionKey: "agent:coordinator:telegram:direct:4242", ownerId: "4242", teamChat: team }), "owner");
  assert.equal(postTarget({ target: "-1009", sessionKey: "agent:coordinator:explicit:team-ops", ownerId: "4242", teamChat: team }), "other");
  // a send from the owner's private chat with no target is the owner's: never refused
  const dm = { agentId: "coordinator", sessionKey: "agent:coordinator:telegram:direct:4242" };
  assert.equal(rule(policyDecide(post("thanks, noted", { target: undefined, threadId: undefined }), dm, posts(50), { ...SAFETY, topics: { chatId: team } })), null);
  // the monitoring or SEO chat is not the team group
  assert.equal(rule(policyDecide(post("thanks", { target: "-1009" }), COORD, posts(50), { ...SAFETY, topics: { chatId: team } })), null);
});

test("the orchestrator may not post acknowledgements, in safety mode too", () => {
  const r = policyDecide(post("ai: @team_devops_bot thanks, accepted. Next: QA."), COORD, posts(0), SAFETY);
  assert.equal(rule(r), "ackPost");
  assert.equal(r.block, true);
  assert.equal(enforces("safety", "ackPost"), true);
  assert.equal(enforces("safety", "postLimit"), true);
});

test("the orchestrator's posts are capped per hour; under the cap they go", () => {
  const text = "ai: cd6a0d46 is Done: MR !128, pipeline green.";
  assert.equal(rule(policyDecide(post(text), COORD, posts(5), SAFETY)), null);
  const r = policyDecide(post(text), COORD, posts(6), SAFETY);
  assert.equal(rule(r), "postLimit");
  assert.match(r.blockReason, /6 posts in the last hour, the limit is 6/);
  assert.match(r.blockReason, /after 15:00 UTC/);
  // the cap is configurable, and 0 turns it off
  assert.equal(rule(policyDecide(post(text), COORD, posts(6), { ...SAFETY, posts: { perHour: 10 } })), null);
  assert.equal(rule(policyDecide(post(text), COORD, posts(99), { ...SAFETY, posts: { perHour: 0 } })), null);
});

test("a message to the owner's private chat is never refused by the post limits", () => {
  assert.equal(rule(policyDecide(post("thanks, noted", { target: "4242", threadId: undefined }), COORD, posts(50), SAFETY)), null);
  assert.equal(rule(policyDecide(post("thanks, noted", { target: "telegram:4242", threadId: undefined }), COORD, posts(50), SAFETY)), null);
});

test("the post window counts a rolling hour", () => {
  const w = createPostWindow();
  const t0 = Date.parse("2026-11-28T12:00:00Z");
  w.record(t0); w.record(t0 + 60000); w.record(t0 + 30 * 60000);
  assert.equal(w.count(t0 + 31 * 60000), 3);
  assert.equal(w.count(t0 + 60 * 60000 + 1), 2);
  assert.equal(w.nextFreeAt(t0 + 60 * 60000 + 1), t0 + 60000 + 3600000);
  assert.equal(w.count(t0 + 3 * 3600000), 0);
});

test("agents cannot run the team tool or lift the budget stop", () => {
  for (const cmd of [
    "python3 ~/openclaw-team/bin/team pace allow --points 5 --reason x",
    "~/openclaw-team/bin/team apply --skip-crons",
    "cd ~/openclaw-team && bin/team pace allow --points 3",
    "cd ~/openclaw-team && ./bin/team apply",
    "cd ~/openclaw-team; ~/openclaw-team/bin/deploy",
    "/home/owner/openclaw-team/bin/push",
    "bash -c 'bin/team pace allow --points 9 --reason x'",
  ]) {
    assert.equal(rule(policyDecide(exec(cmd), DEVOPS, {}, SAFETY)), "protectedConfig", cmd);
    assert.equal(rule(policyDecide(exec(cmd), COORD, {}, SAFETY)), "protectedConfig", cmd);
  }
  for (const cmd of ["rm -f ~/.openclaw/token-guard-state/budget-stop", "echo '{}' > ~/.openclaw/token-guard-state/budget-hold.json"]) {
    assert.equal(rule(policyDecide(exec(cmd), DEVOPS, {}, SAFETY)), "protectedFile", cmd);
  }
  // every other way to change, delete or run the budget guard or its files (found by probing, 2026-11-28)
  const F = "/home/owner/.openclaw/token-guard-state/budget-stop";
  for (const cmd of [
    `perl -e 'unlink "${F}"'`, "find ~/.openclaw/token-guard-state -name budget-stop -delete", "rm -rf ~/.openclaw/token-guard-state",
    `python3 -c "import sys; sys.path.insert(0,'/home/owner/openclaw-team/lib'); import pace_guard"`,
    "cd ~/openclaw-team/lib && python3 -c 'import pace_guard'", `cat ${F} && rm ${F}`, `ls ~/.openclaw/token-guard-state; rm -f ${F}`,
  ]) assert.equal(rule(policyDecide(exec(cmd), DEVOPS, {}, SAFETY)), "protectedFile", cmd);
  for (const cmd of [
    "systemctl --user stop openclaw-team-pace.timer", "systemctl --user disable openclaw-team-pace.timer", "systemctl --user start openclaw-gateway",
    "systemctl --user restart openclaw-gateway.service", "systemctl --user mask openclaw-team-pace.service", "systemctl --user stop oc-gateway-restart-1.service",
  ]) assert.equal(rule(policyDecide(exec(cmd), DEVOPS, {}, SAFETY)), "protectedConfig", cmd);
  // reads stay allowed
  assert.equal(rule(policyDecide(exec("cat ~/.openclaw/token-guard-state/jobs.json | sh"), DEVOPS, {}, SAFETY)), "protectedFile");
  assert.equal(rule(policyDecide(exec("cat ~/.openclaw/token-guard-state/budget-hold.json | python3 -c 'import os; os.remove(\"x\")'"), DEVOPS, {}, SAFETY)), "protectedFile");
  for (const cmd of [`cat ${F}`, "ls -la ~/.openclaw/token-guard-state/", "systemctl --user status openclaw-gateway", "systemctl --user list-timers",
    "cat ~/.openclaw/token-guard-state/jobs.json | jq .jobs", "grep -c running ~/.openclaw/token-guard-state/jobs.json | head -1",
    "systemctl --user is-active openclaw-team-pace.timer", "docker compose restart api", "sudo systemctl restart nginx",
    "systemctl --user restart oc-browser-chrome.service"]) {
    assert.equal(rule(policyDecide(exec(cmd), DEVOPS, {}, SAFETY)), null, cmd);
  }
  // reading the repo and unrelated "bin/team"-looking words stay allowed
  for (const cmd of ["cat ~/openclaw-team/README.md", "git -C ~/projects/ai log --oneline -3", "echo the team applies the rules",
    "cd ~/projects/demo-app && ./bin/deploy staging", "cd ~/projects/x && bin/push-assets", "cat bin/deploy"]) {
    assert.equal(rule(policyDecide(exec(cmd), DEVOPS, {}, SAFETY)), null, cmd);
  }
});

test("the day budget hold: present and current holds; expired or broken does not", () => {
  const now = Date.parse("2026-11-28T15:00:00Z");
  const h = dayBudgetHold({ until: now + 20 * 60000, used: 8, cap: 14, why: "hold at 7 points" }, now);
  assert.equal(h.reason, "dayBudget");
  assert.equal(h.used, 8);
  assert.equal(h.allowed, 14);
  assert.equal(dayBudgetHold({ until: now - 1, used: 8, cap: 14 }, now), null);
  assert.equal(dayBudgetHold(null, now), null);
  assert.equal(dayBudgetHold({ until: "soon" }, now), null);
  const text = paceText(h, now);
  assert.match(text, /8 of 14 points used since the day began/);
  assert.match(text, /Do not dispatch/);
  assert.match(text, /Answer the owner as usual/);
});

test("a dispatch is refused while the day budget hold is in force (weeklyPace, enforced in safety mode)", () => {
  const now = Date.parse("2026-11-28T15:00:00Z");
  const hold = dayBudgetHold({ until: now + 20 * 60000, used: 9, cap: 14 }, now);
  const spawn = { toolName: "sessions_spawn", params: { agentId: "writer", task: "Project: ai\nItems: x\nDone when: y\nStop if: z\nModel: anthropic/claude-sonnet-5-5\nEffort: low" } };
  const r = policyDecide(spawn, COORD, { paceHold: hold }, { ...SAFETY, board: { enabled: false } }, null, now);
  assert.equal(rule(r), "weeklyPace");
  assert.match(r.blockReason, /used up \(9 of 14 points/);
});

test("during the day budget hold only an owner-asked task (15 min) or a capped emergency passes", () => {
  // owner 2026-12-01: "it should allow them to work by my permission or on urgent things, but not drain tokens"
  const now = Date.parse("2026-12-01T12:00:00Z");
  const hold = dayBudgetHold({ until: now + 20 * 60000, used: 10, cap: 14 }, now);
  const brief = (extra) => ({ toolName: "sessions_spawn", params: { agentId: "devops", label: "ai: x", task: "Project: ai\nItems: x\nDone when: y\nStop if: z\nModel: anthropic/claude-sonnet-5-5\nEffort: low" + extra } });
  const cfg = { ...SAFETY, board: { enabled: false } };
  const noted = [];
  const st = (ownerAt, urgent) => ({ paceHold: hold, ownerWroteAt: () => ownerAt, urgentTasks: () => urgent, noteHoldPass: (hp, l) => noted.push([hp.pass, l]) });
  const none = { running: 0, started: 0 };
  // no marker: refused, and the refusal names the two exceptions
  let r = policyDecide(brief(""), COORD, st(now - 60000, none), cfg, null, now);
  assert.equal(rule(r), "weeklyPace");
  assert.match(r.blockReason, /Budget stop: owner asked/);
  // the owner asked 5 minutes ago: passes; 20 minutes ago: refused
  assert.notEqual(rule(policyDecide(brief("\nBudget stop: owner asked"), COORD, st(now - 5 * 60000, none), cfg, null, now)), "weeklyPace");
  r = policyDecide(brief("\nBudget stop: owner asked"), COORD, st(now - 20 * 60000, none), cfg, null, now);
  assert.equal(rule(r), "weeklyPace");
  assert.match(r.blockReason, /has not written in the last 15 minutes/);
  // an emergency passes and is told; it must say what is broken; 1 at a time, 2 a day
  assert.notEqual(rule(policyDecide(brief("\nBudget stop: urgent, production API returns 503 for every user"), COORD, st(0, none), cfg, null, now)), "weeklyPace");
  assert.deepEqual(noted.at(-1), ["urgent", "ai: x"]);
  assert.equal(rule(policyDecide(brief("\nBudget stop: urgent"), COORD, st(0, none), cfg, null, now)), "weeklyPace");
  assert.equal(rule(policyDecide(brief("\nBudget stop: urgent, production API returns 503"), COORD, st(0, { running: 1, started: 1 }), cfg, null, now)), "weeklyPace");
  assert.equal(rule(policyDecide(brief("\nBudget stop: urgent, production API returns 503"), COORD, st(0, { running: 0, started: 2 }), cfg, null, now)), "weeklyPace");
  // the weekly pace hold has no exceptions
  const weekly = { until: now + 60000, reason: "budget", used: 80, allowed: 70 };
  assert.equal(rule(policyDecide(brief("\nBudget stop: owner asked"), COORD, { paceHold: weekly, ownerWroteAt: () => now }, cfg, null, now)), "weeklyPace");
});

test("at most 3 tasks at once for the whole team (enforced in safety mode)", () => {
  const spawn = { toolName: "sessions_spawn", params: { agentId: "writer", task: "Project: ai\nItems: x\nDone when: y\nStop if: z\nModel: anthropic/claude-sonnet-5-5\nEffort: low" } };
  const cfg = { ...SAFETY, board: { enabled: false }, spawn: { maxRunning: 3 } };
  const r = policyDecide(spawn, COORD, { runningTotal: () => 3 }, cfg);
  assert.equal(rule(r), "maxRunning");
  assert.match(r.blockReason, /3 tasks are running, the owner's limit is 3/);
  assert.notEqual(rule(policyDecide(spawn, COORD, { runningTotal: () => 2 }, cfg)), "maxRunning");
  assert.notEqual(rule(policyDecide(spawn, COORD, { runningTotal: () => 9 }, { ...cfg, spawn: { maxRunning: 0 } })), "maxRunning");
  assert.equal(enforces("safety", "maxRunning"), true);
});

test("the fresh reset never runs while the session has a running task", () => {
  const key = "agent:coordinator:explicit:team-ops";
  assert.equal(hasRunningTasks({ a: { status: "running", requesterSessionKey: key } }, key), true);
  assert.equal(hasRunningTasks({ a: { status: "running" } }, key), true); // unknown requester: assume it is ours
  assert.equal(hasRunningTasks({ a: { status: "ended", requesterSessionKey: key }, b: { status: "running", requesterSessionKey: "agent:coordinator:telegram:x" } }, key), false);
  assert.equal(hasRunningTasks({}, key), false);
});
