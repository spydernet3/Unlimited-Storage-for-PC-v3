"use strict";
// Local WebDAV server (127.0.0.1 only, random port, random bearer token).
// rclone + WinFsp turn it into a Windows drive letter.
const http = require("http");
const fs = require("fs");
const fsp = fs.promises;
const path = require("path");
const crypto = require("crypto");
const { pipeline } = require("stream/promises");
const { deriveKeyAsync, ChunkEncrypt, storedRange, openRange } = require("./crypto");

const MIME = {
  mp4: "video/mp4", mkv: "video/x-matroska", webm: "video/webm", mov: "video/quicktime", avi: "video/x-msvideo",
  mp3: "audio/mpeg", flac: "audio/flac", wav: "audio/wav", m4a: "audio/mp4", ogg: "audio/ogg",
  jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", gif: "image/gif", webp: "image/webp",
  pdf: "application/pdf", txt: "text/plain", json: "application/json", zip: "application/zip",
};
const xml = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&apos;" }[c]));
const hrefOf = (p, dir) => (p === "/" ? "/" : p.split("/").map(encodeURIComponent).join("/") + (dir ? "/" : ""));
const mimeOf = (p) => MIME[path.extname(p).slice(1).toLowerCase()] || "application/octet-stream";

function parseRange(h, size) {
  const m = /^bytes=(\d*)-(\d*)$/.exec(h || "");
  if (!m || (m[1] === "" && m[2] === "")) return null;
  const num = (s) => (s === "" ? null : Number(s));
  const a = num(m[1]);
  const b = num(m[2]);
  if ((a !== null && (!Number.isSafeInteger(a) || a < 0)) || (b !== null && (!Number.isSafeInteger(b) || b < 0))) {
    return "unsat";
  }
  let start, end;
  if (a === null) {
    start = Math.max(0, size - b);
    end = size - 1;
  } else {
    start = a;
    end = b === null ? size - 1 : Math.min(b, size - 1);
  }
  if (start > end || start >= size) return "unsat";
  return { start, end };
}

const KEY_CACHE_MAX = 256;
const DRAIN_TIMEOUT_MS = 120000;

function createWebDav({ index, store, spoolDir, password = null, encryptNew = true, log = () => {} }) {
  const token = crypto.randomBytes(24).toString("hex");
  const keys = new Map();
  const keyFor = async (hex) => {
    let k = keys.get(hex);
    if (k) {
      keys.delete(hex);
      keys.set(hex, k);
      return k;
    }
    if (!password) throw new Error("Encryption password required for this file");
    k = await deriveKeyAsync(password, Buffer.from(hex, "hex"));
    keys.set(hex, k);
    while (keys.size > KEY_CACHE_MAX) keys.delete(keys.keys().next().value);
    return k;
  };
  const logSafe = (...a) =>
    log(...a.map((x) => String(x).replace(/[\x00-\x1f\x7f]/g, (c) => (c === "\n" ? "\\n" : "?"))));
  fs.mkdirSync(spoolDir, { recursive: true });
  for (const f of fs.readdirSync(spoolDir)) {
    if (f.startsWith("up-") || f.startsWith("idx-")) fs.rmSync(path.join(spoolDir, f), { force: true });
  }

  // All index mutations are serialized. Without this, two concurrent PUTs can
  // both read the same old entry and leave the loser's Telegram messages orphaned.
  let mutation = Promise.resolve();
  const mutate = (fn) => {
    const p = mutation.then(fn, fn);
    mutation = p.catch(() => {});
    return p;
  };

  const send = (res, status, headers = {}, body = "") => {
    res.writeHead(status, { "Content-Length": Buffer.byteLength(body), ...headers });
    res.end(body);
  };

  function respEntry(p, e) {
    const dir = e.type === "dir";
    const mt = new Date(Number.isFinite(Number(e.mtime)) ? Number(e.mtime) : Date.now());
    const size = Number.isFinite(Number(e.size)) ? Number(e.size) : 0;
    return (
      `<D:response><D:href>${xml(hrefOf(p, dir))}</D:href><D:propstat><D:prop>` +
      `<D:displayname>${xml(p === "/" ? "" : path.posix.basename(p))}</D:displayname>` +
      `<D:getlastmodified>${mt.toUTCString()}</D:getlastmodified><D:creationdate>${mt.toISOString()}</D:creationdate>` +
      (dir
        ? "<D:resourcetype><D:collection/></D:resourcetype>"
        : `<D:resourcetype/><D:getcontentlength>${xml(size)}</D:getcontentlength><D:getcontenttype>${mimeOf(p)}</D:getcontenttype><D:getetag>"${xml(size)}-${xml(mt.getTime())}"</D:getetag>`) +
      `</D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>`
    );
  }

  // Telegram deletions are queued and run in the background. Index changes
  // must never wait for a slow or flood-limited Telegram API: that is what
  // made Explorer appear to freeze on delete, overwrite, or folder moves.
  const deleteQueue = [];
  let deleteRunner = null;
  function queueDelete(ids) {
    if (!ids.length) return;
    // A plain loop avoids the argument-count limit of push(...ids) when a
    // whole folder with a huge number of parts is deleted.
    for (const id of ids) deleteQueue.push(id);
    if (deleteRunner) return;
    deleteRunner = (async () => {
      while (deleteQueue.length) {
        const batch = deleteQueue.splice(0, 100);
        await store.deleteMessages(batch).catch((e) => logSafe("delete from Telegram failed:", e.message));
      }
    })().finally(() => { deleteRunner = null; });
  }
  async function drainDeletes() {
    while (deleteRunner) await deleteRunner.catch(() => {});
  }

  function release(removed) {
    const ids = removed.flatMap((e) => e.parts || []);
    if (!ids.length) return;
    const used = index.partsInUse();
    const del = [...new Set(ids)].filter((id) => !used.has(id));
    if (del.length) queueDelete(del);
  }

  // Remove the index entry first and delete the Telegram messages afterwards.
  // If the cleanup fails, only orphaned messages remain (a leak), never a file
  // entry that points at already-deleted data.
  function deleteTree(p) {
    const keys = index.subtree(p);
    const keySet = new Set(keys);
    const ids = new Set();
    for (const k of keys) for (const id of index.e[k].parts || []) ids.add(id);
    const usedElsewhere = new Set();
    for (const [k, v] of Object.entries(index.e)) {
      if (keySet.has(k)) continue;
      for (const id of v.parts || []) usedElsewhere.add(id);
    }
    const del = [...ids].filter((id) => !usedElsewhere.has(id));
    index.removeTree(p);
    if (del.length) queueDelete(del);
  }

  async function handlePut(req, res, p) {
    if (!index.isDir(index.parent(p))) { req.resume(); return send(res, 409); }
    if (index.isDir(p)) { req.resume(); return send(res, 405); }
    const tmp = path.join(spoolDir, `up-${crypto.randomBytes(12).toString("hex")}`);
    try {
      let size, ssize, encHex = null;
      if (password && encryptNew) {
        // encrypt while receiving: plaintext is never written to our spool file
        const salt = crypto.randomBytes(16);
        encHex = salt.toString("hex");
        const enc = new ChunkEncrypt(await deriveKeyAsync(password, salt));
        await pipeline(req, enc, fs.createWriteStream(tmp));
        size = enc.plainBytes;
        ssize = (await fsp.stat(tmp)).size;
      } else {
        await pipeline(req, fs.createWriteStream(tmp));
        size = ssize = (await fsp.stat(tmp)).size;
      }
      const cl = req.headers["content-length"];
      if (cl !== undefined && Number(cl) !== size) return send(res, 400);
      logSafe(`upload ${p} (${size} bytes)`);
      const parts = size === 0 ? [] : await store.putFile(tmp, ssize, p, size === 0 ? null : encHex);
      const status = await mutate(async () => {
        // Re-check after the long upload: the parent may have been removed.
        if (!index.isDir(index.parent(p))) return 409;
        if (index.isDir(p)) return 405;
        const old = index.get(p);
        index.setFile(p, { size, ssize, parts, enc: size === 0 ? null : encHex, mtime: Date.now() });
        // New data is indexed first; a failed old-part cleanup only leaks
        // Telegram messages, it never loses the file that was just written.
        if (old && old.type === "file") release([old]);
        return old ? 204 : 201;
      });
      if (status >= 400 && parts.length) await store.deleteMessages(parts).catch(() => {});
      if (status < 400) logSafe(`stored ${p}`);
      send(res, status);
    } finally {
      await fsp.rm(tmp, { force: true });
    }
  }

  async function handleGet(req, res, p, headOnly) {
    const e = index.get(p);
    if (!e) return send(res, 404);
    if (e.type === "dir") return send(res, 405);
    const mtime = Number.isFinite(Number(e.mtime)) ? Number(e.mtime) : Date.now();
    const base = {
      "Accept-Ranges": "bytes",
      "Content-Type": mimeOf(p),
      "Last-Modified": new Date(mtime).toUTCString(),
      ETag: `"${e.size}-${mtime}"`,
    };
    const r = req.headers.range ? parseRange(req.headers.range, e.size) : null;
    if (r === "unsat") return send(res, 416, { "Content-Range": `bytes */${e.size}` });
    if (e.size === 0) return send(res, 200, base);
    const start = r ? r.start : 0;
    const end = r ? r.end : e.size - 1;
    const headers = { ...base, "Content-Length": end - start + 1 };
    if (r) headers["Content-Range"] = `bytes ${start}-${end}/${e.size}`;
    res.writeHead(r ? 206 : 200, headers);
    if (headOnly) return res.end();
    const ac = new AbortController();
    let aborted = false;
    res.on("close", () => { aborted = true; ac.abort(); });
    let iter;
    if (e.enc) {
      const sr = storedRange(e.size, start, end);
      iter = openRange(
        store.readRange({ size: e.ssize, parts: e.parts }, sr.start, sr.end, { signal: ac.signal }),
        await keyFor(e.enc),
        e.size,
        start,
        end
      );
    } else {
      iter = store.readRange(e, start, end, { signal: ac.signal });
    }
    for await (const chunk of iter) {
      if (aborted) break;
      if (!res.write(chunk)) {
        const ok = await new Promise((resolve) => {
          let timer = null;
          const done = (value) => {
            if (timer) clearTimeout(timer);
            res.off("drain", onDrain);
            res.off("close", onClose);
            resolve(value);
          };
          const onDrain = () => done(true);
          const onClose = () => done(false);
          res.on("drain", onDrain);
          res.on("close", onClose);
          timer = setTimeout(() => done(false), DRAIN_TIMEOUT_MS);
        });
        if (!ok) {
          aborted = true;
          ac.abort();
          res.destroy();
          break;
        }
      }
    }
    if (!aborted) res.end();
  }

  function destOf(req) {
    const d = req.headers.destination;
    if (!d) return null;
    try {
      return index.norm(decodeURIComponent(new URL(d, "http://x").pathname));
    } catch {
      return null;
    }
  }

  function authOk(req) {
    const got = req.headers.authorization || "";
    const want = `Bearer ${token}`;
    const a = Buffer.from(got);
    const b = Buffer.from(want);
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  }

  async function handle(req, res) {
    req.on("error", () => {});
    const host = String(req.headers.host || "").toLowerCase();
    if (!/^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/.test(host)) {
      req.resume();
      return send(res, 403);
    }
    if (!authOk(req)) {
      req.resume();
      return send(res, 401, { "WWW-Authenticate": 'Bearer realm="tgdrive"' });
    }
    let p;
    try { p = index.norm(decodeURIComponent(new URL(req.url, "http://x").pathname)); } catch { req.resume(); return send(res, 400); }
    const m = req.method;

    if (m === "PUT") return handlePut(req, res, p);
    req.resume();

    switch (m) {
      case "OPTIONS":
        return send(res, 200, { DAV: "1", Allow: "OPTIONS, GET, HEAD, PUT, DELETE, MKCOL, MOVE, COPY, PROPFIND, PROPPATCH", "MS-Author-Via": "DAV" });
      case "GET":
      case "HEAD":
        return handleGet(req, res, p, m === "HEAD");
      case "PROPFIND": {
        const e = index.get(p);
        if (!e) return send(res, 404);
        const parts = ['<?xml version="1.0" encoding="utf-8"?><D:multistatus xmlns:D="DAV:">', respEntry(p, e)];
        if (e.type === "dir" && req.headers.depth !== "0") {
          const deep = String(req.headers.depth).toLowerCase() === "infinity";
          const queue = [p];
          let count = 0;
          while (queue.length && count < 100000) {
            const dir = queue.shift();
            for (const [k, v] of index.list(dir)) {
              parts.push(respEntry(k, v));
              count++;
              if (deep && v.type === "dir") queue.push(k);
            }
          }
        }
        parts.push("</D:multistatus>");
        // One join instead of thousands of string concatenations: huge folders
        // must not block every other request while Explorer lists them.
        return send(res, 207, { "Content-Type": "application/xml; charset=utf-8" }, parts.join(""));
      }
      case "PROPPATCH": {
        const e = index.get(p);
        if (!e) return send(res, 404);
        return send(res, 207, { "Content-Type": "application/xml; charset=utf-8" },
          `<?xml version="1.0" encoding="utf-8"?><D:multistatus xmlns:D="DAV:"><D:response><D:href>${xml(hrefOf(p, e.type === "dir"))}</D:href><D:propstat><D:prop/><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response></D:multistatus>`);
      }
      case "MKCOL":
        return mutate(async () => {
          if (index.get(p)) return send(res, 405);
          if (!index.isDir(index.parent(p))) return send(res, 409);
          index.mkdir(p);
          return send(res, 201);
        });
      case "DELETE":
        return mutate(async () => {
          if (p === "/") return send(res, 403);
          if (!index.get(p)) return send(res, 404);
          deleteTree(p);
          return send(res, 204);
        });
      case "MOVE":
      case "COPY": {
        const dst = destOf(req);
        if (!dst) return send(res, 400);
        return mutate(async () => {
          const src = index.get(p);
          if (!src || p === "/") return send(res, 404);
          if (dst === p || dst === "/" || dst.startsWith(p + "/") || p.startsWith(dst + "/")) return send(res, 409);
          if (!index.isDir(index.parent(dst))) return send(res, 409);
          const target = index.get(dst);
          if (target) {
            if (String(req.headers.overwrite).toUpperCase() === "F") return send(res, 412);
            // Replacing a collection (or changing a file into a directory)
            // would delete a whole tree. Require the caller to delete it first.
            if (target.type === "dir" || src.type !== target.type) return send(res, 409);
            deleteTree(dst);
          }
          if (m === "MOVE") index.move(p, dst); else index.copy(p, dst);
          return send(res, target ? 204 : 201);
        });
      }
      default:
        return send(res, 405);
    }
  }

  // Track active requests so shutdown can wait for an upload that is still
  // being indexed before the index is flushed and the process exits.
  const active = new Set();
  const server = http.createServer((req, res) => {
    const done = handle(req, res)
      .catch((err) => {
        try {
          logSafe("error", req.method, req.url, err.message);
          if (!res.headersSent) send(res, 500); else res.destroy();
        } catch {}
      })
      .finally(() => active.delete(done))
      .catch(() => {});
    active.add(done);
  });
  server.requestTimeout = 2 * 60 * 60 * 1000;
  server.headersTimeout = 60000;
  async function whenIdle(ms = 0) {
    if (!active.size) return true;
    const all = Promise.allSettled([...active]);
    if (!ms) { await all; return true; }
    let timer = null;
    const timeout = new Promise((resolve) => { timer = setTimeout(() => resolve(false), ms); });
    const ok = await Promise.race([all.then(() => true), timeout]);
    if (timer) clearTimeout(timer);
    return ok;
  }
  return { server, token, whenIdle, drainDeletes };
}

module.exports = { createWebDav };
