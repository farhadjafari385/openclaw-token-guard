// The helper scripts the guard's refusals point to. The repository installer copies them from the repository's bin/
// into <OpenClaw home>/bin/. A package installed from a registry has no installer, so the package carries its own
// copies in ./bin and the plugin puts any that is missing in place when it loads.
//
// A file that is already there is never touched (the owner may have changed it, or the installer put a newer one),
// and nothing here may stop the plugin from loading: every error is logged and passed over.
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HELPERS = ["oc-wait", "oc-wait-pipeline", "oc-inbox", "oc-secret-save", "oc-gateway-restart"];

// The copies shipped inside the package (plugin/bin in the repository).
function bundledDir() {
  return path.join(path.dirname(fileURLToPath(import.meta.url)), "bin");
}

// The OpenClaw home: $OC_HOME when set (the variable install/apply.sh reads), otherwise ~/.openclaw.
function openclawHome(env = process.env, homedir = os.homedir) {
  const set = String((env && env.OC_HOME) || "").trim();
  if (set) return path.resolve(set.replace(/^~(?=\/|$)/, homedir()));
  return path.join(homedir(), ".openclaw");
}

// Is there anything at this path? A link counts even when it points nowhere: it is somebody's, so it stays.
function taken(file) {
  try {
    fs.lstatSync(file);
    return true;
  } catch (error) {
    if (error && error.code === "ENOENT") return false;
    throw error;
  }
}

// Put every missing helper into <home>/bin with mode 0755. Returns what it did:
// { dir, placed: [names], present: [names], failed: [names] }. Never throws.
function placeHelpers({ home, source, log = () => {}, link = fs.linkSync } = {}) {
  const out = { dir: "", placed: [], present: [], failed: [] };
  const warn = (name, error) => {
    out.failed.push(name);
    try {
      log("warn", "token-guard could not put a helper script in place (the plugin still works; the refusal that names it will not)",
        { name, dir: out.dir, error: String((error && error.message) || error).slice(0, 200) });
    } catch {
      // logging must never break loading
    }
  };
  let from;
  try {
    out.dir = path.join(home || openclawHome(), "bin");
    from = source || bundledDir();
  } catch (error) {
    warn("*", error);
    return out;
  }
  for (const name of HELPERS) {
    try {
      const target = path.join(out.dir, name);
      if (taken(target)) { out.present.push(name); continue; }
      const body = fs.readFileSync(path.join(from, name)); // no copy in this package: reported, nothing created
      fs.mkdirSync(out.dir, { recursive: true });
      // Written in full under another name first, then given its name in one step that fails if the name is taken:
      // a helper is never seen half written and never replaces a file that appeared in the meantime.
      const tmp = path.join(out.dir, `.${name}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`);
      try {
        fs.writeFileSync(tmp, body, { flag: "wx", mode: 0o755 });
        fs.chmodSync(tmp, 0o755); // the process umask may have narrowed it
        try {
          link(tmp, target);
        } catch (error) {
          if (error && error.code === "EEXIST") throw error;
          // A file system without hard links: create the file itself, still only if the name is free.
          fs.writeFileSync(target, body, { flag: "wx", mode: 0o755 });
          fs.chmodSync(target, 0o755);
        }
        out.placed.push(name);
      } catch (error) {
        if (error && error.code === "EEXIST" && taken(target)) out.present.push(name); // another copy of the plugin was first
        else throw error;
      } finally {
        try { fs.unlinkSync(tmp); } catch { /* never created, or already gone */ }
      }
    } catch (error) {
      warn(name, error);
    }
  }
  if (out.placed.length) {
    try {
      log("info", "token-guard put its helper scripts in place", { dir: out.dir, placed: out.placed });
    } catch {
      // logging must never break loading
    }
  }
  return out;
}

export { HELPERS, bundledDir, openclawHome, placeHelpers };
