"use strict";
// Telegram backend: every file (or 1.9 GB part of it) is one document message in a private channel.
const fs = require("fs");
const fsp = fs.promises;
const os = require("os");
const path = require("path");
const bigInt = require("big-integer");
const { pipeline } = require("stream/promises");
const { TelegramClient, Api } = require("telegram");
const { StringSession } = require("telegram/sessions");
const { CustomFile } = require("telegram/client/uploads");
const { ask } = require("./util");

const BLOCK = 512 * 1024; // download granularity (Telegram requires 4KB-aligned, <=1MB requests)
const READAHEAD = 8; // blocks fetched beyond a request (4 MB)
const CHANNEL_TITLE = "MyTGDrive";
const DEFAULT_PART = Math.floor((1.9 * 1024 ** 3) / BLOCK) * BLOCK; // just under Telegram's 2 GB limit

async function loginInteractive() {
  console.log("Get api_id and api_hash from https://my.telegram.org -> API development tools");
  let apiId;
  for (;;) {
    apiId = parseInt((await ask("api_id (numbers only, e.g. 1234567): ")).replace(/\D/g, ""), 10);
    if (apiId > 0) break;
    console.log("That is not a number. Copy only the App api_id number from my.telegram.org.");
  }
  let apiHash;
  for (;;) {
    apiHash = (await ask("api_hash (32 letters/numbers): ")).replace(/[\s"']/g, "");
    if (/^[0-9a-f]{32}$/i.test(apiHash)) break;
    console.log("api_hash must be exactly 32 characters (0-9 and a-f). Copy it again from my.telegram.org.");
  }
  const client = new TelegramClient(new StringSession(""), apiId, apiHash, { connectionRetries: 5 });
  try { client.setLogLevel("error"); } catch {}
  await client.start({
    phoneNumber: () => ask("Phone (with country code, e.g. +91...): "),
    password: () => ask("2-step verification password (blank if none): ", true),
    phoneCode: () => ask("Code sent by Telegram: "),
    onError: (e) => console.error(e.message),
  });
  const session = client.session.save();
  await client.disconnect();
  return { apiId, apiHash, session };
}

async function getChannel(client) {
  for await (const d of client.iterDialogs({})) {
    if (d.isChannel && d.title === CHANNEL_TITLE) return d.entity;
  }
  const res = await client.invoke(
    new Api.channels.CreateChannel({ title: CHANNEL_TITLE, about: "tgdrive storage (private)", broadcast: true })
  );
  return res.chats[0];
}

async function connectFromConfig(cfg) {
  const client = new TelegramClient(new StringSession(cfg.session), cfg.apiId, cfg.apiHash, { connectionRetries: 10 });
  try { client.setLogLevel("error"); } catch {}
  await client.connect();
  if (!(await client.checkAuthorization())) throw new Error("Telegram session expired. Run: node tgdrive.js login");
  const channel = await getChannel(client);
  return { client, channel };
}

class TelegramStore {
  constructor(client, channel, opts = {}) {
    this.client = client;
    this.channel = channel;
    this.partSize = opts.partSize || DEFAULT_PART;
    if (this.partSize % BLOCK) throw new Error("part size must be a multiple of " + BLOCK);
    this.cacheMax = opts.cacheBytes || 128 * 1024 * 1024;
    this.cache = new Map();
    this.cacheBytes = 0;
    this.media = new Map();
    this.inflight = new Map();
  }

  // caption format: tgd|<path>|<partIndex>|<partCount>|<totalSize>|<encSaltHexOrEmpty>
  static parseCaption(c) {
    if (!c || !c.startsWith("tgd|")) return null;
    const f = c.split("|");
    if (f.length < 6) return null;
    const enc = f.pop();
    const size = Number(f.pop());
    const total = Number(f.pop());
    const i = Number(f.pop());
    f.shift();
    return { path: f.join("|"), i, total, size, enc: enc || null };
  }

  async putFile(srcPath, size, remotePath, encHex, onProgress) {
    const total = Math.ceil(size / this.partSize);
    const parts = [];
    for (let i = 0; i < total; i++) {
      const start = i * this.partSize;
      const end = Math.min(size, start + this.partSize) - 1;
      let src = srcPath;
      let tmp = null;
      if (total > 1) {
        tmp = path.join(os.tmpdir(), `tgd-part-${process.pid}-${Date.now()}-${i}`);
        await pipeline(fs.createReadStream(srcPath, { start, end }), fs.createWriteStream(tmp));
        src = tmp;
      }
      // Encrypted mode hides the file name from Telegram: caption path is "#", real names live in the encrypted index backup.
      const caption = `tgd|${encHex ? "#" : remotePath}|${i}|${total}|${size}|${encHex || ""}`;
      if (caption.length > 1000) throw new Error("Path too long for a Telegram caption (limit ~1000 chars).");
      const base = encHex ? encHex.slice(0, 16) + ".bin" : path.posix.basename(remotePath);
      try {
        const msg = await this.client.sendFile(this.channel, {
          file: new CustomFile(total > 1 ? `${base}.part${i}` : base, end - start + 1, src),
          forceDocument: true,
          caption,
          workers: 4,
          progressCallback: (p) => onProgress && onProgress((i + Number(p)) / total),
        });
        parts.push(msg.id);
      } finally {
        if (tmp) await fsp.rm(tmp, { force: true });
      }
    }
    return parts;
  }

  async deleteMessages(ids) {
    for (let i = 0; i < ids.length; i += 100) {
      await this.client.deleteMessages(this.channel, ids.slice(i, i + 100), { revoke: true });
    }
  }

  // Yields Buffers covering bytes [start, end] (inclusive) of the stored file.
  async *readRange(entry, start, end) {
    const P = this.partSize;
    for (let pi = Math.floor(start / P); pi <= Math.floor(end / P); pi++) {
      const pStart = pi * P;
      const pSize = Math.min(P, entry.size - pStart);
      const a = Math.max(start, pStart) - pStart;
      const b = Math.min(end, pStart + pSize - 1) - pStart;
      yield* this._readPart(entry.parts[pi], pSize, a, b);
    }
  }

  async *_readPart(id, pSize, a, b) {
    const first = Math.floor(a / BLOCK);
    const last = Math.floor(b / BLOCK);
    const maxBlk = Math.floor((pSize - 1) / BLOCK);
    for (let blk = first; blk <= last; blk++) {
      let buf = this._get(`${id}:${blk}`);
      if (!buf) {
        await this._fill(id, blk, Math.min(maxBlk, Math.max(last, blk + READAHEAD - 1)));
        buf = this._get(`${id}:${blk}`);
        if (!buf) throw new Error("short read from Telegram");
      }
      const s = blk === first ? a - blk * BLOCK : 0;
      const e = blk === last ? b - blk * BLOCK + 1 : buf.length;
      yield buf.subarray(s, e);
    }
  }

  async _media(id) {
    let m = this.media.get(id);
    if (!m) {
      const [msg] = await this.client.getMessages(this.channel, { ids: [id] });
      if (!msg || !msg.media) throw new Error(`Message ${id} is missing from the Telegram channel`);
      m = msg.media;
      this.media.set(id, m);
    }
    return m;
  }

  _fill(id, from, to) {
    const k = `${id}:${from}`;
    if (this.inflight.has(k)) return this.inflight.get(k);
    const p = (async () => {
      const media = await this._media(id);
      let blk = from;
      for await (const chunk of this.client.iterDownload({ file: media, offset: bigInt(from * BLOCK), requestSize: BLOCK })) {
        this._put(`${id}:${blk}`, Buffer.from(chunk));
        if (++blk > to) break;
      }
    })().finally(() => this.inflight.delete(k));
    this.inflight.set(k, p);
    return p;
  }

  _put(k, buf) {
    const old = this.cache.get(k);
    if (old) {
      this.cacheBytes -= old.length;
      this.cache.delete(k);
    }
    this.cache.set(k, buf);
    this.cacheBytes += buf.length;
    while (this.cacheBytes > this.cacheMax) {
      const [fk, fv] = this.cache.entries().next().value;
      this.cache.delete(fk);
      this.cacheBytes -= fv.length;
    }
  }
  _get(k) {
    const b = this.cache.get(k);
    if (b) {
      this.cache.delete(k);
      this.cache.set(k, b);
    }
    return b;
  }

  async putRaw(srcPath, size, name, caption) {
    const msg = await this.client.sendFile(this.channel, { file: new CustomFile(name, size, srcPath), forceDocument: true, caption });
    return msg.id;
  }

  async findIndexBackup() {
    for await (const m of this.client.iterMessages(this.channel, { limit: 1000000 })) {
      if (!m.media || !(m.message || "").startsWith("tgd-index|")) continue;
      const f = m.message.split("|");
      const buffer = await this.client.downloadMedia(m, {});
      return { id: m.id, salt: f[1] || null, buffer: Buffer.from(buffer) };
    }
    return null;
  }

  // Rebuild the file list from the captions in the channel (new PC / lost index).
  async scan() {
    const groups = new Map();
    const allIds = new Set();
    for await (const m of this.client.iterMessages(this.channel, { limit: 1000000 })) {
      const c = TelegramStore.parseCaption(m.message);
      if (!c || !m.media) continue;
      allIds.add(m.id);
      if (c.path === "#") continue; // hidden name: only the index backup knows it
      const key = `${c.path}|${c.size}|${c.enc || ""}`;
      let g = groups.get(key);
      if (!g) groups.set(key, (g = { ...c, parts: [], maxId: 0, date: 0 }));
      g.parts[c.i] = m.id;
      g.maxId = Math.max(g.maxId, m.id);
      g.date = Math.max(g.date, (m.date || 0) * 1000);
    }
    const best = new Map();
    const incomplete = [];
    for (const g of groups.values()) {
      let ok = g.parts.length === g.total;
      for (let i = 0; ok && i < g.total; i++) if (!g.parts[i]) ok = false;
      if (!ok) { incomplete.push(g.path); continue; }
      const cur = best.get(g.path);
      if (!cur || g.maxId > cur.maxId) best.set(g.path, g);
    }
    return { entries: [...best.values()], incomplete, allIds };
  }
}

module.exports = { TelegramStore, loginInteractive, connectFromConfig, BLOCK };
