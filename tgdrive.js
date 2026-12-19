#!/usr/bin/env node
"use strict";
const os = require("os");
const fs = require("fs");
const path = require("path");
const { FILES, ask, saveConfig, loadConfig } = require("./src/util");
const { spawnSync } = require("child_process");
const { IndexStore } = require("./src/index-store");
const { TelegramStore, loginInteractive, connectFromConfig, channelPeerId, DEFAULT_PART, BLOCK } = require("./src/telegram-store");
const { createWebDav } = require("./src/webdav");
const { startMount } = require("./src/mount");
const { makeCheck, checkPassword } = require("./src/crypto");
const { IndexBackup, restoreIndex } = require("./src/backup");

function normalizeDrive(value) {
  const m = /^([A-Za-z]):?$/.exec(String(value || "").trim());
  if (!m) throw new Error("Drive must be a single letter, for example Z:");
  return m[1].toUpperCase() + ":";
}

function checkPartSize(n, label) {
  if (!Number.isSafeInteger(n) || n <= 0 || n % BLOCK) {
    throw new Error(`${label} must be a positive multiple of ${BLOCK} bytes`);
  }
  if (n > 2 * 1024 ** 3) throw new Error(`${label} must not exceed 2 GiB`);
  return n;
}

function envPartSize() {
  const raw = process.env.TGD_PART_SIZE;
  if (raw === undefined || raw === "") return undefined;
  return checkPartSize(Number(raw), "TGD_PART_SIZE");
}

function selectPartSize(index) {
  const fromEnv = envPartSize();
  const stored = index.meta.partSize;
  if (stored !== undefined) {
    checkPartSize(stored, "The saved part size in index.json");
    if (fromEnv && fromEnv !== stored) {
      throw new Error(`TGD_PART_SIZE (${fromEnv}) does not match the part size used by this index (${stored}).`);
    }
    return stored;
  }
  // An index written by an older version has no recorded part size. The
  // explicit environment value is the only reliable hint in that case.
  return fromEnv || DEFAULT_PART;
}

async function login() {
  acquireLock();
  const t = await loginInteractive();
  const drive = normalizeDrive((await ask("Drive letter [T:]: ")) || "T:");
  const enc = /^y/i.test(await ask("Encrypt files before upload? Recommended. (y/N): "));
  const old = await loadConfig().catch(() => ({}));
  // Forget the channel on purpose: next start (or rebuild) finds it by title,
  // so a deleted/renamed channel or a different account cannot leave a stale id.
  await saveConfig({ ...old, ...t, channelId: undefined, drive, encrypt: enc });
  console.log("Saved. The MyTGDrive channel will be located automatically. Next: node tgdrive.js start");
  releaseLock();
  process.exit(0);
}

async function getPassword(cfg) {
  if (cfg.pwcheck && cfg.encPassword && checkPassword(cfg.encPassword, cfg.pwcheck)) return cfg.encPassword; // remembered by autostart
  if (cfg.pwcheck) {
    if (HIDDEN) throw new Error("Encryption password is not remembered. Run: node tgdrive.js autostart-on");
    const pw = await ask("Encryption password: ", true);
    if (!checkPassword(pw, cfg.pwcheck)) throw new Error("Wrong password.");
    return pw;
  }
  const a = await ask("Choose an encryption password: ", true);
  const b = await ask("Repeat it: ", true);
  if (!a || a !== b) throw new Error("Passwords empty or different.");
  cfg.pwcheck = makeCheck(a);
  await saveConfig(cfg);
  console.log("IMPORTANT: if you forget this password your files cannot be recovered by anyone.");
  return a;
}

async function resolvePassword(cfg, index) {
  const need = !!cfg.encrypt || index.hasEncrypted();
  if (!need) return null;
  if (cfg.pwcheck) return getPassword(cfg);
  // Legacy setup: encrypted files exist but no verifier was saved.
  if (cfg.encPassword) return cfg.encPassword;
  if (index.hasEncrypted()) {
    if (HIDDEN) throw new Error("Encrypted files exist but the password is not remembered. Run: node tgdrive.js autostart-on");
    return ask("Encryption password for the existing files: ", true);
  }
  if (cfg.encrypt) return getPassword(cfg);
  return null;
}

const HIDDEN = process.argv.includes("--hidden");
const STOP_FILE = path.join(path.dirname(FILES.CONFIG), "stop.flag");
const LOCK_FILE = path.join(path.dirname(FILES.CONFIG), "tgdrive.lock");
const LOG_FILE = path.join(path.dirname(FILES.CONFIG), "tgdrive.log");
const RUNNER_CMD = path.join(path.dirname(FILES.CONFIG), "tgdrive-autostart.cmd");
const STARTUP_VBS = path.join(process.env.APPDATA || "", "Microsoft", "Windows", "Start Menu", "Programs", "Startup", "tgdrive-autostart.vbs");

function pidAlive(pid) {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
  } catch (e) {
    if (e.code !== "EPERM") return false;
  }
  // Windows reuses PIDs quickly after a reboot. A lock file left behind by an
  // unclean shutdown must not be mistaken for a running tgdrive just because
  // its old PID now belongs to some unrelated process.
  if (process.platform === "win32") {
    const r = spawnSync("tasklist", ["/FI", `PID eq ${pid}`, "/FO", "CSV", "/NH"], {
      encoding: "utf8",
      windowsHide: true,
      timeout: 5000,
    });
    if (r.status === 0 && typeof r.stdout === "string") {
      const line = r.stdout.trim();
      if (line && !/^"node\.exe"/i.test(line)) return false;
    }
  }
  return true;
}

function acquireLock() {
  fs.mkdirSync(path.dirname(LOCK_FILE), { recursive: true });
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      fs.writeFileSync(LOCK_FILE, String(process.pid), { flag: "wx", mode: 0o600 });
      return;
    } catch (e) {
      if (e.code !== "EEXIST") throw e;
      let oldPid = 0;
      try { oldPid = Number(fs.readFileSync(LOCK_FILE, "utf8").trim()); } catch {}
      if (pidAlive(oldPid)) throw new Error(`tgdrive is already running (pid ${oldPid}). Run: node tgdrive.js stop`);
      // Only one process can atomically rename the stale lock away.
      const stale = `${LOCK_FILE}.stale-${process.pid}-${Date.now()}`;
      try {
        fs.renameSync(LOCK_FILE, stale);
        fs.rmSync(stale, { force: true });
      } catch {}
    }
  }
  throw new Error("Could not acquire the tgdrive lock. Remove " + LOCK_FILE + " if no other instance is running.");
}

function releaseLock() {
  try {
    if (fs.readFileSync(LOCK_FILE, "utf8").trim() === String(process.pid)) fs.rmSync(LOCK_FILE, { force: true });
  } catch {}
}

function cleanupOldPartFiles() {
  try {
    const dir = os.tmpdir();
    const cutoff = Date.now() - 24 * 60 * 60 * 1000;
    for (const f of fs.readdirSync(dir)) {
      if (!f.startsWith("tgd-part-")) continue;
      const p = path.join(dir, f);
      try { if (fs.statSync(p).mtimeMs < cutoff) fs.rmSync(p, { force: true }); } catch {}
    }
  } catch {}
}

async function connectWithRetry(cfg) {
  for (let i = 0; ; i++) {
    try {
      return await connectFromConfig(cfg);
    } catch (e) {
      if (!HIDDEN || /session expired/i.test(e.message) || i >= 60) throw e; // at boot the network may not be ready yet
      console.log(new Date().toLocaleTimeString(), "Connect failed (" + e.message + "), retrying in 10s...");
      await new Promise((r) => setTimeout(r, 10000));
    }
  }
}

async function start() {
  acquireLock();
  // Only clear a stop request after we own the lock: a second start attempt
  // must not cancel a stop request aimed at the already running instance.
  try { fs.rmSync(STOP_FILE, { force: true }); } catch {}
  cleanupOldPartFiles();
  const cfg = await loadConfig();
  const index = new IndexStore(FILES.INDEX);
  await index.load();
  const partSize = selectPartSize(index);
  if (index.meta.partSize === undefined) {
    index.setMeta("partSize", partSize);
    await index.flush();
  }
  const password = await resolvePassword(cfg, index);
  const log = (...a) => console.log(new Date().toLocaleTimeString(), ...a);
  console.log("Connecting to Telegram...");
  const { client, channel } = await connectWithRetry(cfg);
  let dav = null;
  let mount = null;
  try {
    const channelId = channelPeerId(channel);
    if (cfg.channelId !== channelId) {
      cfg.channelId = channelId;
      await saveConfig(cfg).catch((e) => console.warn("Warning: could not remember the Telegram channel:", e.message));
    }
    const store = new TelegramStore(client, channel, { partSize });
    const spoolDir = cfg.spoolDir || path.join(os.tmpdir(), "tgdrive-spool");
    const backup = new IndexBackup({ store, index, password, spoolDir, log });
    dav = createWebDav({ index, store, spoolDir, password, encryptNew: !!cfg.encrypt, log });
    await new Promise((resolve, reject) => {
      dav.server.once("error", reject);
      dav.server.listen(0, "127.0.0.1", () => {
        dav.server.off("error", reject);
        resolve();
      });
    });
    const port = dav.server.address().port;
    const drive = normalizeDrive(cfg.drive || "T:");
    mount = startMount({ port, token: dav.token, drive, cacheDir: cfg.cacheDir || path.join(os.tmpdir(), "tgdrive-cache") });
    console.log(`Drive ${drive} is starting. ${HIDDEN ? "Running in the background." : "Keep this window open. Press Ctrl+C to unmount."}`);

    let closing = false;
    const shutdown = async () => {
      if (closing) return;
      closing = true;
      // Let rclone's write-back window pass before terminating it on Windows,
      // where ChildProcess.kill() cannot deliver a graceful console Ctrl+C.
      if (mount.exitCode === null && !mount.signalCode) await new Promise((r) => setTimeout(r, 4000));
      try { mount.kill(); } catch {}
      // Give rclone time to flush staged writes before the server goes away.
      await new Promise((resolve) => {
        if (mount.exitCode !== null || mount.signalCode) return resolve();
        const timer = setTimeout(resolve, 5000);
        mount.once("exit", () => { clearTimeout(timer); resolve(); });
      });
      // Stop accepting new requests, then let an in-flight upload finish and
      // update the index before it is flushed to disk.
      if (dav.server.listening) dav.server.close();
      const idle = await dav.whenIdle(20000);
      if (!idle && dav.server.closeAllConnections) dav.server.closeAllConnections();
      await dav.whenIdle(2000);
      // Let queued Telegram deletions finish so they are not lost, but never
      // let a slow connection hold the shutdown hostage.
      await Promise.race([dav.drainDeletes(), new Promise((r) => setTimeout(r, 5000))]);
      await index.flush().catch(() => {});
      // Retry once if changes arrived while the first backup upload was running.
      for (let attempt = 0; attempt < 2 && index.dirty; attempt++) {
        await Promise.race([backup.run().catch(() => {}), new Promise((r) => setTimeout(r, 20000))]);
      }
      await client.disconnect().catch(() => {});
      releaseLock();
      process.exit(0);
    };
    dav.server.on("error", (e) => { console.error("WebDAV server error:", e.message); shutdown(); });
    mount.on("error", (e) => { console.error("rclone failed:", e.message); shutdown(); });
    mount.on("exit", (code) => { console.log("rclone exited with code", code); shutdown(); });
    process.on("SIGINT", shutdown);
    process.on("SIGTERM", shutdown);
    setInterval(() => { if (fs.existsSync(STOP_FILE)) shutdown(); }, 2000); // "node tgdrive.js stop"
  } catch (e) {
    try { if (mount) mount.kill(); } catch {}
    try { if (dav) dav.server.close(); } catch {}
    await client.disconnect().catch(() => {});
    releaseLock();
    throw e;
  }
}

async function autostartOn() {
  if (process.platform !== "win32") throw new Error("Autostart is for Windows only.");
  acquireLock();
  const cfg = await loadConfig();
  const index = new IndexStore(FILES.INDEX);
  await index.load().catch((e) => console.warn("Warning: could not read the index:", e.message));
  if (cfg.encrypt || index.hasEncrypted()) {
    const pw = await resolvePassword({ ...cfg, encPassword: undefined }, index);
    cfg.encPassword = pw;
    if (cfg.encrypt && !cfg.pwcheck) cfg.pwcheck = makeCheck(pw);
  }
  await saveConfig(cfg);
  const q = (x) => String(x).replace(/"/g, '""');
  const batch = (x) => `"${String(x).replace(/%/g, "%%")}"`;
  fs.mkdirSync(path.dirname(RUNNER_CMD), { recursive: true });
  fs.writeFileSync(
    RUNNER_CMD,
    `@echo off\r\n${batch(process.execPath)} ${batch(__filename)} start --hidden >> ${batch(LOG_FILE)} 2>&1\r\n`,
    { mode: 0o600 }
  );
  fs.mkdirSync(path.dirname(STARTUP_VBS), { recursive: true });
  fs.writeFileSync(STARTUP_VBS, `CreateObject("WScript.Shell").Run "cmd /c ""${q(RUNNER_CMD)}""", 0, False\r\n`, {
    mode: 0o600,
  });
  console.log("Done. The drive " + (cfg.drive || "T:") + " will now appear by itself every time you sign in to Windows (no window).");
  console.log("Log file: " + LOG_FILE);
  console.log("Start it right now without rebooting:  wscript \"" + STARTUP_VBS + "\"");
  releaseLock();
  process.exit(0);
}

async function autostartOff() {
  acquireLock();
  const cfg = await loadConfig();
  delete cfg.encPassword;
  await saveConfig(cfg);
  fs.rmSync(STARTUP_VBS, { force: true });
  fs.rmSync(RUNNER_CMD, { force: true });
  console.log("Autostart removed and the saved encryption password forgotten.");
  releaseLock();
  process.exit(0);
}

async function stop() {
  fs.mkdirSync(path.dirname(STOP_FILE), { recursive: true });
  fs.writeFileSync(STOP_FILE, "stop");
  console.log("Asked the background drive to unmount and exit (takes a few seconds).");
  process.exit(0);
}

async function list() {
  const index = new IndexStore(FILES.INDEX);
  await index.load();
  const keys = Object.keys(index.e).sort();
  if (!keys.length) return console.log("(empty)");
  for (const k of keys) console.log(index.e[k].type === "dir" ? `${"<dir>".padStart(14)}  ${k}/` : `${String(index.e[k].size).padStart(14)}  ${k}`);
}

async function rebuild() {
  acquireLock();
  const cfg = await loadConfig();
  const index = new IndexStore(FILES.INDEX);
  try {
    await index.load();
  } catch (e) {
    // Explicit recovery: keep the unreadable file for inspection, then rebuild.
    const quarantined = `${FILES.INDEX}.corrupt-${Date.now()}`;
    try { fs.renameSync(FILES.INDEX, quarantined); } catch {}
    console.warn(`The local index was unreadable (${e.message}). Moved to ${quarantined}.`);
  }
  const partSize = selectPartSize(index);
  // Rebuild only reads the old backup; it must not create or change passwords.
  const password =
    (await ask("Encryption password used for the old backup (leave empty if it was not encrypted): ", true)) || null;
  const { client, channel } = await connectFromConfig(cfg);
  try {
    const store = new TelegramStore(client, channel, { partSize });
    if (index.meta.partSize === undefined) index.setMeta("partSize", partSize);
    console.log("Scanning channel...");
    const n = await restoreIndex(store, index, password, (msg) => console.warn(msg));
    await index.flush();
    console.log(`Restored ${n} file(s). Run: node tgdrive.js list`);
  } finally {
    await client.disconnect().catch(() => {});
  }
  releaseLock();
  process.exit(0);
}

async function setDrive(letter) {
  acquireLock();
  const cfg = await loadConfig();
  cfg.drive = normalizeDrive(letter || "T:");
  await saveConfig(cfg);
  console.log("Drive letter set to", cfg.drive);
  releaseLock();
}

const [cmd, arg] = process.argv.slice(2);
const cmds = {
  login, start, list, rebuild,
  "autostart-on": autostartOn, "autostart-off": autostartOff, stop,
  "set-drive": () => setDrive(arg || "T:"),
};
const usage = async () =>
  console.log("Usage: node tgdrive.js login | start | list | rebuild | set-drive <letter> | autostart-on | autostart-off | stop");
(Object.prototype.hasOwnProperty.call(cmds, cmd) ? cmds[cmd] : usage)().catch((e) => {
  releaseLock();
  console.error("\nError:", e.message);
  process.exit(1);
});
