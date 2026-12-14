"use strict";
// Local WebDAV server (127.0.0.1 only, random port, random bearer token).
// rclone + WinFsp turn it into a Windows drive letter.
const http = require("http");
const fs = require("fs");
const fsp = fs.promises;
const path = require("path");
const crypto = require("crypto");
const { pipeline } = require("stream/promises");
const { deriveKey, ChunkEncrypt, storedRange, openRange } = require("./crypto");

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
  let start, end;
  if (m[1] === "") {
    start = Math.max(0, size - Number(m[2]));
    end = size - 1;
  } else {
    start = Number(m[1]);
    end = m[2] === "" ? size - 1 : Math.min(Number(m[2]), size - 1);
  }
  if (start > end || start >= size) return "unsat";
  return { start, end };
}

function createWebDav({ index, store, spoolDir, password = null, log = () => {} }) {
  const token = crypto.randomBytes(24).toString("hex");
  const keys = new Map();
  const keyFor = (hex) => {
    let k = keys.get(hex);
    if (!k) keys.set(hex, (k = deriveKey(password, Buffer.from(hex, "hex"))));
    return k;
  };
  fs.mkdirSync(spoolDir, { recursive: true });
  for (const f of fs.readdirSync(spoolDir)) if (f.startsWith("up-")) fs.rmSync(path.join(spoolDir, f), { force: true });

  const send = (res, status, headers = {}, body = "") => {
    res.writeHead(status, { "Content-Length": Buffer.byteLength(body), ...headers });
    res.end(body);
  };

  function respEntry(p, e) {
    const dir = e.type === "dir";
    const mt = new Date(e.mtime || Date.now());
    return (
      `<D:response><D:href>${xml(hrefOf(p, dir))}</D:href><D:propstat><D:prop>` +
      `<D:displayname>${xml(p === "/" ? "" : path.posix.basename(p))}</D:displayname>` +
      `<D:getlastmodified>${mt.toUTCString()}</D:getlastmodified><D:creationdate>${mt.toISOString()}</D:creationdate>` +
      (dir
        ? "<D:resourcetype><D:collection/></D:resourcetype>"
        : `<D:resourcetype/><D:getcontentlength>${e.size}</D:getcontentlength><D:getcontenttype>${mimeOf(p)}</D:getcontenttype><D:getetag>"${e.size}-${e.mtime}"</D:getetag>`) +
      `</D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>`
    );
  }

  async function release(removed) {
    const ids = removed.flatMap((e) => e.parts || []);
    if (!ids.length) return;
    const used = index.partsInUse();
    const del = ids.filter((id) => !used.has(id));
    if (del.length) await store.deleteMessages(del).catch((e) => log("delete from Telegram failed:", e.message));
  }

  async function handlePut(req, res, p) {
    if (!index.isDir(index.parent(p))) { req.resume(); return send(res, 409); }
    if (index.isDir(p)) { req.resume(); return send(res, 405); }
    const tmp = path.join(spoolDir, `up-${crypto.randomBytes(6).toString("hex")}`);
    try {
      let size, ssize, encHex = null;
      if (password) {
        // encrypt while receiving: plaintext is never written to our spool file
        const salt = crypto.randomBytes(16);
        encHex = salt.toString("hex");
        const enc = new ChunkEncrypt(deriveKey(password, salt));
        await pipeline(req, enc, fs.createWriteStream(tmp));
        size = enc.plainBytes;
        ssize = (await fsp.stat(tmp)).size;
      } else {
        await pipeline(req, fs.createWriteStream(tmp));
        size = ssize = (await fsp.stat(tmp)).size;
      }
      const cl = req.headers["content-length"];
      if (cl !== undefined && Number(cl) !== size) return send(res, 400);
      log(`upload ${p} (${size} bytes)`);
      const parts = size === 0 ? [] : await store.putFile(tmp, ssize, p, size === 0 ? null : encHex);
      const old = index.get(p);
      index.setFile(p, { size, ssize, parts, enc: size === 0 ? null : encHex, mtime: Date.now() });
      if (old && old.type === "file") await release([old]);
      log(`stored ${p}`);
      send(res, old ? 204 : 201);
    } finally {
      await fsp.rm(tmp, { force: true });
    }
  }

  async function handleGet(req, res, p, headOnly) {
    const e = index.get(p);
    if (!e) return send(res, 404);
    if (e.type === "dir") return send(res, 405);
    const base = {
      "Accept-Ranges": "bytes",
      "Content-Type": mimeOf(p),
      "Last-Modified": new Date(e.mtime).toUTCString(),
      ETag: `"${e.size}-${e.mtime}"`,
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
    let aborted = false;
    res.on("close", () => (aborted = true));
    let iter;
    if (e.enc) {
      const sr = storedRange(e.size, start, end);
      iter = openRange(store.readRange({ size: e.ssize, parts: e.parts }, sr.start, sr.end), keyFor(e.enc), e.size, start, end);
    } else {
      iter = store.readRange(e, start, end);
    }
    for await (const chunk of iter) {
      if (aborted) break;
      if (!res.write(chunk)) {
        await new Promise((resolve) => {
          const done = () => { res.off("drain", done); res.off("close", done); resolve(); };
          res.on("drain", done);
          res.on("close", done);
        });
      }
    }
    if (!aborted) res.end();
  }

  function destOf(req) {
    const d = req.headers.destination;
    if (!d) return null;
    return index.norm(decodeURIComponent(new URL(d, "http://x").pathname));
  }

  async function handle(req, res) {
    req.on("error", () => {});
    if (!/^(127\.0\.0\.1|localhost)(:\d+)?$/.test(req.headers.host || "")) return send(res, 403);
    if (req.headers.authorization !== `Bearer ${token}`) { req.resume(); return send(res, 401, { "WWW-Authenticate": 'Bearer realm="tgdrive"' }); }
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
        let body = '<?xml version="1.0" encoding="utf-8"?><D:multistatus xmlns:D="DAV:">' + respEntry(p, e);
        if (e.type === "dir" && req.headers.depth !== "0") for (const [k, v] of index.list(p)) body += respEntry(k, v);
        return send(res, 207, { "Content-Type": "application/xml; charset=utf-8" }, body + "</D:multistatus>");
      }
      case "PROPPATCH": {
        const e = index.get(p);
        if (!e) return send(res, 404);
        return send(res, 207, { "Content-Type": "application/xml; charset=utf-8" },
          `<?xml version="1.0" encoding="utf-8"?><D:multistatus xmlns:D="DAV:"><D:response><D:href>${xml(hrefOf(p, e.type === "dir"))}</D:href><D:propstat><D:prop/><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response></D:multistatus>`);
      }
      case "MKCOL":
        if (index.get(p)) return send(res, 405);
        if (!index.isDir(index.parent(p))) return send(res, 409);
        index.mkdir(p);
        return send(res, 201);
      case "DELETE": {
        if (p === "/") return send(res, 403);
        if (!index.get(p)) return send(res, 404);
        await release(index.removeTree(p));
        return send(res, 204);
      }
      case "MOVE":
      case "COPY": {
        const dst = destOf(req);
        if (!dst) return send(res, 400);
        if (!index.get(p)) return send(res, 404);
        if (dst === p || dst === "/" || dst.startsWith(p + "/")) return send(res, 403);
        if (!index.isDir(index.parent(dst))) return send(res, 409);
        const existed = !!index.get(dst);
        if (existed) {
          if (String(req.headers.overwrite).toUpperCase() === "F") return send(res, 412);
          await release(index.removeTree(dst));
        }
        if (m === "MOVE") index.move(p, dst); else index.copy(p, dst);
        return send(res, existed ? 204 : 201);
      }
      default:
        return send(res, 405);
    }
  }

  const server = http.createServer((req, res) => {
    handle(req, res).catch((err) => {
      log("error", req.method, req.url, err.message);
      if (!res.headersSent) send(res, 500); else res.destroy();
    });
  });
  return { server, token };
}

module.exports = { createWebDav };
