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
    if (s.includes("\0") || /[\x00-\x1f\x7f]/.test(s)) throw new Error("bad path");
    parts.push(s);
  }
  return "/" + parts.join("/");
}

const isSaltHex = (s) => typeof s === "string" && /^[0-9a-f]{32}$/.test(s);

function validateIndex(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("Index is not an object");
  if (raw.version !== 2) return false;
  if (!raw.entries || typeof raw.entries !== "object" || Array.isArray(raw.entries)) throw new Error("Index entries are invalid");
  if (raw.meta !== undefined && (typeof raw.meta !== "object" || Array.isArray(raw.meta))) throw new Error("Index metadata is invalid");
  for (const [p, v] of Object.entries(raw.entries)) {
    let n;
    try { n = norm(p); } catch { throw new Error(`Index contains an invalid path: ${JSON.stringify(p)}`); }
    if (n !== p) throw new Error(`Index contains a non-normalized path: ${JSON.stringify(p)}`);
    if (p === "/") throw new Error("Index must not contain an entry for the root");
    if (!v || typeof v !== "object" || (v.type !== "dir" && v.type !== "file")) {
      throw new Error(`Index entry is invalid: ${JSON.stringify(p)}`);
    }
    if (v.type === "file") {
      if (!Number.isSafeInteger(v.size) || v.size < 0) throw new Error(`Index size is invalid: ${JSON.stringify(p)}`);
      if (v.enc !== undefined && v.enc !== null && !isSaltHex(v.enc)) {
        throw new Error(`Index encryption salt is invalid: ${JSON.stringify(p)}`);
      }
      if (v.enc && (!Number.isSafeInteger(v.ssize) || v.ssize < 0)) throw new Error(`Index encrypted size is invalid: ${JSON.stringify(p)}`);
      if (!Array.isArray(v.parts) || v.parts.some((id) => !Number.isSafeInteger(id) || id <= 0)) {
        throw new Error(`Index parts are invalid: ${JSON.stringify(p)}`);
      }
    }
  }
  return true;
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
    this.rev = 0;
    this.onChange = null;
    this._children = null;
    this._childrenRev = -1;
  }

  async load() {
    const raw = await readJson(this.file, undefined);
    if (raw === undefined) return;
    if (!validateIndex(raw)) {
      await fsp.rename(this.file, this.file + ".stage1.bak").catch(() => {});
      throw new Error("Old-format index moved to index.json.stage1.bak. Run 'node tgdrive.js rebuild' to restore from Telegram.");
    }
    this.e = raw.entries || {};
    this.meta = raw.meta || {};
    this._children = null;
    this._childrenRev = -1;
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
  _buildChildren() {
    const map = new Map();
    for (const k of Object.keys(this.e)) {
      const i = k.lastIndexOf("/");
      const parent = i <= 0 ? "/" : k.slice(0, i);
      let arr = map.get(parent);
      if (!arr) map.set(parent, (arr = []));
      arr.push([k, this.e[k]]);
    }
    this._children = map;
    this._childrenRev = this.rev;
  }
  list(dir) {
    dir = norm(dir);
    // A directory listing must not scan the whole index on every PROPFIND.
    if (!this._children || this._childrenRev !== this.rev) this._buildChildren();
    return this._children.get(dir) || [];
  }
  invalidate() {
    this._children = null;
    this._childrenRev = -1;
    this.rev++;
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
    let changed = false;
    for (const s of segs) {
      cur += "/" + s;
      if (!this.e[cur]) { this.e[cur] = { type: "dir", mtime: Date.now() }; changed = true; }
    }
    if (changed) this._changed();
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
  hasEncrypted() {
    return Object.values(this.e).some((v) => v.type === "file" && !!v.enc);
  }

  _changed() {
    this.dirty = true;
    this.rev++;
    this._children = null;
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
