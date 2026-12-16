"use strict";
// Authenticated encryption (AES-256-GCM). Any modification of stored data is detected and rejected.
//  - key  = scrypt(password, random 16-byte per-file salt)  (a new key for every file)
//  - file = sequence of 64 KiB chunks, each sealed separately: nonce = chunk index, AAD = "is last chunk" flag.
//    That stops chunk swapping, reordering, truncation and extension, and still allows seeking (video).
//  - stored chunk = ciphertext + 16-byte tag, so stored size = size + 16 * ceil(size / 64 KiB)
const crypto = require("crypto");
const { Transform } = require("stream");

const CHUNK = 64 * 1024;
const TAG = 16;
const STRIDE = CHUNK + TAG;

function requirePassword(password) {
  if (typeof password !== "string" || !password) throw new Error("Encryption password required");
  return password;
}

const deriveKey = (password, salt) =>
  crypto.scryptSync(requirePassword(password), salt, 32, { N: 1 << 15, r: 8, p: 1, maxmem: 128 * 1024 * 1024 });

const deriveKeyAsync = (password, salt) =>
  new Promise((resolve, reject) => {
    crypto.scrypt(requirePassword(password), salt, 32, { N: 1 << 15, r: 8, p: 1, maxmem: 128 * 1024 * 1024 }, (e, key) =>
      e ? reject(e) : resolve(key)
    );
  });

const nonceFor = (i) => {
  const n = Buffer.alloc(12);
  n.writeBigUInt64BE(BigInt(i), 4);
  return n;
};
const storedSize = (n) => n + TAG * Math.ceil(n / CHUNK);

function seal(key, index, plain, isLast) {
  const c = crypto.createCipheriv("aes-256-gcm", key, nonceFor(index));
  c.setAAD(Buffer.from([isLast ? 1 : 0]));
  const ct = Buffer.concat([c.update(plain), c.final()]);
  return Buffer.concat([ct, c.getAuthTag()]);
}

// Streaming encryptor: request body -> sealed chunks. Plaintext never touches the disk.
class ChunkEncrypt extends Transform {
  constructor(key) {
    super();
    this.key = key;
    this.pending = Buffer.alloc(0);
    this.i = 0;
    this.plainBytes = 0;
    this.out = [];
    this.pendingCb = null;
  }
  _pump(cb) {
    while (this.out.length) {
      if (!this.push(this.out.shift())) {
        this.pendingCb = cb;
        return;
      }
    }
    cb();
  }
  _read() {
    if (!this.pendingCb) return;
    const cb = this.pendingCb;
    this.pendingCb = null;
    this._pump(cb);
  }
  _transform(data, enc, cb) {
    try {
      this.plainBytes += data.length;
      this.pending = this.pending.length ? Buffer.concat([this.pending, data]) : data;
      // keep at least 1 byte back so the final chunk can be flagged as last
      while (this.pending.length > CHUNK) {
        this.out.push(seal(this.key, this.i++, this.pending.subarray(0, CHUNK), false));
        this.pending = this.pending.subarray(CHUNK);
      }
      this._pump(cb);
    } catch (e) { cb(e); }
  }
  _flush(cb) {
    try {
      if (this.pending.length) this.out.push(seal(this.key, this.i++, this.pending, true));
      this._pump(cb);
    } catch (e) { cb(e); }
  }
}

// Which stored byte range covers plaintext bytes [start, end]?
function storedRange(plainSize, start, end) {
  const k0 = Math.floor(start / CHUNK);
  const k1 = Math.floor(end / CHUNK);
  return { start: k0 * STRIDE, end: Math.min(storedSize(plainSize) - 1, (k1 + 1) * STRIDE - 1) };
}

// iter yields the stored bytes starting at storedRange().start. Yields verified plaintext for [start, end].
async function* openRange(iter, key, plainSize, start, end) {
  const nChunks = Math.ceil(plainSize / CHUNK);
  const k1 = Math.floor(end / CHUNK);
  let k = Math.floor(start / CHUNK);
  let buf = Buffer.alloc(0);
  for await (const part of iter) {
    buf = buf.length ? Buffer.concat([buf, part]) : part;
    while (k <= k1) {
      const last = k === nChunks - 1;
      const plen = last ? plainSize - k * CHUNK : CHUNK;
      if (buf.length < plen + TAG) break;
      const sealed = buf.subarray(0, plen + TAG);
      buf = buf.subarray(plen + TAG);
      const d = crypto.createDecipheriv("aes-256-gcm", key, nonceFor(k));
      d.setAAD(Buffer.from([last ? 1 : 0]));
      d.setAuthTag(sealed.subarray(plen));
      let plain;
      try {
        plain = Buffer.concat([d.update(sealed.subarray(0, plen)), d.final()]);
      } catch {
        throw new Error("INTEGRITY CHECK FAILED: stored data was modified or the password is wrong");
      }
      const cs = k * CHUNK;
      yield plain.subarray(Math.max(start, cs) - cs, Math.min(end, cs + plen - 1) - cs + 1);
      k++;
    }
  }
  if (k <= k1) throw new Error("Stored data is truncated");
}

// Whole-buffer authenticated encryption (used for the index backup): nonce(12) + ciphertext + tag(16)
function sealBlob(password, buf) {
  const salt = crypto.randomBytes(16);
  const nonce = crypto.randomBytes(12);
  const c = crypto.createCipheriv("aes-256-gcm", deriveKey(password, salt), nonce);
  const ct = Buffer.concat([c.update(buf), c.final()]);
  return { salt: salt.toString("hex"), data: Buffer.concat([nonce, ct, c.getAuthTag()]) };
}
function openBlob(password, saltHex, data) {
  try {
    const d = crypto.createDecipheriv("aes-256-gcm", deriveKey(password, Buffer.from(saltHex, "hex")), data.subarray(0, 12));
    d.setAuthTag(data.subarray(data.length - TAG));
    return Buffer.concat([d.update(data.subarray(12, data.length - TAG)), d.final()]);
  } catch {
    throw new Error("Could not open the index backup: wrong password or the backup was modified");
  }
}

function makeCheck(password) {
  const salt = crypto.randomBytes(16);
  return { salt: salt.toString("hex"), hash: crypto.createHash("sha256").update(deriveKey(password, salt)).digest("hex") };
}
function checkPassword(password, chk) {
  try {
    if (!chk || typeof chk.salt !== "string" || typeof chk.hash !== "string") return false;
    const want = Buffer.from(chk.hash, "hex");
    if (want.length !== 32) return false;
    const h = crypto.createHash("sha256").update(deriveKey(password, Buffer.from(chk.salt, "hex"))).digest();
    return crypto.timingSafeEqual(h, want);
  } catch {
    return false;
  }
}

module.exports = {
  CHUNK, deriveKey, deriveKeyAsync, storedSize, ChunkEncrypt, storedRange, openRange, sealBlob, openBlob, makeCheck, checkPassword,
};
