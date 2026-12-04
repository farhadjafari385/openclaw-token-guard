// Not a test file: loads the real plugin entry (index.js) the way OpenClaw does, with a stub SDK and a fake api, for
// the tests that need the whole plugin (helper placement on load, the automatic mode).
//
// It sets HOME to a new temporary folder before the plugin is imported, so nothing a test does can reach the real
// OpenClaw home of the person running it.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const PLUGIN = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");

// A copy of the package in a temporary folder: the modules, the manifest, the bundled helpers (unless withBin is
// false), a stub OpenClaw SDK and a stub TypeBox. Returns { root, home, dir }.
function packageCopy({ withBin = true } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "tg-load-"));
  const dir = path.join(root, "plugin");
  fs.mkdirSync(dir);
  for (const f of fs.readdirSync(PLUGIN)) if (f.endsWith(".js") || f.endsWith(".json")) fs.copyFileSync(path.join(PLUGIN, f), path.join(dir, f));
  if (withBin) fs.cpSync(path.join(PLUGIN, "bin"), path.join(dir, "bin"), { recursive: true });
  const sdk = path.join(root, "node_modules", "openclaw");
  fs.mkdirSync(sdk, { recursive: true });
  fs.writeFileSync(path.join(sdk, "package.json"), JSON.stringify({ name: "openclaw", type: "module", exports: { "./plugin-sdk/plugin-entry": "./entry.js" } }));
  fs.writeFileSync(path.join(sdk, "entry.js"), "export const definePluginEntry = (entry) => entry;\n");
  const tb = path.join(root, "node_modules", "typebox");
  fs.mkdirSync(tb, { recursive: true });
  fs.writeFileSync(path.join(tb, "package.json"), JSON.stringify({ name: "typebox", type: "module", main: "index.js" }));
  fs.writeFileSync(path.join(tb, "index.js"), "const t = (type) => (o) => ({ type, ...o });\nexport const Type = { Object: (p) => ({ type: 'object', properties: p }), String: t('string'), Boolean: t('boolean'), " +
    "Number: t('number'), Integer: t('integer'), Array: (i) => ({ type: 'array', items: i }), Optional: (x) => x, Union: (a) => ({ anyOf: a }), Literal: (v) => ({ const: v }), Any: () => ({}), Unknown: () => ({}) };\n");
  const home = path.join(root, "home");
  fs.mkdirSync(home);
  return { root, home, dir };
}

// Register the plugin with a fake api. `pluginConfig` and `config` (the gateway's config) are passed as given;
// leave `config` out to get an api with no gateway config at all. Returns { call, logs, home, root }.
async function loadPlugin({ pluginConfig = {}, config, withBin = true, env = {} } = {}) {
  const pkg = packageCopy({ withBin });
  process.env.HOME = pkg.home;
  delete process.env.OC_HOME;
  Object.assign(process.env, env);
  const handlers = {};
  const logs = [];
  const note = (level) => (m) => logs.push(`${level} ${m}`);
  const api = {
    pluginConfig: Object.assign({ jobs: { stateFile: path.join(pkg.root, "state", "jobs.json") }, triage: { enabled: false }, board: { enabled: false } }, pluginConfig),
    logger: { info: note("info"), warn: note("warn"), error: note("error"), debug: () => {} },
    on: (name, fn) => { (handlers[name] = handlers[name] || []).push(fn); },
    registerService: () => {},
    registerTool: () => {},
    runtime: { subagent: { run: async () => ({ runId: "r1" }), waitForRun: async () => ({ status: "ok" }), getSessionMessages: async () => ({ messages: [] }), deleteSession: async () => ({}) } },
  };
  if (config !== undefined) api.config = config;
  fs.mkdirSync(path.join(pkg.root, "state"));
  // A new module instance each time (the query string), so one test's state never reaches the next.
  const entry = (await import(`${pathToFileURL(path.join(pkg.dir, "index.js")).href}?t=${Date.now()}${Math.random()}`)).default;
  entry.register(api);
  const call = (name, event, ctx) => { let out; for (const h of handlers[name] || []) out = h(event, ctx) ?? out; return out; };
  return { call, logs, handlers, home: pkg.home, root: pkg.root, api };
}

export { PLUGIN, packageCopy, loadPlugin };
