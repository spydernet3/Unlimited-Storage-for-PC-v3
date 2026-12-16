"use strict";
// Mounts the local WebDAV server as a Windows drive letter using rclone + WinFsp.
const fs = require("fs");
const path = require("path");
const { spawn, spawnSync } = require("child_process");

function findRclone() {
  const local = path.join(__dirname, "..", "vendor", "rclone.exe");
  if (fs.existsSync(local)) return local;
  const r = spawnSync(process.platform === "win32" ? "where" : "which", ["rclone"], {
    encoding: "utf8",
    timeout: 10000,
    windowsHide: true,
  });
  if (r.status === 0) return r.stdout.split(/\r?\n/)[0].trim();
  return null;
}

function winfspInstalled() {
  const roots = [
    "C:\\Program Files (x86)\\WinFsp",
    "C:\\Program Files\\WinFsp",
    process.env.ProgramFiles && path.join(process.env.ProgramFiles, "WinFsp"),
    process.env["ProgramFiles(x86)"] && path.join(process.env["ProgramFiles(x86)"], "WinFsp"),
  ].filter(Boolean);
  return roots.some((p) => fs.existsSync(p));
}

function startMount({ port, token, drive, cacheDir }) {
  if (process.platform === "win32" && !winfspInstalled())
    throw new Error("WinFsp is not installed. Run setup.bat (or: winget install WinFsp.WinFsp) and try again.");
  const rclone = findRclone();
  if (!rclone) throw new Error("rclone not found. Run setup.bat (or: winget install Rclone.Rclone), then open a NEW terminal.");
  if (process.platform === "win32" && !/^[A-Za-z]:$/.test(drive))
    throw new Error("Drive must be a single letter such as T:.");
  if (process.platform === "win32" && fs.existsSync(drive + "\\"))
    throw new Error(`Drive ${drive} is already in use. Change it with: node tgdrive.js set-drive Z:`);
  fs.mkdirSync(cacheDir, { recursive: true });
  const args = [
    "mount", ":webdav:", drive,
    "--webdav-url", `http://127.0.0.1:${port}`,
    "--webdav-vendor", "other",
    "--vfs-cache-mode", "writes", // writes are staged locally, then uploaded in one piece; reads stream on demand
    "--vfs-write-back", "3s",
    "--vfs-cache-max-size", "10G",
    "--vfs-cache-max-age", "2m", // plaintext copies staged on disk are dropped quickly after upload
    "--vfs-cache-poll-interval", "30s",
    "--cache-dir", cacheDir,
    "--dir-cache-time", "20s",
    "--attr-timeout", "10s",
    "--vfs-read-chunk-size", "32M",
    "--vfs-read-chunk-size-limit", "256M",
    "--buffer-size", "32M",
    "--volname", "Telegram Drive",
    "--log-level", "NOTICE",
  ];
  return spawn(rclone, args, { stdio: "inherit", windowsHide: true, env: { ...process.env, RCLONE_WEBDAV_BEARER_TOKEN: token } });
}

module.exports = { startMount };
