"use strict";
const fs = require("fs");
const fsp = fs.promises;
const os = require("os");
const path = require("path");
const readline = require("readline/promises");
const { Writable } = require("stream");
const { spawnSync } = require("child_process");

const HOME = process.env.TGD_HOME || path.join(os.homedir(), ".tgdrive");
const FILES = { CONFIG: path.join(HOME, "config.json"), INDEX: path.join(HOME, "index.json") };

async function readJson(file, fallback) {
  try {
    return JSON.parse(await fsp.readFile(file, "utf8"));
  } catch {
    return fallback;
  }
}

async function writeJson(file, data) {
  await fsp.mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  await fsp.writeFile(tmp, JSON.stringify(data, null, 2));
  await fsp.rename(tmp, file);
}

// One shared prompt reader. Lines typed or pasted ahead of time are queued, never lost.
let rl = null;
let muted = false;
const queued = [];
const waiting = [];
function ensureRl() {
  if (rl) return;
  const out = new Writable({
    write(chunk, enc, cb) {
      if (!muted) process.stdout.write(chunk, enc);
      cb();
    },
  });
  rl = readline.createInterface({ input: process.stdin, output: out, terminal: !!process.stdin.isTTY });
  rl.on("line", (l) => (waiting.length ? waiting.shift()(l) : queued.push(l)));
  rl.on("close", () => waiting.splice(0).forEach((w) => w("")));
  // Ctrl+C must still reach the app's shutdown handler (unmounts the drive)
  rl.on("SIGINT", () => {
    if (process.listenerCount("SIGINT") === 0) process.exit(130);
    process.emit("SIGINT");
  });
}

function ask(question, hidden = false) {
  ensureRl();
  process.stdout.write(question);
  muted = hidden;
  // Hidden input shows one * per key so you can see that typing/pasting works.
  let stars = 0;
  const onKey = (str, key) => {
    if (!muted) return;
    if (key && (key.name === "return" || key.name === "enter")) return;
    if (key && key.name === "backspace") {
      if (stars > 0) { stars--; process.stdout.write("\b \b"); }
    } else if (str && !(key && (key.ctrl || key.meta)) && str >= " ") {
      for (const _ of str) { stars++; process.stdout.write("*"); }
    }
  };
  if (hidden && process.stdin.isTTY) process.stdin.on("keypress", onKey);
  return new Promise((resolve) => {
    const done = (line) => {
      muted = false;
      process.stdin.removeListener("keypress", onKey);
      if (hidden) process.stdout.write("\n");
      // passwords are kept exactly as typed (only the line ending is removed); other answers are trimmed
      resolve(hidden ? String(line).replace(/[\r\n]+$/, "") : String(line).trim());
    };
    if (queued.length) done(queued.shift());
    else waiting.push(done);
  });
}

// Windows DPAPI via PowerShell: only your Windows user account can decrypt the result.
function dpapi(mode, text) {
  const script =
    mode === "protect"
      ? "Add-Type -AssemblyName System.Security;$t=[Console]::In.ReadToEnd();$b=[Text.Encoding]::UTF8.GetBytes($t);[Convert]::ToBase64String([Security.Cryptography.ProtectedData]::Protect($b,$null,'CurrentUser'))"
      : "Add-Type -AssemblyName System.Security;$t=[Console]::In.ReadToEnd().Trim();$b=[Convert]::FromBase64String($t);[Text.Encoding]::UTF8.GetString([Security.Cryptography.ProtectedData]::Unprotect($b,$null,'CurrentUser'))";
  const r = spawnSync("powershell", ["-NoProfile", "-NonInteractive", "-Command", script], {
    input: text,
    encoding: "utf8",
    windowsHide: true,
  });
  if (r.status !== 0 || !r.stdout.trim()) throw new Error("DPAPI " + mode + " failed: " + (r.stderr || "").trim());
  return r.stdout.trim();
}

async function saveConfig(cfg) {
  const out = { ...cfg };
  if (process.platform === "win32" && (out.session || out.apiHash)) {
    try {
      out.secretsProtected = dpapi("protect", JSON.stringify({ session: out.session, apiHash: out.apiHash, encPassword: out.encPassword }));
      delete out.session;
      delete out.apiHash;
      delete out.encPassword;
      delete out.sessionProtected;
    } catch (e) {
      console.warn("Warning: could not encrypt the saved login with Windows (" + e.message + "). Stored as plain text.");
    }
  }
  await writeJson(FILES.CONFIG, out);
}

async function loadConfig() {
  const cfg = await readJson(FILES.CONFIG, null);
  if (!cfg) throw new Error("Not set up yet. Run: node tgdrive.js login");
  try {
    if (cfg.secretsProtected) Object.assign(cfg, JSON.parse(dpapi("unprotect", cfg.secretsProtected)));
    else if (cfg.sessionProtected) cfg.session = dpapi("unprotect", cfg.sessionProtected);
  } catch {
    throw new Error("Cannot decrypt the saved login (different Windows user?). Run: node tgdrive.js login");
  }
  return cfg;
}

module.exports = { HOME, FILES, readJson, writeJson, ask, saveConfig, loadConfig };
