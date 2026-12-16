"use strict";
// Telegram backend: every file (or 1.9 GB part of it) is one document message in a private channel.
const fs = require("fs");
const fsp = fs.promises;
const os = require("os");
const path = require("path");
const crypto = require("crypto");
const bigInt = require("big-integer");
const { pipeline } = require("stream/promises");
const { TelegramClient, Api, utils } = require("telegram");
const { StringSession } = require("telegram/sessions");
const { CustomFile } = require("telegram/client/uploads");
const { ask } = require("./util");

const BLOCK = 512 * 1024; // download granularity (Telegram requires 4KB-aligned, <=1MB requests)
const READAHEAD = 8; // blocks fetched beyond a request (4 MB)
const CHANNEL_TITLE = "MyTGDrive";
const DEFAULT_PART = Math.floor((1.9 * 1024 ** 3) / BLOCK) * BLOCK; // just under Telegram's 2 GB limit

// A stalled Telegram connection must fail the read instead of leaving a
// WebDAV request (and therefore Explorer) waiting forever. These bounds are
// deliberately generous: normal reads return in well under a second.
const READ_TIMEOUT_MS = 60000; // no new block for this long => give up
const META_TIMEOUT_MS = 20000; // message lookup (media metadata) timeout
const DELETE_TIMEOUT_MS = 60000;

function withTimeout(p, ms, message) {
  let timer = null;
  return Promise.race([
    p,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(message)), ms);
      if (timer.unref) timer.unref();
    }),
  ]).finally(() => { if (timer) clearTimeout(timer); });
}

// Iterator step with an idle timeout. The abandoned iterator is closed by the
// caller without waiting: a dead socket may never answer return().
function nextWithTimeout(iter, ms, message) {
  let timer = null;
  return Promise.race([
    iter.next(),
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(message)), ms);
      if (timer.unref) timer.unref();
    }),
  ]).finally(() => { if (timer) clearTimeout(timer); });
}

const delay = (ms) => new Promise((r) => setTimeout(r, ms));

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
  try {
    await client.start({
      phoneNumber: () => ask("Phone (with country code, e.g. +91...): "),
      password: () => ask("2-step verification password (blank if none): ", true),
      phoneCode: () => ask("Code sent by Telegram: "),
      onError: (e) => console.error(e.message),
    });
    return { apiId, apiHash, session: client.session.save() };
  } finally {
    await client.disconnect().catch(() => {});
  }
}

function channelPeerId(channel) {
  return String(utils.getPeerId(channel));
}

async function getChannel(client, preferredId) {
  if (preferredId) {
    const raw = String(preferredId);
    // Older versions stored the raw (positive) channel id. Try the marked
    // -100... form as well so upgrading never creates a new empty channel.
    const candidates = /^\d+$/.test(raw) ? [raw, `-100${raw}`] : [raw];
    for (const id of candidates) {
      try {
        const entity = await client.getEntity(id);
        // The saved id is authoritative; accept megagroups too so an existing
        // storage channel is never replaced by a newly created empty one.
        if (entity && entity.className === "Channel" && (entity.broadcast || entity.megagroup)) return entity;
      } catch {
        // Try the next form, then fall back to the title lookup.
      }
    }
  }
  // Prefer a broadcast channel we created, not any channel merely named MyTGDrive.
  let fallback = null;
  for await (const d of client.iterDialogs({})) {
    if (!d.isChannel || d.title !== CHANNEL_TITLE) continue;
    if (d.entity && d.entity.broadcast) return d.entity;
    fallback = fallback || d.entity;
  }
  if (fallback) return fallback;
  if (preferredId) {
    throw new Error(
      `The saved Telegram channel (${preferredId}) could not be found. If you deleted or renamed it, ` +
        "rename it back to MyTGDrive and run `node tgdrive.js login` again."
    );
  }
  const res = await client.invoke(
    new Api.channels.CreateChannel({ title: CHANNEL_TITLE, about: "tgdrive storage (private)", broadcast: true })
  );
  return res.chats[0];
}

async function connectFromConfig(cfg) {
  const client = new TelegramClient(new StringSession(cfg.session), cfg.apiId, cfg.apiHash, { connectionRetries: 10 });
  try { client.setLogLevel("error"); } catch {}
  try {
    await withTimeout(client.connect(), 60000, "Telegram connect timed out");
    if (!(await withTimeout(client.checkAuthorization(), 30000, "Telegram authorization check timed out"))) {
      throw new Error("Telegram session expired. Run: node tgdrive.js login");
    }
    const channel = await withTimeout(getChannel(client, cfg.channelId), 60000, "Telegram channel lookup timed out");
    return { client, channel };
  } catch (e) {
    await client.disconnect().catch(() => {});
    throw e;
  }
}

class TelegramStore {
  constructor(client, channel, opts = {}) {
    this.client = client;
    this.channel = channel;
    this.partSize = opts.partSize || DEFAULT_PART;
    if (!Number.isSafeInteger(this.partSize) || this.partSize <= 0 || this.partSize % BLOCK) {
      throw new Error("part size must be a positive multiple of " + BLOCK);
    }
    if (this.partSize > 2 * 1024 ** 3) throw new Error("part size must not exceed 2 GiB");
    this.cacheMax = opts.cacheBytes || 128 * 1024 * 1024;
    this.cache = new Map();
    this.cacheBytes = 0;
    this.media = new Map();
    this.mediaMax = opts.mediaEntries || 1024;
    this.inflight = new Map();
    this.readTimeoutMs = opts.readTimeoutMs || READ_TIMEOUT_MS;
    this.metaTimeoutMs = opts.metaTimeoutMs || META_TIMEOUT_MS;
  }

  // New format: tgd2|<uploadId>|<path>|<partIndex>|<partCount>|<totalSize>|<encSaltHexOrEmpty>
  // Old format (still readable): tgd|<path>|<partIndex>|<partCount>|<totalSize>|<encSaltHexOrEmpty>
  static parseCaption(c) {
    if (!c) return null;
    if (c.startsWith("tgd2|")) {
      const f = c.split("|");
      if (f.length < 7) return null;
      const enc = f.pop();
      const size = Number(f.pop());
      const total = Number(f.pop());
      const i = Number(f.pop());
      f.shift();
      const upload = f.shift();
      if (!upload) return null;
      return { path: f.join("|"), i, total, size, enc: enc || null, upload };
    }
    if (!c.startsWith("tgd|")) return null;
    const f = c.split("|");
    if (f.length < 6) return null;
    const enc = f.pop();
    const size = Number(f.pop());
    const total = Number(f.pop());
    const i = Number(f.pop());
    f.shift();
    return { path: f.join("|"), i, total, size, enc: enc || null, upload: null };
  }

  async putFile(srcPath, size, remotePath, encHex, onProgress) {
    const total = Math.ceil(size / this.partSize);
    const upload = crypto.randomBytes(8).toString("hex");
    const parts = [];
    try {
      for (let i = 0; i < total; i++) {
        const start = i * this.partSize;
        const end = Math.min(size, start + this.partSize) - 1;
        let src = srcPath;
        let tmp = null;
        try {
          if (total > 1) {
            tmp = path.join(os.tmpdir(), `tgd-part-${process.pid}-${Date.now()}-${crypto.randomBytes(6).toString("hex")}-${i}`);
            await pipeline(fs.createReadStream(srcPath, { start, end }), fs.createWriteStream(tmp));
            src = tmp;
          }
          // Encrypted mode hides the file name from Telegram: caption path is "#", real names live in the encrypted index backup.
          const caption = `tgd2|${upload}|${encHex ? "#" : remotePath}|${i}|${total}|${size}|${encHex || ""}`;
          if (caption.length > 1000) throw new Error("Path too long for a Telegram caption (limit ~1000 chars).");
          const base = encHex ? encHex.slice(0, 16) + ".bin" : path.posix.basename(remotePath);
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
    } catch (e) {
      // Do not leave a half file in the channel after a failed part.
      if (parts.length) await this.deleteMessages(parts).catch(() => {});
      throw e;
    }
    return parts;
  }

  async deleteMessages(ids) {
    const list = [...new Set(ids)];
    for (let i = 0; i < list.length; i += 100) {
      const batch = list.slice(i, i + 100);
      for (let attempt = 0; ; attempt++) {
        try {
          await withTimeout(
            this.client.deleteMessages(this.channel, batch, { revoke: true }),
            DELETE_TIMEOUT_MS,
            "Telegram delete timed out"
          );
          break;
        } catch (e) {
          if (attempt >= 2) throw e;
          await delay(500 * (attempt + 1));
        }
      }
    }
  }

  // Yields Buffers covering bytes [start, end] (inclusive) of the stored file.
  async *readRange(entry, start, end, { signal } = {}) {
    const P = this.partSize;
    const needed = Math.floor(end / P) + 1;
    if (!Array.isArray(entry.parts) || entry.parts.slice(0, needed).some((id) => id === undefined)) {
      throw new Error("Index is missing one or more file parts");
    }
    for (let pi = Math.floor(start / P); pi <= Math.floor(end / P); pi++) {
      if (signal && signal.aborted) return;
      const pStart = pi * P;
      const pSize = Math.min(P, entry.size - pStart);
      const a = Math.max(start, pStart) - pStart;
      const b = Math.min(end, pStart + pSize - 1) - pStart;
      yield* this._readPart(entry.parts[pi], pSize, a, b, signal);
    }
  }

  async *_readPart(id, pSize, a, b, signal) {
    const first = Math.floor(a / BLOCK);
    const last = Math.floor(b / BLOCK);
    const maxBlk = Math.floor((pSize - 1) / BLOCK);
    for (let blk = first; blk <= last; blk++) {
      if (signal && signal.aborted) return;
      let buf = this._get(`${id}:${blk}`);
      if (!buf) {
        await this._fill(id, blk, Math.min(maxBlk, Math.max(last, blk + READAHEAD - 1)));
        if (signal && signal.aborted) return;
        buf = this._get(`${id}:${blk}`);
        if (!buf) throw new Error("short read from Telegram");
      }
      const expected = Math.min(BLOCK, pSize - blk * BLOCK);
      if (buf.length < expected) throw new Error("short read from Telegram");
      const s = blk === first ? a - blk * BLOCK : 0;
      const e = blk === last ? b - blk * BLOCK + 1 : buf.length;
      yield buf.subarray(s, e);
    }
  }

  async _media(id) {
    let m = this.media.get(id);
    if (m) {
      this.media.delete(id);
      this.media.set(id, m);
      return m;
    }
    let msg;
    for (let attempt = 0; ; attempt++) {
      try {
        [msg] = await withTimeout(
          this.client.getMessages(this.channel, { ids: [id] }),
          this.metaTimeoutMs,
          `Telegram message lookup timed out (message ${id})`
        );
        break;
      } catch (e) {
        if (attempt >= 2) throw e;
        await delay(500 * (attempt + 1));
      }
    }
    if (!msg || !msg.media) throw new Error(`Message ${id} is missing from the Telegram channel`);
    m = msg.media;
    this.media.set(id, m);
    while (this.media.size > this.mediaMax) this.media.delete(this.media.keys().next().value);
    return m;
  }

  _fill(id, from, to) {
    const k = `${id}:${from}`;
    if (this.inflight.has(k)) return this.inflight.get(k);
    const p = (async () => {
      const media = await this._media(id);
      const source = this.client.iterDownload({ file: media, offset: bigInt(from * BLOCK), requestSize: BLOCK });
      // GramJS returns an AsyncIterable (RequestIter), not an iterator.
      const iter = source[Symbol.asyncIterator] ? source[Symbol.asyncIterator]() : source;
      try {
        let blk = from;
        for (;;) {
          const step = await nextWithTimeout(
            iter,
            this.readTimeoutMs,
            `Telegram download stalled (message ${id})`
          );
          if (step.done) break;
          this._put(`${id}:${blk}`, Buffer.from(step.value));
          if (++blk > to) break;
        }
      } finally {
        // Fire-and-forget: closing an iterator on a dead connection can hang,
        // and the WebDAV request must not wait for it.
        try { if (iter.return) Promise.resolve(iter.return()).catch(() => {}); } catch {}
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
      if (!buffer) continue;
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
      if (!Number.isSafeInteger(c.i) || !Number.isSafeInteger(c.total) || c.i < 0 || c.total < 0 || c.i >= c.total) continue;
      if (!Number.isSafeInteger(c.size) || c.size < 0 || c.total > 100000) continue;
      allIds.add(m.id);
      if (c.path === "#") continue; // hidden name: only the index backup knows it
      if (!c.path.startsWith("/") || c.path === "/") continue;
      // New uploads carry a unique id, so versions can never be mixed. For old
      // captions keep one newest message per part index.
      const key = c.upload ? `u:${c.upload}` : `l:${c.path}|${c.size}|${c.enc || ""}|${c.total}`;
      let g = groups.get(key);
      if (!g) groups.set(key, (g = { ...c, parts: [], maxId: 0, date: 0 }));
      if (!g.parts[c.i] || m.id > g.parts[c.i]) g.parts[c.i] = m.id;
      g.maxId = Math.max(g.maxId, m.id);
      g.date = Math.max(g.date, (m.date || 0) * 1000);
    }
    const best = new Map();
    const incomplete = [];
    for (const g of groups.values()) {
      let ok = g.parts.length === g.total;
      for (let i = 0; ok && i < g.total; i++) if (!g.parts[i]) ok = false;
      // Old captions have no upload id. A real upload posts its parts in
      // order, so a mixture of two versions shows decreasing message ids.
      if (ok && !g.upload) {
        for (let i = 1; i < g.total; i++) if (!(g.parts[i] > g.parts[i - 1])) { ok = false; break; }
      }
      if (!ok) { incomplete.push(g.path); continue; }
      const cur = best.get(g.path);
      if (!cur || g.maxId > cur.maxId) best.set(g.path, g);
    }
    return { entries: [...best.values()], incomplete, allIds };
  }
}

module.exports = { TelegramStore, loginInteractive, connectFromConfig, channelPeerId, BLOCK, DEFAULT_PART };
