"use strict";
// Keeps a copy of the index inside the Telegram channel (encrypted when encryption is on),
// so a new PC (or a lost index.json) can be restored with: node tgdrive.js rebuild
const fs = require("fs");
const fsp = fs.promises;
const path = require("path");
const crypto = require("crypto");
const { sealBlob, openBlob } = require("./crypto");

class IndexBackup {
  constructor({ store, index, password = null, spoolDir, log = () => {}, delayMs = 30000 }) {
    Object.assign(this, { store, index, password, spoolDir, log, delayMs });
    this.timer = null;
    this.running = null;
    this.rerun = false;
    index.onChange = () => this.schedule();
  }
  schedule(ms = this.delayMs) {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = null;
      this.run().catch((e) => this.log("index backup failed:", e.message));
    }, ms);
    if (this.timer.unref) this.timer.unref();
  }
  async run() {
    clearTimeout(this.timer);
    this.timer = null;
    if (this.running) {
      this.rerun = true;
      return this.running;
    }
    if (!this.index.dirty) return;
    const rev = this.index.rev;
    this.running = (async () => {
      let tmp = null;
      try {
        let data = Buffer.from(JSON.stringify({
          version: 2,
          entries: this.index.e,
          partSize: this.index.meta.partSize,
        }));
        let salt = "";
        if (this.password) {
          const sb = sealBlob(this.password, data);
          data = sb.data;
          salt = sb.salt;
        }
        await fsp.mkdir(this.spoolDir, { recursive: true });
        tmp = path.join(this.spoolDir, `idx-${Date.now()}-${crypto.randomBytes(6).toString("hex")}`);
        await fsp.writeFile(tmp, data, { mode: 0o600 });
        const id = await this.store.putRaw(tmp, data.length, "tgdrive-index.bin", `tgd-index|${salt}|${Date.now()}`);
        const old = this.index.meta.backupId;
        this.index.setMeta("backupId", id);
        if (old) await this.store.deleteMessages([old]).catch(() => {});
        // Changes made while the upload was in flight must not be marked clean.
        if (this.index.rev === rev) this.index.dirty = false;
        else this.schedule();
        this.log("index backed up to Telegram");
      } catch (e) {
        // Leave dirty set and retry after the normal debounce delay.
        this.index.dirty = true;
        this.schedule();
        throw e;
      } finally {
        if (tmp) await fsp.rm(tmp, { force: true }).catch(() => {});
      }
    })().finally(() => {
      this.running = null;
      if (this.rerun) {
        this.rerun = false;
        if (this.index.dirty) this.schedule(0);
      }
    });
    return this.running;
  }
}

// Restore: index backup first (real names/folders), then any files found by caption that it doesn't know.
async function restoreIndex(store, index, password, log = () => {}) {
  const { entries, allIds, incomplete } = await store.scan();
  if (incomplete && incomplete.length) {
    log(`Skipped ${incomplete.length} incomplete or ambiguous upload group(s) found in captions.`);
  }
  const bk = await store.findIndexBackup();
  let n = 0;
  if (bk) {
    let buf = bk.buffer;
    if (bk.salt) {
      if (!password) throw new Error("The index backup is encrypted: password needed.");
      buf = openBlob(password, bk.salt, buf);
    }
    let snap;
    try {
      snap = JSON.parse(buf.toString("utf8"));
    } catch {
      throw new Error("The index backup is corrupt (invalid JSON)");
    }
    if (!snap || typeof snap !== "object" || !snap.entries || typeof snap.entries !== "object") {
      throw new Error("The index backup has an invalid format");
    }
    if (snap.partSize !== undefined) {
      if (!Number.isSafeInteger(snap.partSize) || snap.partSize <= 0) {
        throw new Error("The index backup has an invalid part size");
      }
      if (snap.partSize !== store.partSize) {
        throw new Error(
          `The index backup was written with part size ${snap.partSize}, but this run uses ${store.partSize}. ` +
            `Set TGD_PART_SIZE=${snap.partSize} and run rebuild again.`
        );
      }
      index.setMeta("partSize", snap.partSize);
    }
    for (const [rawPath, v] of Object.entries(snap.entries)) {
      let p;
      try { p = index.norm(rawPath); } catch { continue; }
      if (p !== rawPath || p === "/") continue;
      if (!v || typeof v !== "object") continue;
      if (v.type === "dir") {
        if (!index.e[p]) index.e[p] = { type: "dir", mtime: Number(v.mtime) || Date.now() };
        index.ensureDirs(p);
      } else if (
        v.type === "file" &&
        Number.isSafeInteger(v.size) && v.size >= 0 &&
        (v.enc === undefined || v.enc === null || (typeof v.enc === "string" && /^[0-9a-f]{32}$/.test(v.enc))) &&
        Array.isArray(v.parts) && v.parts.every((id) => Number.isSafeInteger(id) && id > 0 && allIds.has(id)) &&
        (!v.enc || (Number.isSafeInteger(v.ssize) && v.ssize >= 0))
      ) {
        index.e[p] = v;
        index.ensureDirs(index.parent(p));
        n++;
      }
    }
    index.setMeta("backupId", bk.id);
  }
  index.invalidate();
  const used = index.partsInUse();
  for (const g of entries) {
    if (g.parts.some((id) => used.has(id))) continue;
    if (!Number.isSafeInteger(g.size) || g.size < 0 || !Array.isArray(g.parts) || !g.parts.length) continue;
    if (!g.path.startsWith("/") || g.path === "/") continue;
    // Without the index backup there is no trustworthy plaintext name/size for
    // encrypted uploads, and legacy captions may hold the stored size instead.
    if (g.enc) continue;
    const p = index.norm(g.path);
    if (index.isDir(p)) continue;
    index.ensureDirs(index.parent(p));
    index.setFile(p, { size: g.size, ssize: g.size, parts: g.parts, enc: null, mtime: g.date || Date.now() });
    n++;
  }
  index.save();
  return n;
}

module.exports = { IndexBackup, restoreIndex };
