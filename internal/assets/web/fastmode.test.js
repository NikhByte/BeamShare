const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const nodeCrypto = require('node:crypto');
const { JSDOM } = require('jsdom');

const htmlContent = fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8');

function loadApp(url) {
  const dom = new JSDOM(htmlContent, { url });
  const window = dom.window;
  window.crypto = nodeCrypto.webcrypto;
  global.window = window;
  global.document = window.document;
  global.crypto = nodeCrypto.webcrypto;
  global.navigator = window.navigator;
  global.location = window.location;
  global.URLSearchParams = window.URLSearchParams;
  global.TextDecoder = require('util').TextDecoder;
  window.localStorage = { getItem: () => null, setItem: () => {}, removeItem: () => {} };
  global.localStorage = window.localStorage;
  global.FileReader = window.FileReader;
  window.__BEAM_TEST_ENV__ = true;
  delete require.cache[require.resolve('./app.js')];
  return { app: require('./app.js'), window };
}

describe('Fast (not private) mode', () => {
  test('a fast link is recognised only without a key', () => {
    let { app } = loadApp('https://beam.example/?s=abc&token=t&fast=1');
    assert.equal(app.isFastLink(), true);
    ({ app } = loadApp('https://beam.example/?s=abc&token=t&fast=1#k=AAAA'));
    assert.equal(app.isFastLink(), false, 'a link with a key is never treated as fast');
    ({ app } = loadApp('https://beam.example/?s=abc&token=t&enc=relay#k=AAAA'));
    assert.equal(app.isFastLink(), false);
  });

  test('a fast relay link hands the file to the browser download with dl=1', () => {
    const { app } = loadApp('https://beam.example/?s=abc123&token=t&fast=1&backend=https%3A%2F%2Frelay.example');
    const href = new URL(app.nativeDownloadURL());
    assert.equal(href.origin, 'https://relay.example');
    assert.equal(href.pathname, '/api/download');
    assert.equal(href.searchParams.get('s'), 'abc123');
    assert.equal(href.searchParams.get('dl'), '1');
  });

  test('the done screen of a browser download offers a SHA-256 check of the picked file', async () => {
    const { app, window } = loadApp('https://beam.example/?s=abc&token=t&fast=1&backend=https%3A%2F%2Frelay.example');
    const bytes = nodeCrypto.randomBytes(5000);
    const sum = nodeCrypto.createHash('sha256').update(bytes).digest('hex');
    let metaDigest = sum;
    global.fetch = window.fetch = async (url) => {
      if (String(url).includes('/api/meta')) {
        return { ok: true, status: 200, json: async () => ({ name: 'p.jpg', size: bytes.length, sha256: metaDigest }) };
      }
      return { ok: false, status: 404 };
    };
    const { Blob } = require('node:buffer');
    assert.equal(await app.verifyPickedFile(new Blob([bytes])), 'match');
    assert.match(window.document.getElementById('verify-result').textContent, /matches/);

    metaDigest = '0'.repeat(64);
    assert.equal(await app.verifyPickedFile(new Blob([bytes])), 'mismatch');
    metaDigest = undefined;
    assert.equal(await app.verifyPickedFile(new Blob([bytes])), 'unchecked');
  });

  test('the browser sender in Fast mode publishes a plain session and a link without a key', async () => {
    const { app, window } = loadApp('https://beam.example/');
    let stateBody = null;
    let peerConnections = 0;
    global.RTCPeerConnection = window.RTCPeerConnection = function () { peerConnections++; };
    global.fetch = window.fetch = async (url, options) => {
      const u = String(url);
      if (u.includes('/relay/state')) stateBody = JSON.parse(options.body);
      if (u.includes('/poll')) return { ok: false, status: 404 };
      return { ok: true, status: 200, json: async () => ({ session: 'sess-fast', sender_token: 'tok', data_chunks: '1', data_pipeline: '4' }) };
    };
    app.handleSenderFileSelect({ name: 'photo.jpg', size: 2048, type: 'image/jpeg' });
    window.document.getElementById('sender-fast-mode').checked = true;
    await app.startSenderSharing();

    assert.equal(peerConnections, 0, 'no WebRTC in Fast mode');
    assert.equal(stateBody.offer, '');
    assert.equal(stateBody.meta.relay_encrypted, false);
    const link = new URL(window.document.getElementById('send-url-input').value);
    assert.equal(link.searchParams.get('fast'), '1');
    assert.equal(link.searchParams.get('enc'), null);
    assert.equal(link.hash, '');
    assert.equal(app.get_senderEncryptionKey(), null);
    assert.equal(window.document.getElementById('send-fast-warning').classList.contains('hidden'), false);
  });

  test('RelayWindow.startFull opens the whole window and a failure drops it to one', () => {
    const { app } = loadApp('https://beam.example/');
    const w = new app.RelayWindow(4, Date.now());
    w.startFull();
    assert.equal(w.size, 4);
    w.success(1000, Date.now() + 1000);
    assert.equal(w.size, 4);
    w.failure(Date.now());
    assert.equal(w.size, 1);
  });
});

describe('Short relay links', () => {
  test('the page takes the LAN address from the relay session and keeps the key', async () => {
    const { app, window } = loadApp('https://beam.example/?s=sess1&enc=relay#k=KEY');
    const local = 'http://192.168.1.5:8080/?token=lan-token';
    global.fetch = window.fetch = async (url) => {
      if (String(url).includes('/api/meta')) return { ok: true, status: 200, json: async () => ({ name: 'f', size: 1, local }) };
      return { ok: false, status: 404 };
    };
    assert.equal(await app.adoptLocalURLFromRelay(), local);
    const u = new URL(window.location.href);
    assert.equal(u.searchParams.get('local'), null, 'the LAN address is not written into the page URL');
    assert.equal(u.searchParams.get('s'), 'sess1');
    assert.equal(u.hash, '#k=KEY');
    assert.equal(app.linkParam('local'), local);
  });

  test('a relay without a LAN address, or a bad one, changes nothing', async () => {
    const { app, window } = loadApp('https://beam.example/?s=sess1&enc=relay#k=KEY');
    let local = 'javascript:alert(1)';
    global.fetch = window.fetch = async () => ({ ok: true, status: 200, json: async () => ({ local }) });
    assert.equal(await app.adoptLocalURLFromRelay(), null);
    local = undefined;
    assert.equal(await app.adoptLocalURLFromRelay(), null);
    assert.equal(new URL(window.location.href).searchParams.get('local'), null);
  });
});

// sealForTest seals like the Go sender (relay.SealSecret).
async function sealForTest(rawKey, label, text) {
  const key = await nodeCrypto.webcrypto.subtle.importKey('raw', rawKey, { name: 'AES-GCM' }, false, ['encrypt']);
  const iv = nodeCrypto.randomBytes(12);
  const ct = new Uint8Array(await nodeCrypto.webcrypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: new TextEncoder().encode('beam-secret:' + label) }, key, new TextEncoder().encode(text)));
  return Buffer.concat([iv, Buffer.from(ct)]).toString('base64url');
}

describe('Link secrets stay out of the relay and the page host', () => {
  test('the sealed LAN address and TURN servers open with the key from the fragment', async () => {
    const rawKey = nodeCrypto.randomBytes(32);
    const k = rawKey.toString('base64url');
    const { app, window } = loadApp('https://beam.example/?s=sess1&enc=relay#k=' + k);
    const local = 'http://192.168.1.5:8080/?token=lan-token';
    const ice = [{ urls: ['turn:turn.example:3478'], username: 'u', credential: 'secret' }];
    const meta = {
      name: 'f', size: 1,
      local_sealed: await sealForTest(rawKey, 'local', local),
      ice_sealed: await sealForTest(rawKey, 'ice', JSON.stringify(ice)),
    };
    global.fetch = window.fetch = async (url) => {
      if (String(url).includes('/api/meta')) return { ok: true, status: 200, json: async () => meta };
      return { ok: false, status: 404 };
    };
    assert.equal(await app.adoptLocalURLFromRelay(), local);
    assert.deepEqual(app.getIceServers({ iceServers: [{ urls: ['stun:x'] }] }), ice);
    assert.equal(window.location.search, '?s=sess1&enc=relay');
  });

  test('a value sealed for another label or key is refused', async () => {
    const rawKey = nodeCrypto.randomBytes(32);
    const { app } = loadApp('https://beam.example/?s=sess1&enc=relay#k=' + rawKey.toString('base64url'));
    const sealed = await sealForTest(rawKey, 'ice', 'http://192.168.1.5:8080/');
    await assert.rejects(app.openSealedSecret(sealed, 'local'));
    const other = await sealForTest(nodeCrypto.randomBytes(32), 'local', 'http://192.168.1.5:8080/');
    await assert.rejects(app.openSealedSecret(other, 'local'));
  });

  test('relay requests never carry the LAN token', async () => {
    const { app, window } = loadApp('https://beam.example/?s=sess1&enc=relay#k=KEY');
    const local = 'http://192.168.1.5:8080/?token=lan-token';
    global.fetch = window.fetch = async () => ({ ok: true, status: 200, json: async () => ({ local }) });
    await app.adoptLocalURLFromRelay();
    const path = app.apiPath('/api/meta');
    assert.ok(!path.includes('lan-token'), path);
    assert.ok(path.includes('s=sess1'), path);
  });

  test('Fast mode links carry the LAN address in the fragment as l=', () => {
    const local = 'http://192.168.1.5:8080/?token=lan-token';
    const { app } = loadApp('https://beam.example/?s=sess1&fast=1#l=' + encodeURIComponent(local));
    assert.equal(app.linkParam('local'), local);
    assert.equal(app.isFastLink(), true);
  });

  test('custom receiver links carry the sender address in the fragment', () => {
    const local = 'http://192.168.1.5:8080/?token=lan-token';
    const { app } = loadApp('https://receiver.example/?mode=webrtc#backend=' + encodeURIComponent(local));
    assert.equal(app.getBackendURL(), 'http://192.168.1.5:8080');
    assert.equal(app.getSessionToken(), 'lan-token');
    assert.equal(app.apiPath('/api/meta'), 'http://192.168.1.5:8080/api/meta?token=lan-token');
  });
});
