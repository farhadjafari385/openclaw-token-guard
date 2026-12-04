// The helper scripts ship inside the package (plugin/bin) and the plugin puts any that is missing into
// <OpenClaw home>/bin when it loads: a package installed from a registry has no installer to do it.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { HELPERS, bundledDir, openclawHome, placeHelpers } from "../helpers.js";
import { PLUGIN, loadPlugin } from "./_load.js";

const REPO = path.join(PLUGIN, "..");
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "tg-helpers-"));
const mode = (file) => fs.statSync(file).mode & 0o777;
const logger = () => { const lines = []; return { lines, log: (level, message, meta) => lines.push({ level, message, meta }) }; };

test("the package carries the five helpers the refusals name, each identical to the repository's bin/", () => {
  assert.deepEqual([...HELPERS].sort(), ["oc-gateway-restart", "oc-inbox", "oc-secret-save", "oc-wait", "oc-wait-pipeline"]);
  assert.equal(bundledDir(), path.join(PLUGIN, "bin"));
  assert.deepEqual(fs.readdirSync(bundledDir()).sort(), [...HELPERS].sort(), "plugin/bin holds the helpers and nothing else");
  for (const name of HELPERS) {
    const original = fs.readFileSync(path.join(REPO, "bin", name));
    const copy = fs.readFileSync(path.join(bundledDir(), name));
    assert.ok(original.equals(copy), `plugin/bin/${name} differs from bin/${name}: run \`cp -p bin/${name} plugin/bin/${name}\``);
    assert.ok(mode(path.join(bundledDir(), name)) & 0o100, `plugin/bin/${name} is not executable`);
  }
});

test("package.json publishes the helpers, and the guard's messages name only helpers the package carries", () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(PLUGIN, "package.json"), "utf8"));
  assert.ok(pkg.files.includes("bin/"), `"files" must list bin/: ${JSON.stringify(pkg.files)}`);
  assert.equal(pkg.version, "1.1.0");
  const named = new Set();
  for (const f of fs.readdirSync(PLUGIN).filter((n) => n.endsWith(".js"))) {
    for (const m of fs.readFileSync(path.join(PLUGIN, f), "utf8").matchAll(/\.openclaw\/bin\/(oc-[a-z-]+)/g)) named.add(m[1]);
  }
  assert.ok(named.has("oc-wait") && named.has("oc-secret-save"), [...named].join(","));
  for (const name of named) assert.ok(HELPERS.includes(name), `a message names ~/.openclaw/bin/${name}, which the package does not carry`);
});

test("the OpenClaw home is $OC_HOME (the installer's variable) or ~/.openclaw", () => {
  const home = () => "/home/someone";
  assert.equal(openclawHome({}, home), "/home/someone/.openclaw");
  assert.equal(openclawHome({ OC_HOME: "  " }, home), "/home/someone/.openclaw");
  assert.equal(openclawHome({ OC_HOME: "/srv/claw" }, home), "/srv/claw");
  assert.equal(openclawHome({ OC_HOME: "~/claw" }, home), "/home/someone/claw");
});

test("every missing helper is put into <home>/bin with mode 0755, whatever the umask", () => {
  const home = path.join(tmp(), ".openclaw"); // does not exist yet
  const { lines, log } = logger();
  const before = process.umask(0o077);
  let out;
  try { out = placeHelpers({ home, log }); } finally { process.umask(before); }
  assert.deepEqual(out, { dir: path.join(home, "bin"), placed: HELPERS, present: [], failed: [] });
  for (const name of HELPERS) {
    assert.ok(fs.readFileSync(path.join(home, "bin", name)).equals(fs.readFileSync(path.join(REPO, "bin", name))), name);
    assert.equal(mode(path.join(home, "bin", name)), 0o755, name);
  }
  assert.deepEqual(fs.readdirSync(path.join(home, "bin")).sort(), [...HELPERS].sort(), "no temporary file is left behind");
  assert.equal(lines.length, 1);
  assert.equal(lines[0].level, "info");
  assert.deepEqual(lines[0].meta.placed, HELPERS);
});

test("a file that is already there is never replaced: its content and its mode stay", () => {
  const home = tmp();
  fs.mkdirSync(path.join(home, "bin"));
  const mine = path.join(home, "bin", "oc-wait");
  fs.writeFileSync(mine, "#!/bin/sh\necho mine\n", { mode: 0o600 });
  fs.chmodSync(mine, 0o600);
  fs.symlinkSync("/nowhere/oc-inbox", path.join(home, "bin", "oc-inbox")); // a link that points nowhere is still somebody's
  const out = placeHelpers({ home });
  assert.deepEqual(out.present.sort(), ["oc-inbox", "oc-wait"]);
  assert.deepEqual(out.placed.sort(), ["oc-gateway-restart", "oc-secret-save", "oc-wait-pipeline"]);
  assert.deepEqual(out.failed, []);
  assert.equal(fs.readFileSync(mine, "utf8"), "#!/bin/sh\necho mine\n");
  assert.equal(mode(mine), 0o600);
  assert.equal(fs.readlinkSync(path.join(home, "bin", "oc-inbox")), "/nowhere/oc-inbox");
  // a second load finds everything in place and writes nothing
  const stamp = fs.statSync(path.join(home, "bin", "oc-secret-save")).mtimeMs;
  const { lines, log } = logger();
  const again = placeHelpers({ home, log });
  assert.deepEqual(again.placed, []);
  assert.equal(again.present.length, 5);
  assert.equal(fs.statSync(path.join(home, "bin", "oc-secret-save")).mtimeMs, stamp);
  assert.deepEqual(lines, []);
});

test("a file that appears while a helper is being placed wins", () => {
  const home = tmp();
  const racing = (from, to) => { fs.writeFileSync(to, "theirs\n"); return fs.linkSync(from, to); };
  const out = placeHelpers({ home, link: racing });
  assert.deepEqual(out, { dir: path.join(home, "bin"), placed: [], present: HELPERS, failed: [] });
  for (const name of HELPERS) assert.equal(fs.readFileSync(path.join(home, "bin", name), "utf8"), "theirs\n");
  assert.equal(fs.readdirSync(path.join(home, "bin")).length, 5, "no temporary file is left behind");
});

test("a file system without hard links still gets the helpers", () => {
  const home = tmp();
  const noLinks = () => { throw Object.assign(new Error("operation not permitted"), { code: "EPERM" }); };
  const out = placeHelpers({ home, link: noLinks });
  assert.deepEqual(out.placed, HELPERS);
  for (const name of HELPERS) assert.equal(mode(path.join(home, "bin", name)), 0o755, name);
  assert.equal(fs.readdirSync(path.join(home, "bin")).length, 5);
});

test("it fails open: every error is logged and nothing is thrown", () => {
  // the package has no copies (the installer's copy of the plugin): nothing is created, each helper is reported
  const home = path.join(tmp(), ".openclaw");
  let run = logger();
  let out = placeHelpers({ home, source: path.join(tmp(), "no-such-dir"), log: run.log });
  assert.deepEqual(out.failed, HELPERS);
  assert.equal(fs.existsSync(home), false);
  assert.equal(run.lines.length, 5);
  assert.ok(run.lines.every((l) => l.level === "warn" && /could not put a helper script in place/.test(l.message)));
  // the home is a file, not a folder
  const file = path.join(tmp(), "home-is-a-file");
  fs.writeFileSync(file, "");
  run = logger();
  out = placeHelpers({ home: file, log: run.log });
  assert.deepEqual(out.failed, HELPERS);
  assert.equal(run.lines.length, 5);
  // a folder that cannot be written to (skipped for root, which may write anywhere)
  if (process.getuid && process.getuid() !== 0) {
    const locked = tmp();
    fs.mkdirSync(path.join(locked, "bin"));
    fs.chmodSync(path.join(locked, "bin"), 0o555);
    out = placeHelpers({ home: locked, log: () => { throw new Error("the logger is broken too"); } });
    assert.deepEqual(out.failed, HELPERS);
    assert.deepEqual(fs.readdirSync(path.join(locked, "bin")), []);
  }
});

test("loading the plugin puts the helpers into ~/.openclaw/bin and never replaces one that is there", async () => {
  const first = await loadPlugin();
  const bin = path.join(first.home, ".openclaw", "bin");
  for (const name of HELPERS) assert.equal(mode(path.join(bin, name)), 0o755, name);
  assert.ok(first.logs.some((l) => /^info token-guard put its helper scripts in place/.test(l)), first.logs.join("\n"));
  assert.ok(typeof first.handlers.before_tool_call[0] === "function", "the plugin registered its hooks");
  // $OC_HOME, and a helper the owner already has there
  const base = tmp();
  fs.mkdirSync(path.join(base, "bin"), { recursive: true });
  fs.writeFileSync(path.join(base, "bin", "oc-wait"), "mine\n");
  const second = await loadPlugin({ env: { OC_HOME: base } });
  delete process.env.OC_HOME;
  assert.equal(fs.readFileSync(path.join(base, "bin", "oc-wait"), "utf8"), "mine\n");
  assert.equal(mode(path.join(base, "bin", "oc-gateway-restart")), 0o755);
  assert.equal(fs.existsSync(path.join(second.home, ".openclaw")), false, "with $OC_HOME set nothing goes to ~/.openclaw");
});

test("the plugin still loads when the helpers cannot be placed", async () => {
  const p = await loadPlugin({ withBin: false }); // a copy of the package without its bin/ folder
  assert.equal(fs.existsSync(path.join(p.home, ".openclaw")), false);
  assert.equal(p.logs.filter((l) => /^warn token-guard could not put a helper script in place/.test(l)).length, 5, p.logs.join("\n"));
  assert.ok(p.logs.some((l) => /^info token-guard registered/.test(l)));
  const r = p.call("before_tool_call", { toolName: "exec", params: { command: "sleep 600" } }, { agentId: "main", sessionKey: "agent:main:main", runId: "r1" });
  assert.equal(r && r.block, true, "the guard works without the helpers");
});
