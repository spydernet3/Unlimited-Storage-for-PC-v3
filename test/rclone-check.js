// Protocol check: drive our WebDAV server with the real rclone client (same flags the Windows mount uses).
const fs = require("fs"), os = require("os"), path = require("path"), crypto = require("crypto");
const { execFile } = require("child_process");
process.env.TGD_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "tgd-rc-"));
const { IndexStore } = require("../src/index-store");
const { TelegramStore, BLOCK } = require("../src/telegram-store");
const { createWebDav } = require("../src/webdav");
const RCLONE = process.argv[2] || "rclone";
const msgs = new Map(); let next = 1;
const client = {
  async sendFile(ch, o) { const id = next++; msgs.set(id, { data: fs.readFileSync(o.file.path) }); return { id }; },
  async getMessages(ch, { ids }) { return ids.map((i) => ({ id: i, media: { id: i } })); },
  async *iterDownload({ file, offset, requestSize }) { const d = msgs.get(file.id).data; for (let o = Number(offset); o < d.length; o += requestSize) yield d.subarray(o, o + requestSize); },
  async deleteMessages(ch, ids) { ids.forEach((i) => msgs.delete(i)); },
};
const run = (args, env) => new Promise((res) => execFile(RCLONE, args, {
  env: { ...process.env, ...env },
  timeout: 120000,
  windowsHide: true,
}, (e, so, se) => res({ ok: !e, out: so || "", err: (se || "") + (e && e.killed ? " (rclone timed out)" : "") })));
(async () => {
  const store = new TelegramStore(client, {}, { partSize: 2 * BLOCK });
  const index = new IndexStore(path.join(process.env.TGD_HOME, "i.json"));
  const dav = createWebDav({ index, store, spoolDir: path.join(os.tmpdir(), "tgd-rc-spool"), password: "pw" });
  await new Promise((r) => dav.server.listen(0, "127.0.0.1", r));
  const env = { RCLONE_WEBDAV_BEARER_TOKEN: dav.token };
  const remote = [":webdav:", "--webdav-url", `http://127.0.0.1:${dav.server.address().port}`, "--webdav-vendor", "other"];
  const R = (cmd, ...a) => run([cmd, ...a.map((x) => (x === "@" ? remote[0] : x)), ...remote.slice(1)], env);
  const src = path.join(os.tmpdir(), "rc-src"); fs.rmSync(src, { recursive: true, force: true }); fs.mkdirSync(src + "/sub", { recursive: true });
  const big = crypto.randomBytes(3 * BLOCK + 99); fs.writeFileSync(src + "/big.bin", big); fs.writeFileSync(src + "/sub/note ✓.txt", "hello world"); fs.writeFileSync(src + "/empty.txt", "");
  const steps = [];
  const check = (name, ok, extra = "") => { steps.push(ok); console.log(ok ? "ok  " : "FAIL", name, ok ? "" : extra); };
  let r = await R("copy", src, ":webdav:"); check("rclone copy (upload tree)", r.ok, r.err);
  r = await R("lsf", ":webdav:", "-R"); check("rclone lsf lists files", r.ok && /big\.bin/.test(r.out) && /note ✓\.txt/.test(r.out) && /sub\//.test(r.out), r.err + r.out);
  const dst = path.join(os.tmpdir(), "rc-dst"); fs.rmSync(dst, { recursive: true, force: true });
  r = await R("copy", ":webdav:", dst); check("rclone copy (download tree)", r.ok && fs.readFileSync(dst + "/big.bin").equals(big), r.err);
  r = await R("check", src, ":webdav:", "--size-only"); check("rclone check sizes match", r.ok, r.err + r.out);
  r = await R("cat", ":webdav:big.bin", "--offset", String(BLOCK + 5), "--count", "1000"); check("ranged read (rclone cat --offset)", r.ok, r.err);
  r = await R("moveto", ":webdav:sub", ":webdav:renamed"); check("rclone moveto folder", r.ok, r.err);
  r = await R("deletefile", ":webdav:big.bin"); check("rclone deletefile", r.ok, r.err);
  r = await R("purge", ":webdav:renamed"); check("rclone purge folder", r.ok, r.err);
  r = await R("lsf", ":webdav:"); check("final listing", r.ok && r.out.trim() === "empty.txt", r.out);
  dav.server.close(); process.exit(steps.every(Boolean) ? 0 : 1);
})();
