import { paceText, holdPass } from "./pace.js";
import { isAckPost, postTarget, mergePostsConfig } from "./posts.js";
import { enforces, ruleOn } from "./safety.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DISPATCHABLE, normStatus } from "./board.js";
import { correctTopic, projectsMentioned } from "./topics.js";

// Team policy enforced on every tool call, for every agent. Pure: decisions
// only, no OpenClaw imports. policyDecide() returns undefined (allow),
// { params } (rewrite) or { block, blockReason, rule }.

const HOME = os.homedir();

const DEFAULT_POLICY = {
  orchestratorAgent: "coordinator",
  orchestratorMaxCallsPerRun: 60, // tool calls in one orchestrator run (0 = no limit)
  requireChecksBeforePush: true, // a task pushes only after running its project's pipeline steps locally
  workspaceRoot: "~/.openclaw/workspace",
  protect: {
    enabled: true,
    paths: [
      "~/.openclaw/openclaw.json*",
      "~/.openclaw/gateway.systemd.env",
      "~/.openclaw/token-guard/**",
      "~/.openclaw/token-guard-state/**",
      "~/.openclaw/team/**",
      "~/.openclaw/inbox/**",
      "~/.openclaw/bin/**",
      "~/.openclaw/extensions/**",
      "~/.openclaw/npm/**",
      "~/.openclaw/state/**",
      "~/.openclaw/secrets/**",
      "~/.openclaw/agents/*/agent/**",
      "~/.openclaw/workspace/AGENTS.md",
      "~/.openclaw/workspace/*/AGENTS.md",
      "~/.openclaw/workspace/*/SOUL.md",
      "~/.openclaw/workspace/*/IDENTITY.md",
      "~/.openclaw/workspace/*/USER.md",
      "~/.openclaw/workspace/*/TOOLS.md",
      "~/.openclaw/workspace/*/HEARTBEAT.md",
      "~/.openclaw/workspace/*/MEMORY.md",
      "~/.openclaw/workspace/*/skills/**",
      "~/.config/systemd/user/openclaw-*",
      "~/openclaw-team/**",
      "~/openclaw-token-guard/**",
    ],
  },
  // The orchestrator's message-tool posts (posts.js): no acknowledgements, at most perHour in a rolling hour.
  posts: { perHour: 6, noAcks: true },
  backChannels: {
    enabled: true,
    blockedTools: ["SendMessage", "TeamCreate", "TeamDelete", "conversations_send", "conversations_turn", "cron", "gateway"],
  },
  orchestratorOnly: { enabled: true },
  pins: { enabled: true },
  // agent = the PM, who may also edit the board and keeps the queue's order; wip = items in hand at once (0 = no queue)
  board: { enabled: true, requireItems: true, agent: "product", wip: 1, projectOrder: [], maxOpen: 0, maxTasksByAgent: {} }, // maxOpen: the PM adds nothing while this many items are open (0 = no limit); maxTasksByAgent: { agent: tasks it may run at once } (unset = no per-agent limit)
  topics: { enabled: true, chatId: "", teamTopic: 160, keepTopics: [] }, // keepTopics: posts there are never moved
  taskPaths: { enabled: true, roles: ["writer", "designer", "qa", "reviewer"] },
  projects: {}, // { name: { topic, path, aliases, strict } }
  // Code maps (graphify): a task in one of these projects queries its map before it searches or reads code.
  graphs: { enabled: false, root: "~/graphs", bin: "~/.openclaw/bin/graphify", budget: 1500, projects: [], agents: [] }, // agents = those with a shell (empty = all)
  spawn: {
    enabled: true,
    maxRunning: 0, // tasks at once for the whole team (0 = no cap); OpenClaw's maxConcurrent counts per spawning session only
    cleanup: "delete",
    minRunTimeoutSeconds: 1800,
    defaultRunTimeoutSeconds: 3600,
    allowedModels: [
      "anthropic/claude-opus-5-5",
      "anthropic/claude-sonnet-5-5",
      "anthropic/claude-haiku-5-5",
    ],
    allowedThinking: ["off", "minimal", "low", "medium", "high"],
    // Off by default: while Claude is at its limit, tasks wait for the reset. Set a Codex model here
    // (and add it to allowedModels) to move new tasks to Codex instead.
    codexModel: "",
    allowAcp: false, // sessions_spawn runtime "acp" (external harnesses such as the Codex CLI)
    claudeFallbackModel: "anthropic/claude-sonnet-5-5", // when Codex is on and at its limit
    limitedProviders: ["anthropic"],
  },
};

const RULES_MESSAGE =
  "Rules, personas, the guard and the OpenClaw config are managed only in the owner's openclaw-team repo. " +
  "You cannot change them. If a rule is wrong, say so in your final answer (or ask the orchestrator to raise it with the owner).";

function mergePolicy(cfg) {
  const c = cfg || {};
  const merged = {};
  for (const [key, value] of Object.entries(DEFAULT_POLICY)) {
    if (value && typeof value === "object" && !Array.isArray(value)) {
      merged[key] = Object.assign({}, value, c[key] && typeof c[key] === "object" ? c[key] : {});
    } else {
      merged[key] = c[key] !== undefined ? c[key] : value;
    }
  }
  return merged;
}

function expandHome(p) {
  return String(p).replace(/^~(?=\/|$)/, HOME).replace(/^\$\{?HOME\}?(?=\/|$)/, HOME);
}

function escapeRe(s) {
  return s.replace(/[.+^${}()|[\]\\]/g, "\\$&");
}

// "**" = anything, "*" = one path segment (or the rest of a file name).
function globBody(pattern) {
  return pattern.split("**").map((part) => part.split("*").map(escapeRe).join("[^/\\s'\"]*")).join("[^\\s'\"]*");
}

const patternCache = new Map();
function compileProtect(paths) {
  const key = JSON.stringify(paths);
  let hit = patternCache.get(key);
  if (hit) return hit;
  const exact = [];
  const inText = [];
  for (const raw of paths || []) {
    const abs = expandHome(raw);
    exact.push(new RegExp(`^${globBody(abs)}$`));
    const rel = abs.startsWith(HOME + "/") ? abs.slice(HOME.length + 1) : null;
    const forms = [globBody(abs)];
    if (rel) forms.push(`~/${globBody(rel)}`, `\\$\\{?HOME\\}?/${globBody(rel)}`);
    inText.push(new RegExp(`(?:${forms.join("|")})`));
  }
  hit = { exact, inText };
  patternCache.set(key, hit);
  return hit;
}

function agentWorkspace(policy, agentId) {
  return path.join(expandHome(policy.workspaceRoot), agentId || "");
}

function resolveToolPath(policy, agentId, p) {
  const s = expandHome(String(p || "").trim());
  if (!s) return "";
  return path.resolve(agentWorkspace(policy, agentId), s);
}

function isProtectedPath(policy, absPath) {
  if (!absPath) return false;
  return compileProtect(policy.protect.paths).exact.some((re) => re.test(absPath));
}

// Workspace-managed file names, for commands that name them relative to the workspace.
const MANAGED_BASENAMES = /(?:^|[\s'"=;&|(])(?:\.\/)?(AGENTS|SOUL|IDENTITY|USER|TOOLS|HEARTBEAT|MEMORY)\.md\b/;

function mentionsProtected(policy, command, agentId, workdir) {
  const { inText } = compileProtect(policy.protect.paths);
  if (inText.some((re) => re.test(command))) return true;
  // A bare AGENTS.md etc. is the agent's own workspace file unless the command clearly works elsewhere.
  const elsewhere = workdir && !expandHome(workdir).startsWith(expandHome(policy.workspaceRoot));
  if (!elsewhere && MANAGED_BASENAMES.test(command) && !/(?:^|\s)cd\s+(?!~\/\.openclaw|\$HOME\/\.openclaw|\/home\/[^/]+\/\.openclaw)\S/.test(command)) {
    return true;
  }
  return false;
}

// ---- tool helpers ----

function bareTool(name) {
  return String(name || "").split("__").pop();
}

const WRITE_TOOLS = new Set(["Write", "Edit", "MultiEdit", "NotebookEdit", "write", "edit", "apply_patch", "file_write", "fs_write", "create_file", "str_replace_editor"]);

function toolWritePaths(toolName, params) {
  const out = [];
  for (const key of ["file_path", "path", "notebook_path", "target", "filePath", "file"]) {
    if (typeof params[key] === "string") out.push(params[key]);
  }
  if (Array.isArray(params.files)) for (const f of params.files) if (f && typeof f.path === "string") out.push(f.path);
  if (Array.isArray(params.edits)) for (const e of params.edits) if (e && typeof e.file_path === "string") out.push(e.file_path);
  const patch = typeof params.patch === "string" ? params.patch : typeof params.input === "string" ? params.input : "";
  if (patch) {
    for (const m of patch.matchAll(/^\*\*\* (?:Add|Update|Delete) File: (.+)$/gm)) out.push(m[1].trim());
    for (const m of patch.matchAll(/^\+\+\+ (?:b\/)?(.+)$/gm)) if (m[1].trim() !== "/dev/null") out.push(m[1].trim());
  }
  return out;
}

// ---- shell analysis (on the raw text: paths inside quotes count) ----

function rawParts(command) {
  return String(command).split(/&&|\|\||[;|&\n]/).map((s) => s.trim()).filter(Boolean);
}

function headWord(segment) {
  const words = segment.split(/\s+/).filter(Boolean);
  let i = 0;
  while (i < words.length && (/^[A-Za-z_][A-Za-z0-9_]*=/.test(words[i]) || ["sudo", "nohup", "env", "command", "builtin", "nice", "time", "exec", "doas"].includes(words[i]) || words[i].startsWith("-"))) i += 1;
  if (words[i] === "timeout") { i += 1; while (i < words.length && words[i].startsWith("-")) i += 1; i += 1; }
  return String(words[i] || "").replace(/^["'(]+/, "").split("/").pop();
}

const WRITE_HEADS = new Set(["cp", "mv", "rm", "ln", "install", "rsync", "dd", "truncate", "touch", "chmod", "chown", "chgrp",
  "chattr", "patch", "sponge", "unlink", "rmdir", "shred", "tee", "ed", "ex", "vi", "vim", "nvim", "nano", "emacs", "scp", "mkdir", "tar", "unzip"]);
const INTERPRETER_HEADS = /^(python[0-9.]*|node|perl|ruby|php|bash|sh|zsh|dash)$/;
const CODE_WRITES = /open\([^)]*['"][wax+]|\.write(?:_text|_bytes)?\(|json\.dump\(|os\.(?:remove|rename|replace|unlink|chmod|chown|makedirs|mkdir)|shutil\.|\.(?:unlink|rename|replace|touch|chmod)\(|writeFile|appendFile|copyFile|rmSync|renameSync|unlinkSync|mkdirSync|fs\.(?:rm|cp|rename|write)|\bsed\s+-i|\btee\b/;
const REDIRECT = /(?:^|[^0-9&<>|])>{1,2}\s*("[^"]*"|'[^']*'|[^\s;&|]+)/g;

function redirectTargets(command) {
  const out = [];
  for (const m of String(command).matchAll(REDIRECT)) {
    const t = m[1].replace(/^["']|["']$/g, "");
    if (t && t !== "/dev/null" && !t.startsWith("&")) out.push(t);
  }
  return out;
}

// The value given to oc-secret-save on a heredoc is data, never shell: it is dropped before any
// check, so a password with ">" or "rm" in it is not read as a command.
const SECRET_HEREDOC = /(\boc-secret-save\b[^\n]*?<<-?[ \t]*(['"]?)([A-Za-z_][A-Za-z0-9_]*)\2[^\n]*\n)[\s\S]*?\n[ \t]*\3[ \t]*(?=\n|$)/g;

function stripSecretInput(command) {
  return String(command).replace(SECRET_HEREDOC, (m, head, q, tag) => `${head}${tag}`);
}

// A path kept in a shell variable is still that path: `f=~/.openclaw/secrets/x; cat > "$f"` once
// wrote into the protected secrets folder because only literal paths were checked.
const ASSIGN = /(?:^|[\s;&|({])(?:export\s+|local\s+|readonly\s+|declare\s+(?:-[a-zA-Z]+\s+)?)?([A-Za-z_][A-Za-z0-9_]*)=("[^"]*"|'[^']*'|[^\s;&|)]*)/g;
const FOR_IN = /\bfor\s+([A-Za-z_][A-Za-z0-9_]*)\s+in\s+([^;\n]*)/g;

function expandPathVars(policy, command, agentId, workdir) {
  const text = String(command);
  const vars = {};
  for (const re of [ASSIGN, FOR_IN]) {
    for (const m of text.matchAll(re)) {
      const value = m[2].replace(/^["']|["']$/g, "").trim();
      // A command substitution (T="$(cat ~/.openclaw/secrets/x)") holds the file's content, not its path.
      if (!value || /\$\(|`/.test(value)) continue;
      // A protected folder counts too (D=~/.openclaw/secrets; echo x > "$D/new.token").
      if (mentionsProtected(policy, value, agentId, workdir) || mentionsProtected(policy, value.replace(/\/?$/, "/x"), agentId, workdir)) vars[m[1]] = value;
    }
  }
  if (!Object.keys(vars).length) return text;
  return text.replace(/\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?/g, (ref, n) => (n in vars ? vars[n] : ref));
}

const SECRET_HINT =
  "To store a new credential (one the owner sent, or one you created), run `~/.openclaw/bin/oc-secret-save <name> <<'EOF'`, " +
  "then the value on its own line, then `EOF`. It saves ~/.openclaw/secrets/<name> with mode 600 and never prints the value.";

function secretHint(text) {
  return /\.openclaw\/secrets\b|\.(?:token|pass|password|key|secret)\b|credential/i.test(String(text || "")) ? ` ${SECRET_HINT}` : "";
}

function writesProtected(policy, rawCommand, agentId, workdir) {
  const command = expandPathVars(policy, stripSecretInput(rawCommand), agentId, workdir);
  // `cd ~/.openclaw/secrets` names the protected folder itself, without a file under it.
  const cdProtected = (segment) => headWord(segment) === "cd" &&
    (mentionsProtected(policy, segment, agentId, workdir) || mentionsProtected(policy, segment.trim().replace(/\/?$/, "/x"), agentId, workdir));
  if (!mentionsProtected(policy, command, agentId, workdir) && !rawParts(command).some(cdProtected)) return false;
  // Redirections into a protected path.
  for (const t of redirectTargets(command)) {
    if (isProtectedPath(policy, resolveToolPath(policy, agentId, t)) || MANAGED_BASENAMES.test(` ${t}`)) return true;
  }
  // Interpreter code (python -c, node -e, heredocs) may write anywhere in the command, so judge it as a whole.
  const parts = rawParts(command);
  if (parts.some((segment) => INTERPRETER_HEADS.test(headWord(segment))) && CODE_WRITES.test(command)) return true;
  let inProtectedDir = false;
  for (const segment of parts) {
    const head = headWord(segment);
    const mentions = mentionsProtected(policy, segment, agentId, workdir);
    if (head === "cd") { inProtectedDir = cdProtected(segment); continue; }
    const touches = mentions || inProtectedDir;
    if (!touches) continue;
    if (WRITE_HEADS.has(head)) return true;
    // After `cd <protected dir>`, a relative redirect (cat > new.token) writes inside it.
    if (inProtectedDir && redirectTargets(segment).some((t) => !/^[/~$]/.test(t))) return true;
    if (/\bsed\b[^|;&]*\s-[a-zA-Z]*i/.test(segment) || /\bperl\b[^|;&]*\s-[a-zA-Z]*i/.test(segment) || /\bawk\b[^|;&]*-i\s+inplace/.test(segment)) return true;
    if (head === "git" && /\bgit\b[^;&|]*\b(checkout|restore|reset|stash|apply|am|rm|mv|clean|pull|merge|rebase|commit|push)\b/.test(segment)) return true;
    if (/(?:^|\s)tee\b/.test(segment)) return true;
  }
  return false;
}

// openclaw-team's own tool: apply, the daily budget guard (pace), reset, deploy, push, drift, notify.
// (A project's own bin/deploy or bin/push under ~/projects is the project's, not this.)
const TEAM_TOOL = /(?:openclaw-team\/bin\/(?:team|deploy|push)(?![\w-])|(?:^|[\s;&|(`'"])(?:\.\/)?bin\/team\s+(?:apply|pace|reset|drift|notify|heal|gc|disk|graphs)\b)/;

// The guard's state and the daily budget guard (owner 2026-11-28: over 14% a day only with his permission): an agent
// may read them, never change, delete or run them, by any program (perl, find -delete, rm -rf of the folder, python).
const GUARD_STATE = /token-guard-state|budget-(?:stop|hold)|pace[_-]guard|openclaw-team\/lib\b/;
const READ_ONLY_SEG = /^\s*(?:cat|ls|stat|head|tail|grep|egrep|jq|wc|less|file|du|cut)\b[^;&`<>$()]*$/;
// A read: no chaining, redirects or substitutions, and every piped part is a read-only program.
const readOnlyCommand = (cmd) => !/[;&`<>$()]|\|\|/.test(cmd) && String(cmd).split("|").every((seg) => READ_ONLY_SEG.test(seg));
// Starting, stopping or disabling the team's own units (the gateway, the budget guard's timer, the team's timers).
const UNIT_CONTROL = /\bsystemctl\b[^;&|\n]*\b(?:start|restart|stop|kill|disable|enable|mask|unmask|edit|revert|set-property|reload|try-restart|reload-or-restart|reset-failed)\b[^;&|\n]*(?:openclaw-gateway|openclaw-team-|\boc-gateway-)/;

const MUTATING_OPENCLAW = new RegExp(
  "\\bopenclaw\\s+(?:" + [
    "config\\s+(?:set|patch|unset|apply|edit|import|reset|restore)",
    "plugins?\\s+(?:install|uninstall|enable|disable|update|reload|link)",
    "(?:cron|automations?)\\s+(?:add|create|edit|update|rm|remove|delete|enable|disable|run|scratch)",
    "secrets\\s+(?:store\\s+(?:set|rm|import)|apply|configure|reload)",
    "agents?\\s+(?:add|create|delete|remove|set|update|rename|bind|unbind)",
    "models\\s+(?:set|fallbacks|aliases|auth)",
    "doctor\\b[^;&|\\n]*--(?:fix|repair|force)",
    "gateway\\s+(?:install|uninstall)",
    "hooks?\\s+(?:install|enable|disable|uninstall)",
    "channels?\\s+(?:add|remove|login|logout|set|enable|disable)",
    "memory\\s+(?:promote|reset|forget)",
    "update\\b",
  ].join("|") + ")", "i");

// ---- git safety (every agent) ----

const PROTECTED_BRANCH = "(?:refs\\/heads\\/)?(?:main|master|prod|production)";
const GIT_RULES = [
  { re: /\bgit\b[^;&|\n]*\bpush\b[^;&|\n]*\s--no-verify\b/, why: "git push --no-verify skips the hooks that protect main and block secrets" },
  { re: new RegExp(`\\bgit\\b[^;&|\\n]*\\bpush\\b[^;&|\\n]*(?:\\s|:|\\+)${PROTECTED_BRANCH}(?=\\s|$|;|&|\\|)`), why: "pushing to main, master or production directly; push an agent/<task-id> branch and open a merge request" },
  { re: /\bgit\b[^;&|\n]*\bpush\b[^;&|\n]*\s(?:--mirror|--all)\b/, why: "git push --mirror/--all also pushes protected branches" },
  { re: /\bgit\b(?:\s+-C\s+\S+)?\s+config\b[^;&|\n]*\bcore\.hookspath\s+\S/i, why: "changing core.hooksPath switches off the protective hooks" },
  { re: /\bgit\b[^;&|\n]*\s-c\s+core\.hookspath=/i, why: "overriding core.hooksPath switches off the protective hooks" },
];

function gitViolation(command) {
  const text = String(command || "").replace(/'[^']*'|"(?:[^"\\]|\\.)*"/g, '""');
  for (const rule of GIT_RULES) if (rule.re.test(text)) return rule.why;
  return null;
}

// ---- orchestrator-only ----

const ORC_MUTATIONS = [
  /\bgit\b[^;&|\n]*\b(commit|push|merge|rebase|reset|revert|cherry-pick|am|apply|tag|checkout|switch|restore|stash|rm|mv|clean|pull|init|clone)\b/,
  /\b(docker|podman)\b[^;&|\n]*\b(run|start|stop|restart|rm|rmi|build|push|pull|exec|compose|kill|create|update|prune|cp)\b/,
  /\bsystemctl\b[^;&|\n]*\b(start|stop|restart|reload|enable|disable|mask|kill|daemon-reload|edit|set-property)\b/,
  /\b(apt|apt-get|dnf|yum|snap|pip3?|npm|pnpm|yarn|bun|npx|cargo|gem|composer)\b[^;&|\n]*\b(install|add|remove|uninstall|publish|upgrade|update|run|exec|dlx|build|deploy|ci|create)\b/,
  /\bcurl\b[^;&|\n]*(?:-X\s*["']?(?:POST|PUT|PATCH|DELETE)|--request\s*["']?(?:POST|PUT|PATCH|DELETE)|\s(?:-d|--data(?:-\w+)?|-F|--form|-T|--upload-file)\b)/i,
  /\bwget\b[^;&|\n]*--(?:post|method|body)/i,
  /\b(gh|glab)\b[^;&|\n]*\b(create|merge|close|edit|delete|approve|rebase|revert|comment|review|cancel|retry|rerun|set)\b/,
  /\b(kubectl|helm|terraform|ansible|ansible-playbook|pulumi)\b[^;&|\n]*\b(apply|delete|install|upgrade|destroy|create|patch|run)\b/,
  /(?:^|[\s;&|])(?:ssh|scp|rsync|sftp)\s/,
  /(?:^|[\s;&|])(?:\.\/)?[\w./-]*deploy[\w.-]*\.sh\b/,
  /(?:^|[\s;&|])(?:sudo|doas)\s/,
  /\bsed\s+-[a-zA-Z]*i/,
  /\bperl\s+-[a-zA-Z]*i/,
  /(?:^|[\s;&|])(?:rm|mv|cp|ln|chmod|chown|chattr|truncate|dd|install|tee|touch|mkdir|tar|unzip|patch)\s/,
  /\b(kill|pkill|killall)\s/,
];

function orchestratorMutation(policy, rawCommand, agentId) {
  const ws = agentWorkspace(policy, agentId);
  const command = expandPathVars(policy, stripSecretInput(rawCommand), agentId);
  for (const t of redirectTargets(command)) {
    const abs = resolveToolPath(policy, agentId, t);
    if (!(abs.startsWith("/tmp/") || abs.startsWith(ws + "/"))) return `writes to ${t}`;
  }
  const shellOnly = String(command).replace(/'[^']*'|"(?:[^"\\]|\\.)*"/g, '""');
  for (const re of ORC_MUTATIONS) {
    const m = re.exec(shellOnly);
    if (m) return m[0].trim().slice(0, 60);
  }
  return null;
}

// ---- spawn policy ----

// Whether tasks may move to Codex while Claude is at its limit (spawn.codexModel set).
function codexEnabled(cfg) {
  return Boolean(mergePolicy(cfg).spawn.codexModel);
}

function isClaudeModel(model, policy) {
  const provider = String(model || "").split("/")[0];
  return (policy.spawn.limitedProviders || []).includes(provider);
}

// "claude-sonnet-5-5" -> { family: "sonnet", version: [5, 5] }; null for anything else.
function modelVersion(model) {
  const m = /(?:^|\/)(?:claude-)?(opus|sonnet|haiku|fable)-(\d+)(?:[-.](\d+))?(?:$|[^\w])/i.exec(String(model || ""));
  return m ? { family: m[1].toLowerCase(), version: [Number(m[2]), Number(m[3] || 0)] } : null;
}

function normaliseModel(model, allowed) {
  const m = String(model || "").trim();
  if (!m) return "";
  if (allowed.includes(m)) return m;
  // "claude-sonnet-5-5" and the short "sonnet-5-5" both name anthropic/claude-sonnet-5-5
  const hit = allowed.find((a) => a.split("/").pop() === m || a.endsWith("/" + m) || a.split("/").pop() === `claude-${m}`);
  if (hit) return hit;
  // An old or retired version of an allowed family runs on the oldest allowed version at or above it (owner,
  // 2026-11-13: "Sonnet 5.5 or higher; when a version is deprecated, use the next one"). Taking a version out of
  // allowedModels is all it takes to move every request for it to the next.
  const want = modelVersion(m);
  if (!want) return null;
  const up = allowed.map((a) => ({ a, v: modelVersion(a) }))
    .filter((x) => x.v && x.v.family === want.family && (x.v.version[0] - want.version[0] || x.v.version[1] - want.version[1]) >= 0)
    .sort((x, y) => x.v.version[0] - y.v.version[0] || x.v.version[1] - y.v.version[1]);
  if (up.length) return up[0].a;
  // A family taken out of allowedModels altogether (Opus, 2026-11-17: it spends a plan's weekly limit about 1.7
  // times as fast) runs on the newest allowed version of the next family down, instead of failing the dispatch.
  const order = ["opus", "sonnet"];
  if (!order.includes(want.family) || allowed.some((a) => (modelVersion(a) || {}).family === want.family)) return null;
  const down = allowed.map((a) => ({ a, v: modelVersion(a) }))
    .filter((x) => x.v && x.v.family === order[order.indexOf(want.family) + 1])
    .sort((x, y) => y.v.version[0] - x.v.version[0] || y.v.version[1] - x.v.version[1]);
  return down.length ? down[0].a : null;
}

// A brief's own setting line, "Model: <value>" or "Effort: <value>": the colon is required (so "Model
// routing ..." is not one) and only the first word counts.
function briefSetting(text, field) {
  const m = new RegExp(`^[\\s>*#_\\-]*${field}\\s*:\\s*\\**\\s*([\\w./:-]+)`, "im").exec(String(text || ""));
  return m ? m[1].replace(/[.,;]+$/, "") : "";
}

// ---- done means a real user action worked ----

const OPEN_WORK = new Set(["backlog", "todo", "in_progress", "review", "qa"]);
const USER_FACING = /\b(?:bots?|telegram|payments?|checkout|purchase|paid|pay|webhook|stars|gateway|site|website|landing|pricing|store|storefront|go-live|live)\b/i;

function needsUserPath(item) {
  return USER_FACING.test(String(item.title || ""));
}

// A user path is proof only with what the user did, an arrow, and the id of what came back, e.g.
// "User path: sent a photo → enhanced photo back, job 77". A bare "User path: ok", "→ HTTP 200" or "→ works" is not.
// Linear scan, no backtracking regex: it runs in the gateway thread on every done/approve of a user-facing item.
const PROOF_ID = /\b(?:job|payment|message|msg|order|invoice|id|run|chat)\b[\s#:=-]{0,4}(?:id\b[\s#:=-]{0,3})?([0-9a-z][0-9a-z_-]{0,40})/gi;
function isUserPathProof(note) {
  const n = String(note || "");
  const at = n.search(/User path\s*:/i);
  if (at < 0) return false;
  const rest = n.slice(at).replace(/^User path\s*:/i, "").slice(0, 600);
  const arrows = ["→", "->", "=>"].map((a) => rest.indexOf(a)).filter((i) => i >= 0);
  if (!arrows.length) return false;
  const cut = Math.min(...arrows);
  if (!/\S/.test(rest.slice(0, cut))) return false;
  for (const m of rest.slice(cut).matchAll(PROOF_ID)) if (/\d/.test(m[1])) return true;
  return false;
}

// Proof counts from this round of work only: history notes before the item's last reopen (a move back to Backlog,
// To do or In progress) belong to an earlier attempt.
function hasUserPath(item, note) {
  const hist = (item && item.history) || [];
  let from = 0;
  hist.forEach((h, i) => { if (h && h.to && ["backlog", "todo", "in_progress"].includes(normStatus(h.to))) from = i + 1; });
  const notes = [note, item && item.note, ...hist.slice(from).map((h) => h && h.note)];
  return notes.some(isUserPathProof);
}

// ---- quick exits and handoffs read from a worker's report ----

// "RESULT: blocked" with an "Owner action: owner account: <what the owner must do>" line is a finished task, not a failure:
// the item goes straight to Blocked with that reason, without a Review round-trip through the orchestrator, and is not
// dispatched again into the same wall (rule ownerBlocked).
function ownerActionExit(text) {
  const t = String(text || "");
  if (!/^\s*[*_`>]*\s*RESULT\s*[:=-]\s*[*_`]*\s*blocked\b/im.test(t)) return null;
  const m = /^\s*[*_`>-]*\s*Owner action\s*:\s*(.+)$/im.exec(t);
  if (!m) return null;
  const action = m[1].replace(/[*_`]+/g, "").trim();
  const k = OWNER_BLOCK.exec(action);
  if (!k) return null;
  // The stored note must still name the owner reason, or the item is not held.
  return (k.index + k[0].length <= 280 ? action : action.slice(k.index)).slice(0, 280);
}

// The "Handoff:" block that ends a worker's report (at most 10 lines of at most 300 characters), verbatim.
function handoffOf(text) {
  const lines = String(text || "").split("\n");
  let start = -1;
  for (let i = 0; i < lines.length; i++) if (/^\s*[*_`>#-]*\s*Handoff\s*:/i.test(lines[i])) start = i;
  if (start < 0) return null;
  const out = [];
  const first = lines[start].replace(/^\s*[*_`>#-]*\s*Handoff\s*:\s*[*_`]*/i, "").trim();
  if (first) out.push(first.slice(0, 300));
  for (let i = start + 1; i < lines.length && out.length < 10; i++) {
    const l = lines[i];
    if (/^\s*```/.test(l) || /^\s*RESULT\s*[:=-]/i.test(l)) break;
    if (!l.trim()) { if (out.length) break; continue; }
    out.push(l.replace(/\s+$/, "").slice(0, 300));
  }
  return out.length ? out.join("\n") : null;
}

const HANDOFF_HEAD = "Last Handoff (verbatim; do not re-check what it proves):";
const HANDOFF_SKIP_OUTCOMES = new Set(["error", "timeout", "killed", "lost"]);

// Every brief carries each item's last Handoff verbatim, from the newest task on that item that ended normally in the
// last 48 hours and wrote one. Orchestrators were asked to paste it and often did not; the guard adds it when missing.
// Never from a failed or cut-off task, or one whose cited proof was missing. Added once per job and once per brief.
function withHandoffs(task, jobs, now = Date.now(), maxAgeMs = 48 * 3600000) {
  const t = String(task || "");
  if (t.includes(HANDOFF_HEAD)) return null;
  const ids = itemsFromBrief(t);
  if (!ids.length) return null;
  const usable = (j) => j && j.status !== "running" && j.resultText && !HANDOFF_SKIP_OUTCOMES.has(j.outcome) &&
    !(j.missingEvidence && j.missingEvidence.length) && !/^\s*[*_`>]*\s*RESULT\s*[:=-]\s*[*_`]*\s*fail/im.test(j.resultText) &&
    now - (j.endedAt || 0) < maxAgeMs;
  const ended = (jobs || []).filter(usable).sort((a, b) => (b.endedAt || 0) - (a.endedAt || 0));
  const byJob = new Map();
  for (const id of ids) {
    const j = ended.find((x) => (x.items || []).includes(id) && handoffOf(x.resultText));
    if (!j) continue;
    if (!byJob.has(j)) byJob.set(j, []);
    byJob.get(j).push(id);
  }
  const parts = [];
  for (const [j, jids] of byJob) {
    const h = handoffOf(j.resultText);
    if (t.includes(h)) continue;
    parts.push(`- ${jids.join(", ")}, from ${j.agentId || "a worker"}${j.short ? ` (job ${j.short})` : ""}:\n${h.split("\n").map((l) => `  ${l}`).join("\n")}`);
  }
  if (!parts.length) return null;
  return `${t}\n\n${HANDOFF_HEAD}\n${parts.join("\n")}`;
}

// ---- code maps (graphify) ----

// A query of the project's code map: the step that unlocks searching and reading code in a task.
const GRAPH_COMMAND = /(?:^|[\s;&|(/"'])graphify\s+(?:query|explain|path|affected)\b/;
const SEARCH_HEADS = new Set(["grep", "egrep", "fgrep", "rg", "ag", "ack", "find", "fd", "fdfind", "tree", "locate"]);
const READ_HEADS = new Set(["cat", "head", "tail", "less", "more", "bat", "batcat", "nl", "sed", "awk"]);
const PATTERN_FIRST = new Set(["grep", "egrep", "fgrep", "rg", "ag", "ack", "fd", "fdfind"]);
// Docs, data and images are not what the map replaces (the map holds code).
const NOT_CODE = /\.(?:png|jpe?g|gif|webp|avif|pdf|log|txt|out|csv|md|mdx|rst|adoc)$/i;
const graphSeen = new Map();

// The map of a project, if it has one and it is built (a missing map never blocks work).
// agentId: only an agent with a shell can run graphify; one without (growth, social, strategy) is never
// held to it (2026-11-08: growth was blocked from reading with no way to query the map).
function graphFor(policy, projectLine, agentId) {
  const g = policy.graphs || {};
  if (!g.enabled) return null;
  if (agentId && Array.isArray(g.agents) && g.agents.length && !g.agents.includes(agentId)) return null;
  const name = projectName(policy, projectLine || "");
  if (!name || !(g.projects || []).includes(name)) return null;
  const display = `${String(g.root || "~/graphs").replace(/\/+$/, "")}/${name}/graphify-out/graph.json`;
  const file = expandHome(display);
  const hit = graphSeen.get(file);
  const now = Date.now();
  let exists = hit && now - hit.at < 60000 ? hit.exists : null;
  if (exists === null) {
    try { exists = fs.statSync(file).isFile(); } catch { exists = false; }
    graphSeen.set(file, { exists, at: now });
  }
  return exists ? { name, display, bin: g.bin || "graphify", budget: Number(g.budget) || 1500 } : null;
}

function mapCommand(map) {
  return `${map.bin} query "<class, function or short question>" --graph ${map.display} --budget ${map.budget}`;
}

// Where a path points: inside the project (true), elsewhere (false), or relative to the task's folder (null).
function insideProject(token, root) {
  const t = String(token || "").replace(/^["']|["']$/g, "");
  if (!/^(?:\/|~|\$\{?HOME\}?)/.test(t)) return null;
  const abs = path.resolve(expandHome(t));
  return abs === root || abs.startsWith(root + "/");
}

// Searching or reading the project's code: what the map replaces.
function exploresCode(policy, tool, params, root, agentId) {
  if (tool === "Grep" || tool === "Glob" || tool === "grep" || tool === "glob") {
    const where = params.path || params.cwd || "";
    return !where || insideProject(where, root) !== false;
  }
  if (tool === "Read" || tool === "read" || tool === "read_file") {
    const p = String(params.file_path || params.path || "");
    if (!p || NOT_CODE.test(p) || /\/(?:proof|docs)\//.test(p)) return false;
    return insideProject(p, root) === true;
  }
  if (tool !== "exec") return false;
  const command = stripSecretInput(typeof params.command === "string" ? params.command : "");
  if (GRAPH_COMMAND.test(command)) return false;
  for (const cmd of command.split(/&&|\|\||[;\n]/)) {
    const stages = cmd.split("|");
    for (let i = 0; i < stages.length; i += 1) {
      const stage = stages[i].trim();
      const head = headWord(stage);
      const gitSearch = head === "git" && /\bgit\b(?:\s+-C\s+\S+)?\s+(?:grep|ls-files)\b/.test(stage);
      const lsTree = head === "ls" && /\s-[a-zA-Z]*R/.test(stage);
      const search = SEARCH_HEADS.has(head) || gitSearch || lsTree;
      const read = READ_HEADS.has(head) && i === 0 && (head !== "sed" || /\s-[a-zA-Z]*n/.test(stage));
      if (!search && !read) continue;
      const recursive = /\s-[a-zA-Z]*[rR]|\s--recursive\b/.test(stage);
      if (i > 0 && !recursive && PATTERN_FIRST.has(head)) continue; // filtering another command's output
      let words = stage.split(/\s+/).slice(1);
      if (head === "find") { // only the start folders, before the first expression
        const k = words.findIndex((w) => /^[-(!\\]/.test(w));
        if (k >= 0) words = words.slice(0, k);
      }
      words = words.filter((w) => w && !w.startsWith("-"));
      if (PATTERN_FIRST.has(head) && !gitSearch) words.shift();
      const paths = words.filter((w) => /[/.~]|^\$\{?HOME/.test(w) && !/^[<>]/.test(w));
      const places = paths.map((w) => insideProject(w, root));
      if (places.includes(true)) return true;
      // A relative path is the task's own checkout: any search there, or reading a source file.
      if (paths.some((w, k) => places[k] === null && (search || (!NOT_CODE.test(w) && /\.[A-Za-z0-9]+["']?$/.test(w))))) return true;
      // No path: rg, find, tree and git grep search the current folder; plain grep without -r reads its input.
      if (search && !paths.length && !(/grep$/.test(head) && !gitSearch && !recursive)) return true;
    }
  }
  return false;
}

// Commands that run a project's own pipeline steps locally (lint, typecheck, tests, security, build).
const CHECK_COMMAND = new RegExp([
  String.raw`\b(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?(?:test|lint|typecheck|type-check|check|build|ci(?::[\w-]+)?|audit|verify)\b`,
  String.raw`\bnpx\s+(?:eslint|tsc|vitest|jest|playwright|prettier\s+--check)\b`,
  String.raw`\b(?:tsc|eslint|vitest|jest|pytest|ruff|mypy|gitleaks|semgrep|trivy|bandit|shellcheck|yamllint|gitlab-ci-local)\b`,
  String.raw`\bgo\s+(?:test|vet|build)\b`, String.raw`\bcargo\s+(?:test|clippy|check|build)\b`,
  String.raw`\bmake\s+(?:test|check|lint|ci|build)\b`, String.raw`\bphp\s+artisan\s+test\b`,
  String.raw`vendor/bin/(?:phpunit|phpstan|pint|pest)\b`, String.raw`\bcomposer\s+(?:test|lint|analyse)\b`,
  String.raw`\bdocker\s+(?:compose\s+)?build\b`, String.raw`\bglab\s+ci\s+lint\b`, String.raw`\bnode\s+--test\b`,
  String.raw`\bpython3?\s+-m\s+(?:unittest|pytest)\b`, String.raw`\btests/run-all\.sh\b`,
].join("|"), "i");
const GIT_PUSH = /(?:^|[\s;&|(])git(?:\s+-C\s+\S+)*\s+push\b/;

function firstLine(text, field) {
  const re = new RegExp(`^[\\s>*#_\\-]*${field}\\s*:?\\s*(.+)$`, "im");
  const m = re.exec(String(text || ""));
  return m ? m[1].trim() : "";
}

// Board ids on the brief's Items: line(s); falls back to every id in the brief.
function itemsFromBrief(text) {
  const lines = String(text || "").split("\n");
  const start = lines.findIndex((l) => /^[\s>*#_-]*items\s*:/i.test(l));
  if (start < 0) return [...new Set(String(text || "").match(/\b[0-9a-f]{8}\b/g) || [])];
  const out = [];
  for (let i = start; i < lines.length; i++) {
    if (i > start && /^[\s>*#_-]*[A-Za-z][A-Za-z ]{1,20}:/.test(lines[i]) && !/\b[0-9a-f]{8}\b\s*:/.test(lines[i])) break;
    out.push(...(lines[i].match(/\b[0-9a-f]{8}\b/g) || []));
  }
  return [...new Set(out)];
}

// The project-name contract: a project is named only by its canonical name or one of its aliases
// (projects config, from projects.toml). Returns the canonical name, or "" for an unknown name.
// Matching is exact (case and a trailing "(path)" ignored), never a guess from free text.
function canonicalProject(policy, name) {
  const want = String(name || "").replace(/\(.*$/, "").trim().toLowerCase();
  if (!want) return "";
  for (const [canon, p] of Object.entries(policy.projects || {})) {
    if (canon.toLowerCase() === want) return canon;
    if (((p && p.aliases) || []).some((a) => String(a).toLowerCase() === want)) return canon;
  }
  return "";
}
// A merge of a merge request or pull request: CLI or the GitLab/GitHub merge API.
const MERGE_COMMAND = /\b(?:glab|gh)\b[^;&|\n]*?\b(?:mr|pr)\s+merge\b|\/merge_requests\/\d+\/merge\b|\/pulls\/\d+\/merge\b/;
// Dispatch refusals that come with the list of what can start now.
const DISPATCH_HINT_RULES = new Set(["boardBusy", "agentBusy", "queueBusy", "queueOrder", "loopBreak", "splitItem", "ownerBlocked", "boardItems"]);
const projectList = (policy) => Object.keys(policy.projects || {}).join(", ");

function projectName(policy, line) {
  const names = projectsMentioned(` project: ${line} `, policy.projects);
  return names[0] || "";
}

function spawnRewrite(params, policy, pstate, now) {
  const sp = policy.spawn;
  const next = Object.assign({}, params);
  const notes = [];
  if (sp.cleanup) next.cleanup = sp.cleanup;
  next.context = "isolated";
  if (next.mode && next.mode !== "run") next.mode = "run";
  if (next.thread) delete next.thread;
  const rt = Number(next.runTimeoutSeconds) || 0;
  if (rt < sp.minRunTimeoutSeconds) next.runTimeoutSeconds = Math.max(sp.defaultRunTimeoutSeconds, sp.minRunTimeoutSeconds);
  if (!next.label) {
    const project = firstLine(next.task, "Project").split(/[\s(]/)[0];
    const title = String(next.task || "").split("\n").map((l) => l.trim()).find((l) => l && !/^[A-Za-z ]+:/.test(l)) || "task";
    next.label = `${project || "task"}: ${title}`.slice(0, 80);
  }
  // Route around a subscription at its limit, never into it. (A Codex limit was once read as a
  // Claude limit, which sent every task to the exhausted Codex and failed them in seconds.)
  const claudeUntil = (pstate && pstate.claudeLimitedUntil) || 0;
  const codexUntil = (pstate && pstate.codexLimitedUntil) || 0;
  const claudeOff = claudeUntil > now;
  const codexOff = codexUntil > now;
  const wantsClaude = !next.model || isClaudeModel(next.model, policy);
  if (claudeOff && !codexOff && wantsClaude && sp.codexModel) {
    notes.push(`Claude is limited until ${new Date(claudeUntil).toISOString().slice(11, 16)} UTC: ${next.model || "default model"} -> ${sp.codexModel}`);
    next.model = sp.codexModel;
  } else if (codexOff && !claudeOff && !wantsClaude) {
    notes.push(`Codex is limited until ${new Date(codexUntil).toISOString().slice(11, 16)} UTC: ${next.model} -> ${sp.claudeFallbackModel}`);
    next.model = sp.claudeFallbackModel;
  }
  return { params: next, notes };
}


// A Blocked note must name a blocker the team cannot clear itself.
const OWNER_BLOCK = /\bowner(?:'s)?(?: own)? (?:money|accounts?|id|hold|sign-?in|laptop)\b|\bexternal wait\b/i;

// Titles of items that are really a step of another item.
const GATE_TITLE = /^\s*(retry|re-?try|resume|re-?dispatch|re-?review|qa gate|review gate|live proof|live qa|live frames|qa pr|qa:|review:|verify pr|merge pr)\b/i;

const STOP = new Set(["the", "a", "an", "and", "or", "of", "to", "in", "on", "for", "with", "fix", "add", "make", "is", "it", "not", "no", "from", "at", "by", "be"]);
function words(text) {
  return new Set(String(text || "").toLowerCase().replace(/[^a-z0-9#]+/g, " ").split(" ").filter((w) => w.length > 1 && !STOP.has(w)));
}

// An open item in the same project whose title says the same thing (most of the words shared).
function similarOpenItem(board, project, title, skip = null) {
  const a = words(title);
  if (a.size < 2) return null;
  const proj = String(project || "").toLowerCase();
  for (const it of board.values()) {
    if (!["backlog", "todo", "in_progress", "review", "qa", "blocked"].includes(String(it.status || "").toLowerCase().replace(/[\s-]+/g, "_"))) continue;
    if (skip && skip(it)) continue;
    if (proj && String(it.project || "").toLowerCase() !== proj) continue;
    const b = words(it.title);
    let shared = 0;
    for (const w of a) if (b.has(w)) shared += 1;
    if (Math.min(a.size, b.size) >= 3 && shared / Math.min(a.size, b.size) >= 0.75) return it;
  }
  return null;
}


// A brief that misses a required line gets it from its board items instead of a rejection (on
// 2026-11-05 the orchestrator lost 23 turns resending briefs for a missing Done when or Stop if).
// "Subagents: max 2, Model: anthropic/claude-sonnet-5-5, Effort: low" (or "Subagents: 0" / "none") -> {max, model, effort}.
function parseSubagents(brief) {
  const line = String(brief || "").split("\n").map((l) => l.replace(/^[\s>*#_-]+/, "")).find((l) => /^subagents\s*:/i.test(l));
  if (!line) return { max: 0, model: "", effort: "" };
  const rest = line.replace(/^subagents\s*:\s*/i, "");
  const n = /(?:max\s*)?(\d+)/i.exec(rest);
  const max = /^(none|no|off)\b/i.test(rest) ? 0 : Math.max(0, Math.min(5, n ? Number(n[1]) : 0));
  const m = /model\s*:\s*([\w./-]+)/i.exec(rest);
  const e = /effort\s*:\s*(\w+)/i.exec(rest);
  return { max, model: m ? modelAlias(m[1]) : "", effort: e ? e[1].toLowerCase() : "" };
}

// Claude Code's subagent tool takes "opus" | "sonnet" | "haiku".
function modelAlias(model) {
  const m = String(model || "").toLowerCase();
  return /opus/.test(m) ? "opus" : /haiku/.test(m) ? "haiku" : /sonnet/.test(m) ? "sonnet" : m;
}

function completeBrief(task, board) {
  const text = String(task || "");
  if (!board || typeof board.get !== "function") return text;
  const ids = itemsFromBrief(text).filter((id) => board.has(id));
  if (!ids.length) return text;
  const items = ids.map((id) => board.get(id));
  const has = (field) => text.split("\n").some((l) => l.replace(/^[\s>*#_\-]+/, "").toLowerCase().startsWith(`${field}:`));
  const add = [];
  const projects = [...new Set(items.map((it) => String(it.project || "").trim()).filter(Boolean))];
  if (!has("project") && projects.length === 1) add.push(`Project: ${projects[0]}`);
  if (!has("items")) add.push(`Items: ${ids.join(" ")}`);
  if (!has("scope")) add.push("Scope: in: exactly these items and the owner's words for them; out: anything else (put it under Next in your report)");
  const done = items.map((it) => String(it.done_when || "").trim()).filter(Boolean);
  if (!has("done when") && done.length) add.push(`Done when: ${done.join(" AND ")}`);
  if (!has("stop if")) add.push("Stop if: anything that needs the owner's OK (a production change, money, credentials, anything public, deleting data)");
  if (!has("subagents")) add.push("Subagents: max 0 (this task runs alone)");
  return add.length ? `${text.trimEnd()}\n${add.join("\n")}` : text;
}

// ---- decision ----

function policyDecide(event, ctx, pstate, rawConfig, log, now = Date.now()) {
  const policy = mergePolicy(rawConfig);
  if (!event) return undefined;
  const agentId = (ctx && ctx.agentId) || "";
  const sessionKey = (ctx && ctx.sessionKey) || "";
  const tool = bareTool(event.toolName);
  const params = event.params && typeof event.params === "object" ? event.params : {};
  const orchestrator = agentId === policy.orchestratorAgent;
  const subagent = sessionKey.includes(":subagent:");
  const mode = (rawConfig && rawConfig.mode) || "enforce";
  // Mode "safety" (safety.js): a rule that is off there never fires, so the checks after it still run.
  const on = (rule) => ruleOn(mode, rule);
  const block = (rule, reason) => {
    const enforce = enforces(mode, rule);
    if (typeof log === "function") log(enforce ? "warn" : "info", `token-guard ${enforce ? "blocked" : "would block"} ${tool} (${rule})`, { rule, agentId, sessionKey, toolName: tool });
    if (pstate && typeof pstate.onBlock === "function") pstate.onBlock(rule, { agentId, sessionKey, tool });
    // A refused dispatch says what can be dispatched instead, so the orchestrator does not spend another turn looking it
    // up or retrying the same refusal (2026-11-17: 126 refused dispatches in a day, up to 12 of one rule in a row).
    if (tool === "sessions_spawn" && orchestrator && DISPATCH_HINT_RULES.has(rule) && pstate && typeof pstate.startable === "function") {
      try { const hint = pstate.startable(); if (hint) reason = `${reason}\n${hint}`; } catch { /* a hint is optional */ }
    }
    return enforce ? { block: true, blockReason: reason, rule } : undefined;
  };

  // Per-task budget: a worker over budget may only finish with its final answer.
  const job = pstate && typeof pstate.jobFor === "function" ? pstate.jobFor(sessionKey) : null;
  // Near its time limit likewise: the runtime stops it there without a report.
  const overBudget = !!(job && job.overBudget && on("taskBudget"));
  if (job && (overBudget || job.timeUp)) {
    const used = job.toolCalls ? `${job.toolCalls} tool calls` : `${Math.round((job.usedTokens || 0) / 1e6)}M tokens`;
    const why = overBudget ? `used its budget (${used})` : "is a few minutes from its time limit, where it is stopped with no report";
    return block(overBudget ? "taskBudget" : "taskTime",
      `token-guard: this task ${why}. Stop now and write your final answer: ` +
      "RESULT (done / partly done / blocked), what is finished with evidence, what is left, and the exact next step.");
  }

  // One orchestrator run (a wake or an owner message) may make only so many tool calls: one woken run
  // once made 617 Opus calls in six hours, doing checks a worker should do. Telling the owner stays allowed.
  const maxRun = Number(policy.orchestratorMaxCallsPerRun) || 0;
  if (on("runBudget") && orchestrator && maxRun > 0 && pstate && typeof pstate.runCalls === "function" && tool !== "message") {
    const n = pstate.runCalls(ctx && ctx.runId);
    if (n > maxRun) {
      return block("runBudget",
        `token-guard: this run has made ${n - 1} tool calls, the limit for one orchestrator run. Stop now: tell the owner in one short ` +
        "message what you did and what is next. Checks and fixes belong in a worker's task; the next wake continues the rest.");
    }
  }

  // 1. Rules, guard and config are read-only for every agent.
  if (policy.protect.enabled) {
    if (WRITE_TOOLS.has(tool)) {
      for (const p of toolWritePaths(tool, params)) {
        if (isProtectedPath(policy, resolveToolPath(policy, agentId, p))) return block("protectedFile", `token-guard: ${p} is protected. ${RULES_MESSAGE}${secretHint(p)}`);
      }
    }
    if (tool === "exec") {
      const command = stripSecretInput(typeof params.command === "string" ? params.command : "");
      const git = gitViolation(command);
      // The owner's order: every pipeline step runs locally before any push (lint, typecheck, security, tests).
      if (on("pushWithoutChecks") && subagent && GIT_PUSH.test(command) && policy.requireChecksBeforePush !== false) {
        const task = pstate && typeof pstate.jobFor === "function" ? pstate.jobFor(sessionKey) : null;
        if (task && !(task.checksRun > 0)) {
          return block("pushWithoutChecks", "token-guard: run the project's pipeline steps locally before you push (lint, typecheck, tests, security scan, build: the same commands as its CI), and quote each result under \"Local checks\" in your report. Then push.");
        }
      }
      if (git) return block("gitSafety", `token-guard: blocked: ${git}. Merges to main happen only through a reviewed merge request (the Team Lead merges when the pipeline is green).`);
      // One merge at a time per project: a merge while main's pipeline from the last merge still runs cancels that pipeline
      // on the single runner, so parallel MRs kept restarting the deploy (2026-11-17).
      if (on("mergeQueue") && subagent && MERGE_COMMAND.test(command) && pstate && typeof pstate.mergesInFlight === "function") {
        const task = typeof pstate.jobFor === "function" ? pstate.jobFor(sessionKey) : null;
        const key = (name) => canonicalProject(policy, name) || String(name || "").replace(/\(.*$/, "").trim().toLowerCase();
        const mine = key(task && task.project);
        const busy = mine ? pstate.mergesInFlight().filter((m) => m.sessionKey !== sessionKey && key(m.project) === mine) : [];
        if (busy.length) {
          return block("mergeQueue", `token-guard: one merge at a time: main's pipeline from the last merge in this project is still running (${busy[0].url}). ` +
            `Merging now cancels it. Do not merge. End with RESULT: waiting and that pipeline link (${busy[0].url}): the guard follows it, and this merge goes next once main is green.`);
        }
      }
      if (MUTATING_OPENCLAW.test(command)) return block("protectedConfig", `token-guard: changing OpenClaw config, plugins, crons, secrets, agents or models is not allowed for agents. ${RULES_MESSAGE}`);
      // The team tool is the owner's: an agent must not apply config, lift the daily budget stop or deploy (owner 2026-11-28:
      // over 14% of the weekly limit in a day only with his permission).
      if (TEAM_TOOL.test(command)) return block("protectedConfig", `token-guard: the team tool (openclaw-team bin/team, bin/deploy, bin/push) and the daily budget stop are the owner's. ${RULES_MESSAGE}`);
      if (GUARD_STATE.test(command) && !readOnlyCommand(command)) return block("protectedFile", `token-guard: the guard's state and the daily budget guard are the owner's: read them, never change, delete or run them. ${RULES_MESSAGE}`);
      if (UNIT_CONTROL.test(command)) return block("protectedConfig", `token-guard: starting, stopping or disabling the team's own services (the gateway, the budget guard, the team's timers) is the owner's. For a gateway restart use ~/.openclaw/bin/oc-gateway-restart. ${RULES_MESSAGE}`);
      if (/(?:^|[\s;&|])chattr\s/.test(command)) return block("protectedFile", `token-guard: chattr is not allowed. ${RULES_MESSAGE}`);
      if (writesProtected(policy, command, agentId, params.workdir || params.cwd)) return block("protectedFile", `token-guard: this command would change a protected file. ${RULES_MESSAGE}${secretHint(command)}`);
    }
  }

  // 1c. Claude Code subagents inside a worker's own task (owner 2026-11-21: "subagents on, the orchestrator decides,
  // the guard enforces"). Only as many as the brief's "Subagents: max N" line allows, on the brief's model; never for
  // the orchestrator (it dispatches tasks) and never outside a task.
  if (tool === "Agent" || tool === "Task") {
    if (!subagent || !job) return block("subagentsOff", "token-guard: Claude Code subagents run only inside a dispatched task, within its brief's Subagents line.");
    if (!on("subagentLimit")) return undefined; // safety mode: inside its task, the agent decides how many subagents it needs
    const lim = parseSubagents(job.brief);
    if (!lim.max) return block("subagentsOff", "token-guard: this brief allows no subagents (Subagents: max 0). Do the work in this session, or ask the orchestrator in your report for a brief that allows them.");
    if ((job.subagentCalls || 0) >= lim.max) {
      return block("subagentLimit", `token-guard: this task's brief allows ${lim.max} subagent(s) and they are used. Finish the rest in this session.`);
    }
    if (lim.model && params.model && modelAlias(params.model) !== lim.model) {
      return block("subagentModel", `token-guard: this brief's subagents run on ${lim.model}; set model "${lim.model}".`);
    }
    if (lim.model && !params.model) return { params: Object.assign({}, params, { model: lim.model }) };
    return undefined;
  }

  // 2. No back channels: work and results flow only through the orchestrator's spawns, where they are mirrored to the group.
  if (policy.backChannels.enabled) {
    if ((policy.backChannels.blockedTools || []).includes(tool)) {
      const read = (tool === "cron" || tool === "gateway") && /^(list|status|get|show|runs)$/.test(String(params.action || ""));
      if (!read) {
        return block("backChannel",
          tool === "cron" ? "token-guard: agents cannot create or change automations (no watchdogs). The job tracker follows up on work automatically."
            : tool === "gateway" ? `token-guard: the gateway tool is not available to agents. ${RULES_MESSAGE}`
              : `token-guard: ${tool} is a hidden side channel. All team work goes through the orchestrator's dispatches, which are posted in the group automatically.`);
      }
    }
    if (tool === "sessions_spawn" && !orchestrator) {
      return block("spawnByWorker", "token-guard: only the orchestrator starts tasks. Put what you need from another role in your final answer; the orchestrator dispatches it.");
    }
    if (tool === "sessions_send") {
      const target = String(params.sessionKey || "");
      if (!orchestrator) {
        return block("sendByWorker", "token-guard: agents do not message each other directly. Put the information in your final answer; it reaches the orchestrator and is posted in the group.");
      }
      if (!target.includes(":subagent:")) {
        return block("sendToStandingChat",
          "token-guard: work goes to a fresh task session with sessions_spawn, never into an agent's standing chat. " +
          "sessions_send is only for a short follow-up to one of your running tasks (its childSessionKey).");
      }
      // A session whose run ended or whose budget or time is spent cannot run anything more: a follow-up
      // there is lost (2026-11-13: a reviewer's spent session got follow-ups and the item deadlocked).
      const child = pstate && typeof pstate.jobOf === "function" ? pstate.jobOf(target) : null;
      if (child && (child.status !== "running" || child.overBudget || child.timeUp)) {
        return block("sendToSpent",
          "token-guard: that task's session is spent (its run ended, or it used its budget or time) and cannot run anything more. " +
          "Send the follow-up as a fresh task with sessions_spawn (same item, the follow-up in the brief).");
      }
    }
  }

  // 3. Model pins on standing sessions disable fallback, so they are refused. Thinking may change.
  if (policy.pins.enabled) {
    if ((tool === "sessions" && String(params.action || "") === "patch") || tool === "session_status") {
      if (params.model || params.modelOverride || params.provider || params.providerOverride) {
        return block("modelPin",
          "token-guard: pinning a session's model switches off its fallback, so a Claude limit then stops the work. " +
          "Change only thinking here; choose a task's model with sessions_spawn model.");
      }
    }
  }

  // 4. The orchestrator orchestrates: no file edits outside its own workspace, no commits, deploys or server changes.
  if (policy.orchestratorOnly.enabled && orchestrator) {
    if (WRITE_TOOLS.has(tool)) {
      const ws = agentWorkspace(policy, agentId);
      for (const p of toolWritePaths(tool, params)) {
        const abs = resolveToolPath(policy, agentId, p);
        if (!(abs.startsWith(ws + "/") || abs.startsWith("/tmp/"))) {
          return block("orchestratorOnly", `token-guard: you are the orchestrator; you do not edit ${p}. Dispatch it to the owning specialist with sessions_spawn.${secretHint(p)}`);
        }
      }
    }
    if (tool === "exec") {
      const command = typeof params.command === "string" ? params.command : "";
      const what = orchestratorMutation(policy, command, agentId);
      if (what) {
        return block("orchestratorOnly",
          `token-guard: you are the orchestrator; you do not run "${what}" yourself. Read-only checks are fine. ` +
          "Dispatch the change to its owner with sessions_spawn (devops: servers, CI, DNS, deploys; writer: code; reviewer: merges)." + secretHint(command));
      }
    }
  }

  // 5. The board: everyone reads it; only the orchestrator and the PM change it; only the orchestrator approves.
  let boardProject = "";
  if (policy.board.enabled && tool === "task_inbox") {
    const action = String(params.action || "");
    if (!["list", "show", "board", "plan"].includes(action)) {
      if (action === "approve" && !orchestrator) {
        return block("boardApproval", "token-guard: only the orchestrator approves finished work (the owner approves in Telegram).");
      }
      // Done means a real user action worked: a bot, payment, checkout or site item needs a "User path:" proof
      // (2026-11-09: a bot was approved on "webhook has no errors" while every tool failed and 0 jobs had run).
      const doneMove = action === "approve" || (action === "set" && normStatus(String(params.status || "")) === "done");
      if (doneMove && pstate && typeof pstate.boardItems === "function") {
        const board = pstate.boardItems();
        const ids = String(params.id || params.ids || "").match(/\b[0-9a-f]{8}\b/g) || [];
        const missing = ids.map((id) => board.get(id)).filter((it) => it && needsUserPath(it) && !hasUserPath(it, params.note));
        if (missing.length) {
          return block("userPathProof",
            `token-guard: ${missing.map((it) => it.id).join(", ")} is a bot, payment, checkout or site item: it is done only when a real user action ` +
            "worked on production. Record it first with task_inbox set and a note \"User path: <what was done as a user> → <the result, with its job, " +
            "payment or message id>\". A webhook without errors, pages answering 200 or tools listed are not proof.");
        }
      }
      // Blocked is only for what the team cannot do itself: the owner's money, accounts, ID, an owner hold, or a wait on an
      // outside party. Everything else the team unblocks (owner 2026-11-14: "20 blocked items done a day").
      if (on("blockedReason") && action === "set" && normStatus(String(params.status || "")) === "blocked" && !OWNER_BLOCK.test(String(params.note || ""))) {
        return block("blockedReason",
          "token-guard: Blocked is only for what the team cannot do itself. Say which one in the note: \"owner money: ...\", \"owner account: ...\", " +
          "\"owner ID: ...\", \"owner hold: ...\" (an owner order), \"owner's laptop: ...\" or \"external wait: ...\" (an outside party, with its ticket or date). " +
          "Anything else is the team's to unblock: dispatch the fix now, or split the item.");
      }
      if (on("boardWrite") && !orchestrator && agentId !== policy.board.agent) {
        return block("boardWrite", "token-guard: only the orchestrator and the PM change the board. Put your status in your final answer: the board moves automatically when your task ends.");
      }
      // One request = one item for its whole life: retries and gates move the same item.
      if ((action === "add" || (action === "set" && params.project)) && Object.keys(policy.projects || {}).length) {
        const canon = canonicalProject(policy, params.project);
        if (!canon) {
          return block("unknownProject", `token-guard: "${params.project || ""}" is not a project name. Use exactly one of: ${projectList(policy)}.`);
        }
        if (canon !== params.project) boardProject = canon;
      }
      if (action === "add") {
        const title = String(params.title || "");
        // Finish before adding: the PM may not grow a board that already holds more open work than it can do.
        // (237 items in and 90 done, 2026-11-04..09.) Owner requests, recorded by the orchestrator, always go on.
        const cap = Number(policy.board.maxOpen) || 0;
        if (on("finishFirst") && cap > 0 && agentId === policy.board.agent && pstate && typeof pstate.boardItems === "function") {
          const open = [...pstate.boardItems().values()].filter((it) => OPEN_WORK.has(normStatus(it.status))).length;
          if (open >= cap) {
            return block("finishFirst",
              `token-guard: the board already has ${open} open items (limit ${cap}). Finish before adding: put this into the existing item ` +
              "it belongs to (task_inbox set, with a note), or leave it out.");
          }
        }
        if (on("itemPerStep") && GATE_TITLE.test(title)) {
          return block("itemPerStep", "token-guard: do not add an item for a retry, a gate or a proof step. Keep the owner's original item and move it (task_inbox set: in_progress, review, qa) and dispatch the next agent on that same item id.");
        }
        const board = pstate && typeof pstate.boardItems === "function" ? pstate.boardItems() : null;
        // An item past its task cap is being split: its pieces share its words and are not duplicates of it.
        const capN = Number(policy.board.maxTasksPerItem) || 0;
        const beingSplit = capN > 0 && typeof pstate.itemTasks === "function" ? (it) => pstate.itemTasks(it.id) >= capN : null;
        const twin = board ? similarOpenItem(board, String(params.project || ""), title, beingSplit) : null;
        if (twin && on("duplicateItem")) {
          return block("duplicateItem", `token-guard: this is the same request as open item ${twin.id} ("${String(twin.title).slice(0, 80)}"). Keep one item per request: update ${twin.id} (task_inbox set, with a note) instead of adding a new one.`);
        }
      }
    }
  }

  if (boardProject) return { params: Object.assign({}, params, { project: boardProject }) }; // stored by its canonical name

  // 5c. The orchestrator's own posts (owner 2026-11-28: "too many spam messages in the team topic"; 160 posts in
  // 12 h, most of them "thanks, accepted" to a worker's bot). Enforced in every mode. A post to the owner's private
  // chat is never refused; answers to the owner's own messages are turn replies, not this tool.
  if (orchestrator && !subagent && tool === "message" && String(params.action || "send").toLowerCase() === "send") {
    const pc = mergePostsConfig(policy.posts);
    const where = postTarget({ target: params.target || params.to || params.chatId, sessionKey, ownerId: rawConfig && rawConfig.ownerId, teamChat: policy.topics.chatId });
    if (where === "team") {
      const text = String(params.message || params.content || params.text || "");
      if (pc.noAcks && isAckPost(text)) {
        return block("ackPost", "token-guard: no acknowledgement or thank-you posts (owner: no spam in the team topics). The board update is the record and the worker's bot does not read it. " +
          "Post only a result the owner needs (an item Done with its link), a blocker that needs the owner, or an answer he asked for.");
      }
      const window = pstate && typeof pstate.recentPosts === "function" ? pstate.recentPosts(now) : null;
      if (window && pc.perHour > 0 && window.count >= pc.perHour) {
        const free = new Date(window.nextFreeAt || now).toISOString().slice(11, 16);
        return block("postLimit", `token-guard: ${window.count} posts in the last hour, the limit is ${pc.perHour} (owner: no spam in the team topics). ` +
          `Do not post now: put what matters into one post after ${free} UTC, or leave it on the board. The owner's own questions are answered as turn replies, which are not limited.`);
      }
    }
  }

  // 6. Topics: a group post goes to the topic of the project it is about (or the team topic), never General.
  if (on("topicMove") && policy.topics.enabled && tool === "message" && policy.topics.chatId) {
    const chat = String(params.target || params.to || params.chatId || "");
    if (chat.includes(String(policy.topics.chatId))) {
      const thread = params.threadId !== undefined ? params.threadId : params.messageThreadId;
      const text = String(params.message || params.content || params.text || "");
      const right = correctTopic({ threadId: thread, text, projects: policy.projects, teamTopic: policy.topics.teamTopic, keep: policy.topics.keepTopics });
      if (right.topic && String(right.topic) !== String(thread === undefined || thread === null ? "" : thread)) {
        const next = Object.assign({}, params, { threadId: String(right.topic) });
        delete next.messageThreadId;
        delete next.replyTo; // a reply cannot cross topics
        if (typeof log === "function") log("info", "token-guard moved a post to its project topic", { agentId, from: thread, to: right.topic });
        if (pstate && typeof pstate.onNote === "function") pstate.onNote(`${agentId}'s post moved from topic ${thread || "General"} to ${right.project || "team"} (${right.topic})`);
        return { params: next };
      }
    }
  }

  // 7. A task stays on its task: code roles write only inside their task's project.
  if (on("outOfTask") && policy.taskPaths.enabled && subagent && job && WRITE_TOOLS.has(tool) && (policy.taskPaths.roles || []).includes(agentId)) {
    const name = projectName(policy, job.project || "");
    const root = name && policy.projects[name] && policy.projects[name].path ? expandHome(policy.projects[name].path) : "";
    if (root && !root.includes("<")) {
      const ws = agentWorkspace(policy, agentId);
      for (const p of toolWritePaths(tool, params)) {
        const abs = resolveToolPath(policy, agentId, p);
        if (!(abs === root || abs.startsWith(root + "/") || abs.startsWith("/tmp/") || abs.startsWith(ws + "/"))) {
          return block("outOfTask", `token-guard: ${p} is outside this task's project (${name}: ${root}). Stay on your task; anything else goes under "Next" in your report.`);
        }
      }
    }
  }

  // 7b. Code map first: a task in a project with a map queries it before it searches or reads code.
  // (Owner's order 2026-11-08: graphify is enforced. Reading and searching code is a third or more of what
  // workers' tools return, and it stays in the session, re-read on every later call.)
  if (on("graphFirst") && subagent && job && !(job.graphQueries > 0) && policy.graphs && policy.graphs.enabled) {
    const map = graphFor(policy, job.project || "", agentId);
    const name = map && map.name;
    const root = name && policy.projects[name] && policy.projects[name].path ? path.resolve(expandHome(policy.projects[name].path)) : "";
    if (map && root && !root.includes("<") && exploresCode(policy, tool, params, root, agentId)) {
      return block("graphFirst",
        `token-guard: query the code map first: ${mapCommand(map)}. It returns the classes, functions, files and lines that matter ` +
        "for a fraction of the tokens a search or file read costs. Then open only the files it names, and query again with other names instead of searching the repo.");
    }
  }

  // 8. Spawn policy: fresh isolated task sessions that are deleted when done, enough time to finish, allowed models only.
  if (policy.spawn.enabled && tool === "sessions_spawn" && orchestrator && !subagent) {
    const allowed = policy.spawn.allowedModels || [];
    // External harnesses (ACP: Codex CLI, Claude Code, ...) run outside the team's roles, models, board
    // and budgets, and "codex" there would bypass a Codex-off decision. Team tasks are sub-agents only.
    const runtime = String(params.runtime || "subagent").toLowerCase();
    if (runtime !== "subagent" && !(runtime === "acp" && policy.spawn.allowAcp)) {
      return block("spawnRuntime", `token-guard: runtime "${params.runtime}" is not allowed. Dispatch a team agent (agentId = the role) without runtime.`);
    }
    // The brief's "Model:" and "Effort:" lines decide the task's model and thinking (they win over the
    // parameters, so what the brief says is what runs).
    const lineModel = briefSetting(params.task, "Model");
    const lineEffort = briefSetting(params.task, "Effort").toLowerCase();
    let wantModel = lineModel || params.model;
    let wantThinking = lineEffort || params.thinking;
    // Safety mode: a model or effort outside the list is not refused; the task runs on the agent's own setting.
    let dropModel = false;
    let dropThinking = false;
    if (wantModel) {
      const m = normaliseModel(wantModel, allowed);
      if (m === null && !on("spawnModel")) { wantModel = ""; dropModel = true; }
      else if (m === null) return block("spawnModel", `token-guard: model "${wantModel}" is not allowed. Use one of: ${allowed.join(", ")}.`);
    }
    if (wantThinking && !on("spawnThinking") && !(policy.spawn.allowedThinking || []).includes(String(wantThinking).toLowerCase())) { wantThinking = ""; dropThinking = true; }
    if (wantThinking && !(policy.spawn.allowedThinking || []).includes(String(wantThinking).toLowerCase())) {
      return block("spawnThinking", `token-guard: thinking "${wantThinking}" is not allowed. Use one of: ${(policy.spawn.allowedThinking || []).join(", ")}.`);
    }
    // The project-name contract: the brief's Project line names a known project (an alias becomes its name).
    let task = params.task;
    if (Object.keys(policy.projects || {}).length) {
      const line = firstLine(params.task, "Project");
      const canon = canonicalProject(policy, line);
      if (!canon) {
        return block("unknownProject", `token-guard: the brief's Project line ("${line}") is not a project name. Use exactly one of: ${projectList(policy)}.`);
      }
      if (canon !== line.replace(/\(.*$/, "").trim()) task = String(params.task).replace(/^([\s>*#_\-]*Project\s*:?[ \t]*)[^(\n]*/im, `$1${canon} `);
    }
    // Every task in a project with a code map is told how to query it (the guard requires it first). The
    // guard writes that line itself: a map line in the brief is dropped (2026-11-08: a hub project's brief
    // carried another project's map, so the reviewer queried the wrong project and read the repo instead).
    const map = graphFor(policy, firstLine(task, "Project"), String(params.agentId || ""));
    if (policy.graphs && policy.graphs.enabled) {
      const kept = String(task).split("\n").filter((l) => !/^[\s>*_-]*Code map\b/i.test(l) && !/graphify\s+\w+[^\n]*--graph\s/.test(l));
      task = kept.join("\n");
      if (map && on("graphFirst")) task = `${task.trimEnd()}\nCode map (required before you search or read code): ${mapCommand(map)}, then open only the files it names.`;
      else if (map) task = `${task.trimEnd()}\nCode map (query it before you search or read code): ${mapCommand(map)}, then open only the files it names.`;
    }
    if (policy.board.enabled && policy.board.requireItems && pstate && typeof pstate.boardItems === "function") {
      const board = pstate.boardItems();
      const ids = itemsFromBrief(params.task).filter((id) => board.has(id));
      if (ids.length === 0) {
        return block("boardItems", "token-guard: every task starts from the board. Record it with task_inbox add (or find its id with task_inbox list) and put its id on the brief's Items: line.");
      }
      const running = typeof pstate.runningItemIds === "function" ? pstate.runningItemIds() : new Set();
      for (const id of ids) {
        const st = normStatus(board.get(id).status);
        if (!DISPATCHABLE.has(st)) return block("boardItems", `token-guard: ${id} is ${st} on the board. Reopen it with task_inbox set before dispatching.`);
        // Parked on the owner: a new task hits the same wall. It is dispatched again only after someone moves it out
        // of Blocked with a note on what changed (the owner signed in, paid, answered).
        if (on("ownerBlocked") && st === "blocked" && OWNER_BLOCK.test(String(board.get(id).note || ""))) {
          return block("ownerBlocked", `token-guard: ${id} waits on the owner or an outside party (${String(board.get(id).note).slice(0, 160)}). ` +
            "Another task hits the same wall. When that is done, move the item to To do with task_inbox set and a note starting \"Operator:\" that says what changed, then dispatch.");
        }
        // A task with no checkable finish line burns tokens and ends "partly done" (owner 2026-11-21: "actually done").
        if (on("doneWhenRequired") && policy.board.requireDoneWhen && !String(board.get(id).done_when || "").trim() &&
            !String(params.task).split("\n").some((l) => /^[\s>*#_-]*done when\s*:\s*\S/i.test(l))) {
          return block("doneWhenRequired", `token-guard: ${id} has no Done when. Write the exact live check that proves it is done ` +
            "(a URL that answers, a job or order id, a store panel's status text, a screenshot) with task_inbox set, or put a `Done when:` line in the brief, then dispatch.");
        }
        if (on("boardBusy") && running.has(id)) return block("boardBusy", `token-guard: ${id} is already being worked on in another task. Wait for that result; one task at a time per item.`);
        // The same stuck item again and again burns the owner's tokens and starves the rest of the board.
        const maxNoProgress = policy.board.maxNoProgress === undefined ? 3 : Number(policy.board.maxNoProgress) || 0;
        const streak = maxNoProgress > 0 && typeof pstate.noProgressStreak === "function" ? pstate.noProgressStreak(id, board.get(id)) : 0;
        if (on("loopBreak") && maxNoProgress > 0 && streak >= maxNoProgress) {
          return block("loopBreak", `token-guard: ${id} has had ${streak} tasks in a row that moved nothing (blocked, partly, failed). Another try burns tokens the same way. ` +
            "Dispatch another item now (task_inbox queue). For this one: remove what blocks it, or split it into small items that one task can finish (task_inbox add), " +
            "or, if only the owner can clear it, move it to Blocked with an owner reason (owner money/account/ID/hold, external wait). After splitting or removing the blocker, move it with a note starting \"Rescoped:\" to try again.");
        }
        // A whole feature on one item: it takes half the team's tasks and rarely reaches Done. No note lifts this one.
        const maxTasksPerItem = Number(policy.board.maxTasksPerItem) || 0;
        const had = maxTasksPerItem > 0 && typeof pstate.itemTasks === "function" ? pstate.itemTasks(id) : 0;
        if (on("splitItem") && maxTasksPerItem > 0 && had >= maxTasksPerItem) {
          return block("splitItem", `token-guard: ${id} has had ${had} tasks without reaching Done: it is a feature, not one item. It gets no more tasks. ` +
            "Split what is left into small items that one task can finish (one MR, one fix, one check each; task_inbox add, same project, rank them) and dispatch those. " +
            `Then close ${id}: Done if what it delivered stands on its own (say what, in the note), otherwise Dropped with "split into <ids>".`);
        }
      }
      const projects = new Set(ids.map((id) => String(board.get(id).project || "").toLowerCase()));
      if (on("mixedProjects") && projects.size > 1) return block("mixedProjects", `token-guard: these items belong to different projects (${[...projects].join(", ")}). One task, one project: dispatch them separately.`);
      const briefProject = projectName(policy, firstLine(params.task, "Project")) || String(firstLine(params.task, "Project")).toLowerCase().split(/[\s(]/)[0];
      const itemProject = [...projects][0];
      if (on("projectMismatch") && briefProject && itemProject && !itemProject.includes(briefProject) && !briefProject.includes(itemProject) && projectName(policy, itemProject) !== briefProject) {
        return block("projectMismatch", `token-guard: the brief says Project ${briefProject} but its items are ${itemProject}. Fix the brief or the items.`);
      }
      // Tasks one agent may run at once (board.maxTasksByAgent): one more would wait on the same agent.
      const target = String(params.agentId || "");
      const cap = Number((policy.board.maxTasksByAgent || {})[target]) || 0;
      if (on("agentBusy") && cap > 0 && typeof pstate.runningTasks === "function") {
        const n = pstate.runningTasks(target);
        if (n >= cap) {
          return block("agentBusy", `token-guard: ${target} already runs ${n} task${n === 1 ? "" : "s"}, its limit at once. Dispatch another agent's item now (task_inbox queue shows what can start); this one can start when one of ${target}'s tasks ends.`);
        }
      }
      // The queue: one item at a time, in the PM's order. The item in hand gets its next gate; a new
      // item starts only when nothing is in hand, and only the one at the head of the queue.
      if (on("queueOrder") && typeof pstate.queue === "function" && Number(policy.board.wip) > 0) {
        const q = pstate.queue();
        const inHand = new Set(q.active.map((it) => it.id));
        const fresh = ids.filter((id) => !inHand.has(id));
        const name = (it) => `${it.id} "${String(it.title || "").slice(0, 60)}" (${normStatus(it.status)})`;
        if (fresh.length && q.active.length >= q.wip) {
          if (q.wip === 1) return block("queueBusy", `token-guard: one item at a time. ${q.active.map(name).join(", ")} is in hand: take it to Done (dispatch its next gate) or Blocked (with an owner reason) before anything new starts.`);
          return block("queueBusy", `token-guard: the team has ${q.active.length} items in hand, its limit of ${q.wip}. Take one to Done (dispatch its next gate) or Blocked (with an owner reason) before anything new starts.`);
        }
        const allowed = new Set(q.next.map((it) => it.id));
        const early = fresh.filter((id) => !allowed.has(id));
        if (early.length) {
          const head = q.next.length ? q.next.map(name).join(", ") : "nothing (To do is empty: the PM moves the next item from Backlog to To do)";
          return block("queueOrder", `token-guard: ${early.join(", ")} is not next in the queue. Next: ${head}. The PM keeps the order (task_inbox set: rank, priority).`);
        }
      }
    }
    // A deploy is restarting the gateway: a task started now would be cut off by the restart.
    if (pstate && typeof pstate.maintenanceSince === "function") {
      const since = pstate.maintenanceSince();
      if (since && now - since < 30 * 60000) {
        return block("maintenance", "token-guard: the gateway is being restarted for maintenance, so a task started now would be cut off. Do not dispatch now and leave the items as they are: the job tracker wakes you again once the gateway is back.");
      }
    }
    // The owner's limit on tasks at once for the whole team (2026-11-28: 3). OpenClaw's own maxConcurrent counts per
    // spawning session ("independent sessions have independent budgets"), so tasks started from topics add up.
    const maxRunning = Number(policy.spawn.maxRunning) || 0;
    if (maxRunning > 0 && pstate && typeof pstate.runningTotal === "function") {
      const n = pstate.runningTotal();
      if (n >= maxRunning) {
        return block("maxRunning", `token-guard: ${n} tasks are running, the owner's limit is ${maxRunning} at once. Do not dispatch now and leave the items in To do: ` +
          "the next one can start when a task ends (its result wakes you). Do not post about it.");
      }
    }
    // The gateway's event loop was blocked a moment ago: a task started now gets no exec (MCP CONNECT_TIMEOUT).
    if (on("gatewayBusy") && tool === "sessions_spawn" && pstate && typeof pstate.loopHold === "function") {
      let busy = null;
      try { busy = pstate.loopHold(); } catch { busy = null; }
      if (busy && busy.until > now) return block("gatewayBusy", busy.text);
    }
    // Ahead of the weekly pace: the week's allowance would run out days before the reset.
    const pace = pstate && pstate.paceHold;
    if (pace && pace.until > now) {
      // The day budget hold lets two kinds of task through (owner 2026-12-01): one the owner asked for minutes ago, an emergency.
      let hp = { pass: null };
      if (pace.reason === "dayBudget" && tool === "sessions_spawn") {
        const ownerAt = typeof pstate.ownerWroteAt === "function" ? pstate.ownerWroteAt() : 0;
        const urgent = typeof pstate.urgentTasks === "function" ? pstate.urgentTasks(now - 24 * 3600000) : null;
        hp = holdPass(params.task, now, ownerAt, urgent);
      }
      if (!hp.pass) return block("weeklyPace", paceText(pace, now) + (hp.why ? ` Not this one: ${hp.why}.` : ""));
      if (typeof pstate.noteHoldPass === "function") pstate.noteHoldPass(hp, String(params.label || params.agentId || ""));
    }
    const claudeUntil = (pstate && pstate.claudeLimitedUntil) || 0;
    const codexUntil = (pstate && pstate.codexLimitedUntil) || 0;
    // The date too when it is not today: "until 02:00 UTC" read as already past when the limit ran two days.
    const at = (ms) => {
      const iso = new Date(ms).toISOString();
      return iso.slice(0, 10) === new Date(now).toISOString().slice(0, 10) ? iso.slice(11, 16) : `${new Date(ms).toUTCString().slice(0, 11)} ${iso.slice(11, 16)}`;
    };
    if (claudeUntil > now && !policy.spawn.codexModel) {
      return block("claudeLimited", `token-guard: Claude is at its usage limit until ${at(claudeUntil)} UTC and there is no fallback (Codex is off), so this task would fail at once. Do not dispatch now and leave its items in To do: the job tracker wakes you again once the limit has reset.`);
    }
    if (claudeUntil > now && codexUntil > now) {
      return block("bothLimited", `token-guard: Claude (until ${at(claudeUntil)} UTC) and Codex (until ${at(codexUntil)} UTC) are both at their usage limits, so this task would fail at once. Do not dispatch now and leave its items in To do: the job tracker wakes you again once a limit has reset.`);
    }
    const input = Object.assign({}, params, { task });
    if (dropModel) delete input.model;
    if (dropThinking) delete input.thinking;
    if (wantModel) input.model = wantModel;
    if (wantThinking) input.thinking = wantThinking;
    if (input.model) input.model = normaliseModel(input.model, allowed);
    if (input.thinking) input.thinking = String(input.thinking).toLowerCase();
    const { params: next, notes } = spawnRewrite(input, policy, pstate, now);
    if (notes.length && typeof log === "function") log("info", "token-guard spawn rewrite", { notes });
    if (notes.length && pstate && typeof pstate.onNote === "function") pstate.onNote(notes.join("; "));
    return { params: next };
  }

  return undefined;
}

export {
  parseSubagents,
  modelAlias,
  canonicalProject,
  briefSetting,
  CHECK_COMMAND,
  GRAPH_COMMAND,
  graphFor,
  exploresCode,
  GIT_PUSH,
  completeBrief,
  similarOpenItem,
  DEFAULT_POLICY,
  mergePolicy,
  codexEnabled,
  expandHome,
  isProtectedPath,
  mentionsProtected,
  writesProtected,
  stripSecretInput,
  expandPathVars,
  orchestratorMutation,
  gitViolation,
  toolWritePaths,
  spawnRewrite,
  firstLine,
  itemsFromBrief,
  policyDecide,
  hasUserPath,
  isUserPathProof,
  MERGE_COMMAND,
  ownerActionExit,
  handoffOf,
  withHandoffs,
};
