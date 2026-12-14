const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const nodeCrypto = require('node:crypto');
const { Blob, File } = require('node:buffer');
const { JSDOM } = require('jsdom');

const htmlContent = fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8');

function loadApp() {
  const dom = new JSDOM(htmlContent, { url: 'https://beam.example/' });
  const window = dom.window;
  window.crypto = nodeCrypto.webcrypto;
  global.window = window;
  global.document = window.document;
  global.crypto = nodeCrypto.webcrypto;
  global.navigator = window.navigator;
  global.location = window.location;
  global.URLSearchParams = window.URLSearchParams;
  global.TextDecoder = require('util').TextDecoder;
  global.TextEncoder = require('util').TextEncoder;
  global.File = File;
  global.URL.createObjectURL = () => 'blob:test';
  global.URL.revokeObjectURL = () => {};
  window.localStorage = { getItem: () => null, setItem: () => {}, removeItem: () => {} };
  global.localStorage = window.localStorage;
  window.__BEAM_TEST_ENV__ = true;
  delete require.cache[require.resolve('./app.js')];
  return { app: require('./app.js'), window };
}

const JPEG = (n, fill) => Buffer.concat([Buffer.from([0xFF, 0xD8, 0xFF, 0xE0]), Buffer.alloc(n - 4, fill)]);
const PNG = (n, fill) => Buffer.concat([Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]), Buffer.alloc(n - 8, fill)]);

describe('Photo bundles', () => {
  test('a bundle written by the Go sender splits into its photos', async () => {
    const { app } = loadApp();
    const stream = Buffer.from('4245414d50484f544f530001000000737b2276657273696f6e223a312c2270686f746f73223a5b7b226e616d65223a22612e6a7067222c2273697a65223a362c226d696d65223a22696d6167652f6a706567227d2c7b226e616d65223a22622e706e67222c2273697a65223a392c226d696d65223a22696d6167652f706e67227d5d7dffd8ff01020389504e470d0a1a0a09', 'hex');
    const photos = await app.splitPhotoBundle(new Blob([stream]));
    assert.deepEqual(photos.map((p) => [p.name, p.size, p.mime]), [['a.jpg', 6, 'image/jpeg'], ['b.png', 9, 'image/png']]);
    assert.deepEqual([...new Uint8Array(await photos[0].blob.arrayBuffer())], [0xff, 0xd8, 0xff, 1, 2, 3]);
    assert.equal(new Uint8Array(await photos[1].blob.arrayBuffer())[8], 9);
  });

  test('the browser sender builds the same format, refuses non-photos and renames repeats', async () => {
    const { app } = loadApp();
    const a = new File([JPEG(5000, 1)], 'IMG.jpg', { type: 'image/jpeg' });
    const b = new File([PNG(300, 2)], 'img.JPG', { type: 'image/png' });
    const bundle = await app.buildPhotoBundleFile([a, b]);
    assert.equal(bundle.name, '2 photos');
    assert.equal(bundle.photoCount, 2);
    const photos = await app.splitPhotoBundle(bundle);
    assert.deepEqual(photos.map((p) => p.name), ['IMG.jpg', 'img (2).JPG']);
    assert.equal(Buffer.compare(Buffer.from(await photos[0].blob.arrayBuffer()), JPEG(5000, 1)), 0);
    assert.equal(Buffer.compare(Buffer.from(await photos[1].blob.arrayBuffer()), PNG(300, 2)), 0);

    const txt = new File(['hello'], 'notes.txt', { type: 'text/plain' });
    await assert.rejects(app.buildPhotoBundleFile([a, txt]), /not a photo/);
    const renamed = new File(['%PDF-1.7 not an image'], 'fake.jpg', { type: 'image/jpeg' });
    await assert.rejects(app.buildPhotoBundleFile([a, renamed]), /not a photo/);
  });

  test('a cut or altered bundle is refused', async () => {
    const { app } = loadApp();
    const bundle = await app.buildPhotoBundleFile([
      new File([JPEG(100, 1)], 'a.jpg'), new File([JPEG(100, 2)], 'b.jpg'),
    ]);
    const bytes = Buffer.from(await bundle.arrayBuffer());
    await assert.rejects(app.splitPhotoBundle(new Blob([bytes.subarray(0, bytes.length - 1)])), /does not match/);
    const notBundle = Buffer.from(bytes);
    notBundle[0] = 0x41;
    await assert.rejects(app.splitPhotoBundle(new Blob([notBundle])), /not a photo bundle/);
  });

  test('progress names the photo being received', async () => {
    const { app } = loadApp();
    const bundle = await app.buildPhotoBundleFile([
      new File([JPEG(1000, 1)], 'a.jpg'), new File([JPEG(1000, 2)], 'b.jpg'), new File([JPEG(1000, 3)], 'c.jpg'),
    ]);
    const bytes = new Uint8Array(await bundle.arrayBuffer());
    const seen = [];
    const progress = app.createPhotoProgress((i, n) => seen.push(`${i + 1}/${n}`));
    let received = 0;
    for (let off = 0; off < bytes.length; off += 97) {
      const piece = bytes.subarray(off, Math.min(bytes.length, off + 97));
      received += piece.length;
      progress.feed(piece, received);
    }
    assert.deepEqual(seen, ['1/3', '2/3', '3/3']);
  });

  test('the done screen shows a grid and offers the share sheet when it can take files', async () => {
    const { app, window } = loadApp();
    for (const nav of [window.navigator, globalThis.navigator]) {
      Object.defineProperty(nav, 'share', { value: async () => {}, configurable: true });
      Object.defineProperty(nav, 'canShare', { value: ({ files }) => files.length === 2, configurable: true });
    }
    const bundle = await app.buildPhotoBundleFile([new File([JPEG(100, 1)], 'a.jpg'), new File([JPEG(100, 2)], 'b.jpg')]);
    await app.showPhotoBundle(bundle);
    const doc = window.document;
    assert.equal(doc.querySelectorAll('#photo-grid .photo-item').length, 2);
    assert.equal(doc.getElementById('photo-results').classList.contains('hidden'), false);
    assert.equal(doc.getElementById('btn-photos-share').classList.contains('hidden'), false);
    assert.equal(doc.getElementById('photo-count').textContent, '2 photos');
  });

  test('several files picked in the browser sender that are not all photos are refused with a message', async () => {
    const { app, window } = loadApp();
    await app.handleSenderFiles([new File([JPEG(100, 1)], 'a.jpg'), new File(['x'], 'b.txt')]);
    const err = window.document.getElementById('send-pick-error');
    assert.equal(err.classList.contains('hidden'), false);
    assert.match(err.textContent, /all photos/);
  });
});
