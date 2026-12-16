"use strict";
const fs = require("fs");
const fsp = fs.promises;
const os = require("os");
const path = require("path");
const crypto = require("crypto");
const readline = require("readline/promises");
const { Writable } = require("stream");
const { spawnSync } = require("child_process");

const HOME = process.env.TGD_HOME || path.join(os.homedir(), ".tgdrive");
const FILES = { CONFIG: path.join(HOME, "config.json"), INDEX: path.join(HOME, "index.json") };

// A missing file is normal. A corrupt or unreadable file is not: silently
// treating it as empty can overwrite a good index/backup with an empty one.
async function readJson(file, fallback) {
  let text;
  try {
    text = await fsp.readFile(file, "utf8");
  } catch (e) {
    if (e.code === "ENOENT") return fallback;
    throw new Error(`Could not read ${file}: ${e.message}`);
  }
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1); // tolerate a UTF-8 BOM
  try {
    return JSON.parse(text);
  } catch (e) {
    throw new Error(`Invalid JSON in ${file}: ${e.message}`);
  }
}

const delay = (ms) => new Promise((r) => setTimeout(r, ms));

async function writeJson(file, data) {
  await fsp.mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`;
  let fh = null;
  try {
    fh = await fsp.open(tmp, "w", 0o600);
    // Compact JSON: the index can hold hundreds of thousands of entries and
    // pretty-printing it blocked the event loop for long enough to stall
    // WebDAV requests (Explorer showed "not responding").
    await fh.writeFile(JSON.stringify(data), "utf8");
    await fh.sync().catch(() => {});
    await fh.close();
    fh = null;
    // Windows can transiently lock the target (antivirus, sync clients).
    for (let attempt = 0; ; attempt++) {
      try {
        await fsp.rename(tmp, file);
        break;
      } catch (e) {
        if (attempt >= 3 || !["EPERM", "EBUSY", "EACCES"].includes(e.code)) throw e;
        await delay(100);
      }
    }
  } catch (e) {
    if (fh) await fh.close().catch(() => {});
    await fsp.rm(tmp, { force: true }).catch(() => {});
    throw e;
  }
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
    timeout: 15000,
    maxBuffer: 4 * 1024 * 1024,
    windowsHide: true,
  });
  if (r.error) throw new Error("DPAPI " + mode + " failed: " + r.error.message);
  if (r.status !== 0 || !r.stdout.trim()) throw new Error("DPAPI " + mode + " failed: " + (r.stderr || "").trim());
  return r.stdout.trim();
}

async function saveConfig(cfg) {
  const out = { ...cfg };
  const hasSecrets = !!(out.session || out.apiHash || out.encPassword);
  if (process.platform === "win32" && hasSecrets) {
    try {
      out.secretsProtected = dpapi(
        "protect",
        JSON.stringify({ session: out.session, apiHash: out.apiHash, encPassword: out.encPassword })
      );
      delete out.session;
      delete out.apiHash;
      delete out.encPassword;
      delete out.sessionProtected;
    } catch (e) {
      // Never silently write a Telegram session/password in plain text.
      if (process.env.TGD_ALLOW_PLAINTEXT_SECRETS !== "1") {
        throw new Error(
          "Could not encrypt the saved login with Windows DPAPI (" + e.message + "). " +
            "Refusing to store secrets as plain text. Fix PowerShell/DPAPI or set TGD_ALLOW_PLAINTEXT_SECRETS=1."
        );
      }
      console.warn("Warning: could not encrypt the saved login with Windows (" + e.message + "). Stored as plain text.");
    }
  } else if (hasSecrets && process.env.TGD_ALLOW_PLAINTEXT_SECRETS !== "1") {
    throw new Error("Refusing to store Telegram secrets without Windows DPAPI. Set TGD_ALLOW_PLAINTEXT_SECRETS=1 to override.");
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
