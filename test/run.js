"use strict";
const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const crypto = require("crypto");
process.env.TGD_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "tgd-test-"));
const { IndexStore } = require("../src/index-store");
const { TelegramStore, BLOCK } = require("../src/telegram-store");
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
    async *iterDownload({ file, offset, requestSize }) {
      const d = msgs.get(file.id).data;
      for (let o = Number(offset); o < d.length; o += requestSize) yield d.subarray(o, o + requestSize);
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
  assert.equal(client.msgs.size, 1, "old parts deleted after overwrite");
  assert.ok((await get()).equals(data2));

  // copy shares parts; deleting one copy must not break the other
  assert.equal((await call("COPY", "/docs/a.bin", { headers: { Destination: base + "/docs/b.bin" } })).status, 201);
  assert.equal((await call("DELETE", "/docs/a.bin")).status, 204);
  assert.equal(client.msgs.size, 1, "shared part kept");
  assert.ok(Buffer.from(await (await call("GET", "/docs/b.bin")).arrayBuffer()).equals(data2));

  // move a folder, names with spaces/unicode
  assert.equal((await call("PUT", "/docs/my%20file%20%E2%9C%93.txt", { body: "hello" })).status, 201);
  assert.equal((await call("MOVE", "/docs", { headers: { Destination: base + "/moved" } })).status, 201);
  assert.equal(await (await call("GET", "/moved/my%20file%20%E2%9C%93.txt")).text(), "hello");
  assert.equal((await call("GET", "/docs/b.bin")).status, 404);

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
  await backup.run().catch(() => {});
  assert.ok([...client.msgs.values()].every((m) => (m.message || "").startsWith("tgd-index|")), "only the index backup remains");
  dav.server.close(); dav2.server.close();
  console.log(`PASS (${label})`);
}

(async () => {
  await scenario(null);
  await scenario("correct horse battery staple");
  process.exit(0);
})().catch((e) => { console.error("FAIL:", e); process.exit(1); });
