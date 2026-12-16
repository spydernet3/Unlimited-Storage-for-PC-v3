"use strict";
const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const crypto = require("crypto");
process.env.TGD_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "tgd-test-"));
const { Api } = require("telegram");
const { IndexStore } = require("../src/index-store");
const { TelegramStore, channelPeerId, BLOCK } = require("../src/telegram-store");
const { createWebDav } = require("../src/webdav");
const { IndexBackup, restoreIndex } = require("../src/backup");

// In-memory stand-in for the GramJS client (same method shapes the store uses).
function fakeClient() {
  const msgs = new Map();
  let next = 100;
  return {
    msgs,
    async sendFile(ch, o) {
      const id = next++;
      msgs.set(id, { id, data: fs.readFileSync(o.file.path), message: o.caption, date: 1700000000 + id });
      return { id };
    },
    async getMessages(ch, { ids }) { return ids.map((i) => (msgs.has(i) ? { id: i, media: { id: i } } : undefined)); },
    // GramJS returns an AsyncIterable (no .next()); mirror that shape here so
    // the tests exercise the same path as the real client.
    iterDownload({ file, offset, requestSize }) {
      const d = msgs.get(file.id).data;
      return {
        [Symbol.asyncIterator]: async function* () {
          for (let o = Number(offset); o < d.length; o += requestSize) yield d.subarray(o, o + requestSize);
        },
      };
    },
    async deleteMessages(ch, ids) { ids.forEach((i) => msgs.delete(i)); },
    async *iterMessages() { for (const m of [...msgs.values()].reverse()) yield { ...m, media: { id: m.id } }; },
    async downloadMedia(m) { return msgs.get(m.id).data; },
  };
}

async function scenario(password) {
  const label = password ? "encrypted" : "plain";
  const client = fakeClient();
  const store = new TelegramStore(client, {}, { partSize: 2 * BLOCK, cacheBytes: 3 * BLOCK }); // tiny part+cache to stress it
  const index = new IndexStore(path.join(process.env.TGD_HOME, `index-${label}.json`));
  const dav = createWebDav({ index, store, spoolDir: path.join(os.tmpdir(), "tgd-spool-test-" + label), password });
  await new Promise((r) => dav.server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${dav.server.address().port}`;
  const H = { Authorization: `Bearer ${dav.token}` };
  const call = (method, p, opts = {}) => fetch(base + p, { method, ...opts, headers: { ...H, ...(opts.headers || {}) } });

  assert.equal((await fetch(base + "/", { method: "PROPFIND" })).status, 401, "needs token");
  assert.equal((await call("MKCOL", "/docs")).status, 201);
  assert.equal((await call("MKCOL", "/a/b")).status, 409, "missing parent");

  const data = crypto.randomBytes(5 * BLOCK + 12345); // 3 parts with partSize 2 blocks
  assert.equal((await call("PUT", "/docs/a.bin", { body: data })).status, 201);
  assert.equal(client.msgs.size, 3, "3 parts uploaded");
  if (password) for (const m of client.msgs.values()) assert.ok(!data.includes(m.data.subarray(0, 64)), "stored bytes are encrypted");

  const pf = await (await call("PROPFIND", "/docs", { headers: { Depth: "1" } })).text();
  assert.ok(pf.includes(`<D:getcontentlength>${data.length}</D:getcontentlength>`) && pf.includes("a.bin"));

  const get = async (range) => Buffer.from(await (await call("GET", "/docs/a.bin", { headers: range ? { Range: range } : {} })).arrayBuffer());
  assert.ok((await get()).equals(data), "full read");
  const L = data.length;
  for (const [a, b] of [[0, 0], [5, 1000], [BLOCK - 3, BLOCK + 3], [2 * BLOCK - 2, 2 * BLOCK + 2], [3 * BLOCK + 7, 4 * BLOCK + 9], [L - 10, L - 1], [1, L - 2]]) {
    assert.ok((await get(`bytes=${a}-${b}`)).equals(data.subarray(a, b + 1)), `range ${a}-${b}`);
  }
  assert.ok((await get("bytes=-100")).equals(data.subarray(L - 100)), "suffix range");
  assert.ok((await get(`bytes=${L - 5}-`)).equals(data.subarray(L - 5)), "open-ended range");
  assert.equal((await call("GET", "/docs/a.bin", { headers: { Range: `bytes=${L + 5}-` } })).status, 416);
  assert.equal((await call("HEAD", "/docs/a.bin")).headers.get("content-length"), String(L));

  if (password) {
    // chunk-boundary ranges (64 KiB chunks)
    for (const [a, b] of [[65535, 65537], [131071, 131072], [65536, 65536], [0, 65535], [65535, 131071]])
      assert.ok((await get(`bytes=${a}-${b}`)).equals(data.subarray(a, b + 1)), `chunk range ${a}-${b}`);
    // exact-size edge cases for the "last chunk" flag
    for (const n of [1, 65535, 65536, 65537, 131072]) {
      const d = crypto.randomBytes(n);
      assert.equal((await call("PUT", `/docs/e${n}`, { body: d })).status, 201);
      assert.ok(Buffer.from(await (await call("GET", `/docs/e${n}`)).arrayBuffer()).equals(d), `size ${n}`);
      await call("DELETE", `/docs/e${n}`);
    }
    // TAMPERING must be detected, never served
    const ent = index.get("/docs/a.bin");
    const tryGet = async (range) => { store.cache.clear(); store.cacheBytes = 0; try { return Buffer.from(await (await call("GET", "/docs/a.bin", { headers: { Range: range } })).arrayBuffer()); } catch { return null; } };
    const lastMsg = client.msgs.get(ent.parts[ent.parts.length - 1]).data;
    lastMsg[lastMsg.length - 30] ^= 1;
    assert.equal(await tryGet(`bytes=${L - 10}-${L - 1}`), null, "tampered tail rejected");
    assert.ok((await tryGet("bytes=0-99")).equals(data.subarray(0, 100)), "untouched chunks still readable");
    lastMsg[lastMsg.length - 30] ^= 1;
    const firstMsg = client.msgs.get(ent.parts[0]).data;
    firstMsg[0] ^= 0x80;
    assert.equal(await tryGet("bytes=0-9"), null, "tampered head rejected");
    firstMsg[0] ^= 0x80;
    // dropping the last stored chunk (truncation) is detected too
    const saved = client.msgs.get(ent.parts[ent.parts.length - 1]).data;
    client.msgs.get(ent.parts[ent.parts.length - 1]).data = saved.subarray(0, saved.length - 100);
    assert.equal(await tryGet(`bytes=${L - 10}-${L - 1}`), null, "truncated data rejected");
    client.msgs.get(ent.parts[ent.parts.length - 1]).data = saved;
    assert.ok((await get()).equals(data), "restored data reads fine again");
  }

  // overwrite releases old parts
  const data2 = crypto.randomBytes(300000);
  assert.equal((await call("PUT", "/docs/a.bin", { body: data2 })).status, 204);
  await dav.drainDeletes();
  assert.equal(client.msgs.size, 1, "old parts deleted after overwrite");
  assert.ok((await get()).equals(data2));

  // copy shares parts; deleting one copy must not break the other
  assert.equal((await call("COPY", "/docs/a.bin", { headers: { Destination: base + "/docs/b.bin" } })).status, 201);
  assert.equal((await call("DELETE", "/docs/a.bin")).status, 204);
  await dav.drainDeletes();
  assert.equal(client.msgs.size, 1, "shared part kept");
  assert.ok(Buffer.from(await (await call("GET", "/docs/b.bin")).arrayBuffer()).equals(data2));

  // move a folder, names with spaces/unicode
  assert.equal((await call("PUT", "/docs/my%20file%20%E2%9C%93.txt", { body: "hello" })).status, 201);
  assert.equal((await call("MOVE", "/docs", { headers: { Destination: base + "/moved" } })).status, 201);
  assert.equal(await (await call("GET", "/moved/my%20file%20%E2%9C%93.txt")).text(), "hello");
  assert.equal((await call("GET", "/docs/b.bin")).status, 404);

  // moving/copying into an ancestor must not delete the source
  assert.equal((await call("MOVE", "/moved/b.bin", { headers: { Destination: base + "/moved" } })).status, 409);
  assert.equal((await call("COPY", "/moved/b.bin", { headers: { Destination: base + "/moved" } })).status, 409);
  assert.ok(Buffer.from(await (await call("GET", "/moved/b.bin")).arrayBuffer()).equals(data2));
  // replacing a file with a directory must be rejected, not delete the file
  assert.equal((await call("MKCOL", "/d2")).status, 201);
  assert.equal((await call("MOVE", "/d2", { headers: { Destination: base + "/moved/b.bin" } })).status, 409);
  assert.ok(Buffer.from(await (await call("GET", "/moved/b.bin")).arrayBuffer()).equals(data2));

  // empty file
  assert.equal((await call("PUT", "/moved/empty.txt", { body: "" })).status, 201);
  assert.equal((await call("GET", "/moved/empty.txt")).status, 200);

  // index backup + restore on a "new PC"
  const backup = new IndexBackup({ store, index, password, spoolDir: path.join(os.tmpdir(), "tgd-spool-test-" + label) });
  await backup.run();
  if (password) for (const m of client.msgs.values()) assert.ok(!(m.message || "").includes("moved") && !(m.message || "").includes("b.bin"), "no file names in captions when encrypted");
  if (!password) assert.equal((await call("PUT", "/moved/late.txt", { body: "after backup" })).status, 201);
  const rebuilt = new IndexStore(path.join(process.env.TGD_HOME, "rebuilt-" + label + ".json"));
  if (password) await assert.rejects(restoreIndex(store, new IndexStore(path.join(process.env.TGD_HOME, "x.json")), "wrong password"), /wrong password|Could not read/);
  await restoreIndex(store, rebuilt, password);
  const want = Object.keys(index.e).sort();
  assert.deepEqual(Object.keys(rebuilt.e).sort(), want, "restored index has same paths (incl. late file in plain mode)");
  const dav2 = createWebDav({ index: rebuilt, store, spoolDir: path.join(os.tmpdir(), "tgd-spool-test-r" + label), password });
  await new Promise((r) => dav2.server.listen(0, "127.0.0.1", r));
  const r2 = await fetch(`http://127.0.0.1:${dav2.server.address().port}/moved/b.bin`, { headers: { Authorization: `Bearer ${dav2.token}` } });
  assert.ok(Buffer.from(await r2.arrayBuffer()).equals(data2), "read after restore");

  // delete folder removes everything from Telegram
  assert.equal((await call("DELETE", "/moved")).status, 204);
  await dav.drainDeletes();
  await backup.run().catch(() => {});
  assert.ok([...client.msgs.values()].every((m) => (m.message || "").startsWith("tgd-index|")), "only the index backup remains");
  dav.server.close(); dav2.server.close();
  console.log(`PASS (${label})`);
}

async function regressions() {
  // Corrupt indexes must not be silently treated as empty.
  const bad = path.join(process.env.TGD_HOME, "bad-index.json");
  fs.writeFileSync(bad, "{");
  await assert.rejects(new IndexStore(bad).load(), /Invalid JSON/);
  const badEnc = path.join(process.env.TGD_HOME, "bad-enc.json");
  fs.writeFileSync(badEnc, JSON.stringify({ version: 2, entries: { "/x": { type: "file", size: 1, ssize: 17, parts: [1], enc: "zz" } } }));
  await assert.rejects(new IndexStore(badEnc).load(), /encryption salt/);
  assert.equal(channelPeerId(new Api.Channel({ id: 123 })), "-100123");

  // A UTF-8 BOM (written by some Windows tools) must not corrupt the index.
  const bom = path.join(process.env.TGD_HOME, "bom.json");
  fs.writeFileSync(bom, "\uFEFF" + JSON.stringify({ version: 2, entries: { "/d": { type: "dir" } }, meta: {} }));
  const bomIndex = new IndexStore(bom);
  await bomIndex.load();
  assert.ok(bomIndex.isDir("/d"));

  // New captions carry an upload id; scanning must not mix two versions.
  const client = fakeClient();
  const store = new TelegramStore(client, {}, { partSize: 2 * BLOCK });
  client.msgs.set(500, { id: 500, data: Buffer.from("old0"), message: "tgd2|oldv|/same|0|1|4|", date: 1 });
  client.msgs.set(501, { id: 501, data: Buffer.from("new0"), message: "tgd2|newv|/same|0|1|4|", date: 2 });
  const scanned = await store.scan();
  assert.equal(scanned.entries.length, 1);
  assert.equal(scanned.entries[0].upload, "newv");
  assert.deepEqual(scanned.entries[0].parts, [501]);
  assert.deepEqual(TelegramStore.parseCaption("tgd2|u|/a|0|1|5|").path, "/a");
  assert.deepEqual(TelegramStore.parseCaption("tgd|/legacy|0|1|5|").path, "/legacy");

  // Legacy captions have no upload id; a mix of two versions (decreasing
  // message ids across parts) must not be served as one file.
  client.msgs.set(700, { id: 700, data: Buffer.from("a"), message: "tgd|/mix|1|2|6|", date: 4 });
  client.msgs.set(701, { id: 701, data: Buffer.from("b"), message: "tgd|/mix|0|2|6|", date: 5 });
  client.msgs.set(710, { id: 710, data: Buffer.from("a"), message: "tgd|/legacy2|0|2|6|", date: 6 });
  client.msgs.set(711, { id: 711, data: Buffer.from("b"), message: "tgd|/legacy2|1|2|6|", date: 7 });
  const mixed = await store.scan();
  assert.ok(!mixed.entries.some((e) => e.path === "/mix"), "mixed legacy versions rejected");
  assert.ok(mixed.incomplete.includes("/mix"));
  assert.ok(mixed.entries.some((e) => e.path === "/legacy2" && e.parts.length === 2), "valid legacy upload accepted");

  // Encrypted captions without an index backup have no trustworthy plaintext
  // name/size, so rebuild must not invent an index entry for them.
  client.msgs.set(600, {
    id: 600, data: Buffer.from("x"), date: 3,
    message: "tgd|/legacy-enc|0|1|10|" + "a".repeat(32),
  });
  const rebuiltFromCaptions = new IndexStore(path.join(process.env.TGD_HOME, "captions.json"));
  await restoreIndex(store, rebuiltFromCaptions, null);
  assert.equal(rebuiltFromCaptions.get("/legacy-enc"), null);

  // A failed backup must leave the index dirty so it is retried.
  const idx = new IndexStore(path.join(process.env.TGD_HOME, "backup-fail.json"));
  idx.dirty = true;
  idx.rev = 1;
  const spool = path.join(os.tmpdir(), "tgd-spool-fail-" + process.pid);
  const backup = new IndexBackup({
    store: { putRaw: async () => { throw new Error("upload failed"); } },
    index: idx,
    spoolDir: spool,
  });
  await assert.rejects(backup.run(), /upload failed/);
  assert.equal(idx.dirty, true);
  assert.equal(fs.readdirSync(spool).filter((f) => f.startsWith("idx-")).length, 0);

  // The backup records the part size, so a new PC with a wrong part size is
  // told exactly what to set instead of silently reading wrong boundaries.
  const snapIndex = new IndexStore(path.join(process.env.TGD_HOME, "partsize.json"));
  snapIndex.meta.partSize = 2 * BLOCK;
  snapIndex.e["/p"] = { type: "file", size: 3, ssize: 3, parts: [501], enc: null, mtime: 1 };
  snapIndex.dirty = true;
  const snapBackup = new IndexBackup({ store, index: snapIndex, spoolDir: spool });
  await snapBackup.run();
  const wrong = new IndexStore(path.join(process.env.TGD_HOME, "partsize-restored.json"));
  await assert.rejects(
    restoreIndex(new TelegramStore(client, {}, { partSize: 3 * BLOCK }), wrong, null),
    /part size 1048576.*TGD_PART_SIZE=1048576/
  );

  // Directory listings are cached, so the cache must be invalidated by every
  // change; a stale cache would show files that were moved or deleted.
  const li = new IndexStore(path.join(process.env.TGD_HOME, "list-cache.json"));
  li.mkdir("/a");
  li.setFile("/a/one", { size: 1, ssize: 1, parts: [1], enc: null, mtime: 1 });
  assert.deepEqual(li.list("/a").map(([k]) => k), ["/a/one"]);
  assert.deepEqual(li.list("/").map(([k]) => k), ["/a"]);
  li.setFile("/a/two", { size: 2, ssize: 2, parts: [2], enc: null, mtime: 2 });
  assert.deepEqual(li.list("/a").map(([k]) => k).sort(), ["/a/one", "/a/two"], "cache invalidated on add");
  li.move("/a", "/b");
  assert.equal(li.list("/a").length, 0);
  assert.deepEqual(li.list("/b").map(([k]) => k).sort(), ["/b/one", "/b/two"], "cache invalidated on move");
  li.removeTree("/b");
  assert.equal(li.list("/b").length, 0, "cache invalidated on delete");
}

async function concurrency() {
  const client = fakeClient();
  const store = new TelegramStore(client, {}, { partSize: 2 * BLOCK });
  const index = new IndexStore(path.join(process.env.TGD_HOME, "concurrent.json"));
  const dav = createWebDav({ index, store, spoolDir: path.join(os.tmpdir(), "tgd-spool-concurrent") });
  await new Promise((r) => dav.server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${dav.server.address().port}`;
  const call = (method, p, opts = {}) =>
    fetch(base + p, { method, ...opts, headers: { Authorization: `Bearer ${dav.token}`, ...(opts.headers || {}) } });
  assert.equal((await call("MKCOL", "/c")).status, 201);
  const a = Buffer.alloc(3 * BLOCK, 1);
  const b = Buffer.alloc(3 * BLOCK, 2);
  const statuses = await Promise.all([
    call("PUT", "/c/x", { body: a }).then((r) => r.status),
    call("PUT", "/c/x", { body: b }).then((r) => r.status),
  ]);
  for (const s of statuses) assert.ok(s === 201 || s === 204, String(s));
  const entry = index.get("/c/x");
  assert.ok(entry && entry.parts.length === 2);
  await dav.drainDeletes();
  assert.equal(client.msgs.size, entry.parts.length, "losing concurrent upload must be released");
  const got = Buffer.from(await (await call("GET", "/c/x")).arrayBuffer());
  assert.ok(got.equals(a) || got.equals(b));
  dav.server.close();
}

async function hangSafety() {
  const client = fakeClient();
  let releaseDelete = null;
  let deleteGate = null;
  client.deleteMessages = async (ch, ids) => {
    if (deleteGate) await deleteGate;
    ids.forEach((i) => client.msgs.delete(i));
  };
  let stall = false;
  const realIter = client.iterDownload;
  client.iterDownload = async function* (o) {
    if (stall) await new Promise(() => {});
    yield* realIter.call(this, o);
  };

  const store = new TelegramStore(client, {}, { partSize: 2 * BLOCK, readTimeoutMs: 150, metaTimeoutMs: 150 });
  const index = new IndexStore(path.join(process.env.TGD_HOME, "hang.json"));
  const dav = createWebDav({ index, store, spoolDir: path.join(os.tmpdir(), "tgd-spool-hang") });
  await new Promise((r) => dav.server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${dav.server.address().port}`;
  const call = (method, p, opts = {}) =>
    fetch(base + p, { method, ...opts, headers: { Authorization: `Bearer ${dav.token}`, ...(opts.headers || {}) } });

  // Deleting a file must answer immediately: Telegram cleanup happens in the
  // background, otherwise a slow delete freezes Explorer's rename/delete.
  assert.equal((await call("PUT", "/slow.bin", { body: "x" })).status, 201);
  deleteGate = new Promise((r) => (releaseDelete = r));
  const t0 = Date.now();
  assert.equal((await call("DELETE", "/slow.bin")).status, 204);
  const waited = Date.now() - t0;
  assert.ok(waited < 1500, `DELETE waited for Telegram (${waited}ms)`);
  assert.equal(index.get("/slow.bin"), null, "index updated before Telegram cleanup");
  // Other requests must not queue behind the slow Telegram cleanup.
  assert.equal((await call("PROPFIND", "/", { headers: { Depth: "1" } })).status, 207);
  releaseDelete();
  await dav.drainDeletes();
  assert.equal(client.msgs.size, 0, "queued delete ran in the background");

  // A stalled Telegram download must fail the request instead of leaving it
  // (and Explorer) waiting forever; later reads must work again.
  const payload = crypto.randomBytes(3 * BLOCK + 7);
  assert.equal((await call("PUT", "/stall.bin", { body: payload })).status, 201);
  store.cache.clear();
  store.cacheBytes = 0;
  stall = true;
  const t1 = Date.now();
  let failed = false;
  try {
    const r = await call("GET", "/stall.bin");
    await r.arrayBuffer();
  } catch {
    failed = true;
  }
  assert.ok(failed, "stalled read must fail instead of hanging");
  assert.ok(Date.now() - t1 < 5000, "stalled read fails promptly");
  stall = false;
  const recovered = Buffer.from(await (await call("GET", "/stall.bin")).arrayBuffer());
  assert.ok(recovered.equals(payload), "reads recover after a stall");
  dav.server.close();
}

(async () => {
  await scenario(null);
  await scenario("correct horse battery staple");
  await regressions();
  await concurrency();
  await hangSafety();
  process.exit(0);
})().catch((e) => { console.error("FAIL:", e); process.exit(1); });
