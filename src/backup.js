"use strict";
// Keeps a copy of the index inside the Telegram channel (encrypted when encryption is on),
// so a new PC (or a lost index.json) can be restored with: node tgdrive.js rebuild
const fs = require("fs");
const fsp = fs.promises;
const path = require("path");
const { sealBlob, openBlob } = require("./crypto");

class IndexBackup {
  constructor({ store, index, password = null, spoolDir, log = () => {}, delayMs = 30000 }) {
    Object.assign(this, { store, index, password, spoolDir, log, delayMs });
    this.timer = null;
    this.running = null;
    index.onChange = () => this.schedule();
  }
  schedule() {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.run().catch((e) => this.log("index backup failed:", e.message)), this.delayMs);
  }
  async run() {
    clearTimeout(this.timer);
    if (this.running) return this.running;
    if (!this.index.dirty) return;
    this.running = (async () => {
      this.index.dirty = false;
      let data = Buffer.from(JSON.stringify({ version: 2, entries: this.index.e }));
      let salt = "";
      if (this.password) {
        const sb = sealBlob(this.password, data);
        data = sb.data;
        salt = sb.salt;
      }
      const tmp = path.join(this.spoolDir, `idx-${Date.now()}`);
      await fsp.writeFile(tmp, data);
      try {
        const id = await this.store.putRaw(tmp, data.length, "tgdrive-index.bin", `tgd-index|${salt}|${Date.now()}`);
        const old = this.index.meta.backupId;
        this.index.setMeta("backupId", id);
        if (old) await this.store.deleteMessages([old]).catch(() => {});
        this.log("index backed up to Telegram");
      } catch (e) {
        this.index.dirty = true;
        throw e;
      } finally {
        await fsp.rm(tmp, { force: true });
      }
    })().finally(() => (this.running = null));
    return this.running;
  }
}

// Restore: index backup first (real names/folders), then any files found by caption that it doesn't know.
async function restoreIndex(store, index, password) {
  const { entries, allIds } = await store.scan();
  const bk = await store.findIndexBackup();
  let n = 0;
  if (bk) {
    let buf = bk.buffer;
    if (bk.salt) {
      if (!password) throw new Error("The index backup is encrypted: password needed.");
      buf = openBlob(password, bk.salt, buf);
    }
    const snap = JSON.parse(buf.toString("utf8"));
    for (const [p, v] of Object.entries(snap.entries || {})) {
      if (v.type === "dir") { if (!index.e[p]) index.e[p] = v; }
      else if ((v.parts || []).every((id) => allIds.has(id))) { index.e[p] = v; n++; }
    }
    index.setMeta("backupId", bk.id);
  }
  const used = index.partsInUse();
  for (const g of entries) {
    if (g.parts.some((id) => used.has(id))) continue;
    const p = index.norm(g.path);
    index.ensureDirs(index.parent(p));
    index.setFile(p, { size: g.size, parts: g.parts, enc: g.enc, mtime: g.date || Date.now() });
    n++;
  }
  index.save();
  return n;
}

module.exports = { IndexBackup, restoreIndex };
