"use strict";
// The index: path -> { type: "dir" } | { type: "file", size, parts: [messageIds], enc, mtime }
// Telegram holds the bytes; this holds the folder structure.
const { readJson, writeJson } = require("./util");
const fsp = require("fs").promises;

function norm(p) {
  const parts = [];
  for (const s of String(p).split(/[\\/]+/)) {
    if (!s || s === ".") continue;
    if (s === "..") throw new Error("bad path");
    parts.push(s);
  }
  return "/" + parts.join("/");
}

class IndexStore {
  constructor(file) {
    this.file = file;
    this.e = {};
    this._t = null;
    this._w = Promise.resolve();
    this.norm = norm;
    this.meta = {};
    this.dirty = false;
    this.onChange = null;
  }

  async load() {
    const raw = await readJson(this.file, null);
    if (!raw) return;
    if (raw.version === 2) {
      this.e = raw.entries || {};
      this.meta = raw.meta || {};
    } else {
      await fsp.rename(this.file, this.file + ".stage1.bak").catch(() => {});
      console.log("Old-format index moved to index.json.stage1.bak. Run 'node tgdrive.js rebuild' to restore from Telegram.");
    }
  }

  get(p) {
    p = norm(p);
    if (p === "/") return { type: "dir", mtime: 0 };
    return this.e[p] || null;
  }
  isDir(p) {
    const e = this.get(p);
    return !!e && e.type === "dir";
  }
  parent(p) {
    p = norm(p);
    const i = p.lastIndexOf("/");
    return i <= 0 ? "/" : p.slice(0, i);
  }
  list(dir) {
    dir = norm(dir);
    const pre = dir === "/" ? "/" : dir + "/";
    const out = [];
    for (const k of Object.keys(this.e)) if (k.startsWith(pre) && !k.slice(pre.length).includes("/")) out.push([k, this.e[k]]);
    return out;
  }
  subtree(p) {
    const pre = p + "/";
    return Object.keys(this.e).filter((k) => k === p || k.startsWith(pre));
  }
  mkdir(p) {
    this.e[norm(p)] = { type: "dir", mtime: Date.now() };
    this._changed();
  }
  ensureDirs(p) {
    const segs = norm(p).split("/").filter(Boolean);
    let cur = "";
    for (const s of segs) {
      cur += "/" + s;
      if (!this.e[cur]) this.e[cur] = { type: "dir", mtime: Date.now() };
    }
    this._changed();
  }
  setFile(p, meta) {
    this.e[norm(p)] = { type: "file", ...meta };
    this._changed();
  }
  removeTree(p) {
    p = norm(p);
    const removed = [];
    for (const k of this.subtree(p)) {
      removed.push(this.e[k]);
      delete this.e[k];
    }
    this._changed();
    return removed;
  }
  move(src, dst) {
    src = norm(src);
    dst = norm(dst);
    const moves = this.subtree(src).map((k) => [k, dst + k.slice(src.length)]);
    const vals = moves.map(([k]) => this.e[k]);
    for (const [k] of moves) delete this.e[k];
    moves.forEach(([, n], i) => (this.e[n] = vals[i]));
    this._changed();
  }
  copy(src, dst) {
    src = norm(src);
    dst = norm(dst);
    for (const k of this.subtree(src)) {
      const v = this.e[k];
      this.e[dst + k.slice(src.length)] = { ...v, parts: v.parts ? [...v.parts] : undefined };
    }
    this._changed();
  }
  partsInUse() {
    const s = new Set();
    for (const v of Object.values(this.e)) for (const id of v.parts || []) s.add(id);
    return s;
  }

  _changed() {
    this.dirty = true;
    this.save();
    if (this.onChange) this.onChange();
  }
  setMeta(k, v) {
    this.meta[k] = v;
    this.save();
  }
  save() {
    clearTimeout(this._t);
    this._t = setTimeout(() => this.flush().catch((e) => console.error("index save failed:", e.message)), 400);
  }
  flush() {
    clearTimeout(this._t);
    this._w = this._w.catch(() => {}).then(() => writeJson(this.file, { version: 2, entries: this.e, meta: this.meta }));
    return this._w;
  }
}

module.exports = { IndexStore, norm };
