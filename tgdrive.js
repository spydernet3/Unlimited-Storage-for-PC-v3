#!/usr/bin/env node
"use strict";
const os = require("os");
const fs = require("fs");
const path = require("path");
const { FILES, ask, saveConfig, loadConfig, readJson } = require("./src/util");
const { IndexStore } = require("./src/index-store");
const { TelegramStore, loginInteractive, connectFromConfig } = require("./src/telegram-store");
const { createWebDav } = require("./src/webdav");
const { startMount } = require("./src/mount");
const { makeCheck, checkPassword } = require("./src/crypto");
const { IndexBackup, restoreIndex } = require("./src/backup");

async function login() {
  const t = await loginInteractive();
  const drive = (await ask("Drive letter [T:]: ")) || "T:";
  const enc = /^y/i.test(await ask("Encrypt files before upload? Recommended. (y/N): "));
  const old = await loadConfig().catch(() => ({}));
  await saveConfig({ ...old, ...t, drive: /:$/.test(drive) ? drive : drive + ":", encrypt: enc });
  console.log("Saved. Next: node tgdrive.js start");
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

const HIDDEN = process.argv.includes("--hidden");
const STOP_FILE = path.join(path.dirname(FILES.CONFIG), "stop.flag");
const LOG_FILE = path.join(path.dirname(FILES.CONFIG), "tgdrive.log");
const STARTUP_VBS = path.join(process.env.APPDATA || "", "Microsoft", "Windows", "Start Menu", "Programs", "Startup", "tgdrive-autostart.vbs");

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
  try { fs.rmSync(STOP_FILE, { force: true }); } catch {}
  const cfg = await loadConfig();
  const index = new IndexStore(FILES.INDEX);
  await index.load();
  const password = cfg.encrypt ? await getPassword(cfg) : null;
  console.log("Connecting to Telegram...");
  const { client, channel } = await connectWithRetry(cfg);
  const store = new TelegramStore(client, channel, { partSize: Number(process.env.TGD_PART_SIZE) || undefined });
  const spoolDir = cfg.spoolDir || path.join(os.tmpdir(), "tgdrive-spool");
  const backup = new IndexBackup({ store, index, password, spoolDir, log: (...a) => console.log(new Date().toLocaleTimeString(), ...a) });
  const dav = createWebDav({ index, store, spoolDir, password, log: (...a) => console.log(new Date().toLocaleTimeString(), ...a) });
  await new Promise((r) => dav.server.listen(0, "127.0.0.1", r));
  const port = dav.server.address().port;
  const drive = cfg.drive || "T:";
  const mount = startMount({ port, token: dav.token, drive, cacheDir: cfg.cacheDir || path.join(os.tmpdir(), "tgdrive-cache") });
  console.log(`Drive ${drive} is starting. ${HIDDEN ? "Running in the background." : "Keep this window open. Press Ctrl+C to unmount."}`);

  let closing = false;
  const shutdown = async () => {
    if (closing) return;
    closing = true;
    try { mount.kill(); } catch {}
    await index.flush().catch(() => {});
    await Promise.race([backup.run().catch(() => {}), new Promise((r) => setTimeout(r, 20000))]);
    await client.disconnect().catch(() => {});
    process.exit(0);
  };
  mount.on("exit", (code) => { console.log("rclone exited with code", code); shutdown(); });
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
  setInterval(() => { if (fs.existsSync(STOP_FILE)) shutdown(); }, 2000); // "node tgdrive.js stop"
}

async function autostartOn() {
  if (process.platform !== "win32") throw new Error("Autostart is for Windows only.");
  const cfg = await loadConfig();
  if (cfg.encrypt) {
    const pw = await getPassword({ ...cfg, encPassword: undefined });
    cfg.encPassword = pw;
    if (!cfg.pwcheck) cfg.pwcheck = makeCheck(pw);
  }
  await saveConfig(cfg);
  const q = (x) => x.replace(/"/g, '""');
  const cmd = `cmd /c ""${process.execPath}" "${__filename}" start --hidden >> "${LOG_FILE}" 2>&1"`;
  fs.mkdirSync(path.dirname(STARTUP_VBS), { recursive: true });
  fs.writeFileSync(STARTUP_VBS, `CreateObject("WScript.Shell").Run "${q(cmd)}", 0, False\r\n`);
  console.log("Done. The drive " + (cfg.drive || "T:") + " will now appear by itself every time you sign in to Windows (no window).");
  console.log("Log file: " + LOG_FILE);
  console.log("Start it right now without rebooting:  wscript \"" + STARTUP_VBS + "\"");
  process.exit(0);
}

async function autostartOff() {
  const cfg = await loadConfig();
  delete cfg.encPassword;
  await saveConfig(cfg);
  fs.rmSync(STARTUP_VBS, { force: true });
  console.log("Autostart removed and the saved encryption password forgotten.");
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
  const cfg = await loadConfig();
  const index = new IndexStore(FILES.INDEX);
  await index.load();
  const password = cfg.encrypt ? await getPassword(cfg) : null;
  const { client, channel } = await connectFromConfig(cfg);
  const store = new TelegramStore(client, channel);
  console.log("Scanning channel...");
  const n = await restoreIndex(store, index, password);
  await index.flush();
  console.log(`Restored ${n} file(s). Run: node tgdrive.js list`);
  await client.disconnect();
  process.exit(0);
}

async function setDrive(letter) {
  const cfg = await loadConfig();
  cfg.drive = /:$/.test(letter) ? letter : letter + ":";
  await saveConfig(cfg);
  console.log("Drive letter set to", cfg.drive);
}

const [cmd, arg] = process.argv.slice(2);
const cmds = { login, start, list, rebuild, "autostart-on": autostartOn, "autostart-off": autostartOff, stop, "set-drive": () => setDrive(arg || "T:") };
(cmds[cmd] || (async () => console.log("Usage: node tgdrive.js login | start | list | rebuild | set-drive <letter> | autostart-on | autostart-off | stop")))().catch((e) => {
  console.error("\nError:", e.message);
  process.exit(1);
});
