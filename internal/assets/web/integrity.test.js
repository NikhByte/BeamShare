const { test, describe, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const nodeCrypto = require('node:crypto');
const { JSDOM } = require('jsdom');

const htmlContent = fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8');
const { webcrypto } = nodeCrypto;

function loadApp() {
  const dom = new JSDOM(htmlContent, { url: 'http://localhost:8080/' });
  const window = dom.window;
  window.crypto = webcrypto;
  global.window = window;
  global.document = window.document;
  global.crypto = webcrypto;
  global.navigator = window.navigator;
  global.location = window.location;
  global.URLSearchParams = window.URLSearchParams;
  global.TextDecoder = require('util').TextDecoder;
  window.localStorage = { getItem: () => null, setItem: () => {}, removeItem: () => {} };
  global.localStorage = window.localStorage;
  global.FileReader = window.FileReader;
  window.__BEAM_TEST_ENV__ = true;
  delete require.cache[require.resolve('./app.js')];
  return require('./app.js');
}

function hexToBytes(hex) {
  return Uint8Array.from(Buffer.from(hex, 'hex'));
}

function concat(parts) {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}

describe('End-to-end SHA-256 and position-bound frames', () => {
  let app;
  beforeEach(() => {
    app = loadApp();
  });

  test('Sha256 matches node:crypto for many sizes and split points', () => {
    for (const size of [0, 1, 55, 56, 63, 64, 65, 119, 120, 1000, 65536 + 7, 300001]) {
      const data = nodeCrypto.randomBytes(size);
      const want = nodeCrypto.createHash('sha256').update(data).digest('hex');
      const whole = new app.Sha256().update(new Uint8Array(data)).hexDigest();
      assert.equal(whole, want, `size ${size}`);
      // Fed in uneven pieces, as a network delivers it.
      const h = new app.Sha256();
      for (let off = 0, step = 1; off < size; off += step, step = (step * 3) % 997 + 1) {
        h.update(new Uint8Array(data.subarray(off, Math.min(size, off + step))));
      }
      assert.equal(h.hexDigest(), want, `size ${size} in pieces`);
    }
    assert.equal(new app.Sha256().update(new TextEncoder().encode('abc')).hexDigest(),
      'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  });

  test('sha256OfBlob hashes a file in slices', async () => {
    const data = nodeCrypto.randomBytes(100000);
    const { Blob } = require('node:buffer');
    const got = await app.sha256OfBlob(new Blob([data]), 4096);
    assert.equal(got, nodeCrypto.createHash('sha256').update(data).digest('hex'));
  });

  test('compareDigests: match, unchecked and mismatch', () => {
    assert.equal(app.compareDigests('AB', 'ab'), 'match');
    assert.equal(app.compareDigests(null, 'ab'), 'unchecked');
    assert.equal(app.compareDigests('ab', null), 'unchecked');
    assert.throws(() => app.compareDigests('ab', 'cd'), (err) => err.name === 'IntegrityError');
  });

  test('parser opens frames written by the Go sender (resume at 64 KiB)', async () => {
    // Made by relay.NewBoundEncryptingReader: key 00..1f, 100 bytes of
    // (i*7)&255 starting at plaintext offset 65536, closing digest of
    // "whole file".
    const stream = hexToBytes('000000801acb1e395fbaf38fa54be8e8e6f2e7748912a150401330af7b82fc03e0096854250d704a11b91a1d3fb9e7b1d906fc7963cd75416c14a39db5583f747bd67ab68ba973376e611f2bb31f76cc825f1a78fd42bc874f8f52b42ca11d4c1123acda27250e272bfd83f968252adffb9648fb45390b2e3ce005ba382c53307692508a0000003cdbe1df95f7dbbac69f4ae5983ae44fb2d751d005d861af260b7b29a3220b227ad94791b3c305e326708f70db71b7e8200f8f2b0321a356fbca6eb8e5');
    const keyBytes = Uint8Array.from({ length: 32 }, (_, i) => i);
    const key = await webcrypto.subtle.importKey('raw', keyBytes, 'AES-GCM', false, ['decrypt']);
    const out = [];
    const parser = new app.AESGCMFrameParser({ key, onChunk: (c) => out.push(...c), bound: true, offset: 65536 });
    await parser.push(stream.slice(0, 50));
    await parser.push(stream.slice(50));
    await parser.finish();
    assert.deepEqual(out, Array.from({ length: 100 }, (_, i) => (i * 7) & 255));
    assert.equal(app.bytesToHex(parser.digest), 'cd9f9d807dd53f75d138db55943421ba0d24da77369a79c704e32e0fd5562247');

    // The same bytes at a different offset do not open.
    const wrong = new app.AESGCMFrameParser({ key, bound: true, offset: 0 });
    await assert.rejects(wrong.push(stream));
  });

  async function boundStream(key, plain, frameSize, digest) {
    const frames = [];
    const seal = async (bytes, label, offset) => {
      const nonce = webcrypto.getRandomValues(new Uint8Array(12));
      const ct = new Uint8Array(await webcrypto.subtle.encrypt(
        { name: 'AES-GCM', iv: nonce, additionalData: app.frameAAD(label, offset) }, key, bytes));
      const frame = new Uint8Array(4 + 12 + ct.length);
      new DataView(frame.buffer).setUint32(0, 12 + ct.length, false);
      frame.set(nonce, 4);
      frame.set(ct, 16);
      frames.push(frame);
    };
    for (let off = 0; off < plain.length; off += frameSize) {
      await seal(plain.subarray(off, off + frameSize), 'beam-v2', off);
    }
    await seal(digest, 'beam-v2-end', plain.length);
    return frames;
  }

  test('parser rejects reordered, repeated and cut streams', async () => {
    const key = await webcrypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, true, ['encrypt', 'decrypt']);
    const plain = new Uint8Array(nodeCrypto.randomBytes(300));
    const digest = new Uint8Array(nodeCrypto.createHash('sha256').update(plain).digest());
    const f = await boundStream(key, plain, 100, digest); // 3 data frames + closing frame

    const run = async (frames) => {
      const out = [];
      const p = new app.AESGCMFrameParser({ key, onChunk: (c) => out.push(...c), bound: true, offset: 0 });
      await p.push(concat(frames));
      await p.finish();
      return { out, digest: p.digest };
    };

    const ok = await run(f);
    assert.deepEqual(ok.out, Array.from(plain));
    assert.deepEqual(Array.from(ok.digest), Array.from(digest));

    await assert.rejects(run([f[1], f[0], f[2], f[3]]));
    await assert.rejects(run([f[0], f[0], f[1], f[2], f[3]]));
    await assert.rejects(run([f[0], f[2], f[3]]));
    await assert.rejects(run([f[0], f[1], f[2]]), /closing frame/);
    await assert.rejects(run([f[0], f[1], f[2], f[3], f[2]]), /after the closing frame/);
    await assert.rejects(run([f[0], f[3]]));
  });

  test('a format 1 parser is unchanged and does not open format 2 frames', async () => {
    const key = await webcrypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, true, ['encrypt', 'decrypt']);
    const plain = new Uint8Array([1, 2, 3]);
    const f = await boundStream(key, plain, 100, new Uint8Array(32));
    const p = new app.AESGCMFrameParser(key, () => {});
    await assert.rejects(p.push(concat(f)));
  });
});
