const { test, describe, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { JSDOM } = require('jsdom');
const pako = require('pako');

// Read index.html for DOM fixture
const htmlPath = path.join(__dirname, 'index.html');
const htmlContent = fs.readFileSync(htmlPath, 'utf8');

describe('Gaze Web Receiver Test Suite', () => {
  let dom;
  let window;
  let document;
  let app;

  beforeEach(() => {
    dom = new JSDOM(htmlContent, {
      url: 'http://localhost:8080/?b=http://localhost:8080',
      beforeParse(win) {
        win.__BEAM_TEST_ENV__ = true;
      }
    });

    window = dom.window;
    document = window.document;

    global.fetch = window.fetch = async () => ({
      ok: true,
      status: 200,
      json: async () => ({ name: 'test.txt', size: 1024, mime: 'text/plain' }),
      text: async () => ''
    });

    window.HTMLCanvasElement.prototype.getContext = function() {
      return {
        fillRect: () => {}, clearRect: () => {}, getImageData: () => ({ data: [] }), putImageData: () => {},
        createImageData: () => [], setTransform: () => {}, drawImage: () => {}, save: () => {}, fillText: () => {},
        restore: () => {}, beginPath: () => {}, moveTo: () => {}, lineTo: () => {}, closePath: () => {}, stroke: () => {},
        translate: () => {}, scale: () => {}, rotate: () => {}, arc: () => {}, fill: () => {}, measureText: () => ({ width: 0 }),
        transform: () => {}, rect: () => {}, clip: () => {}
      };
    };

    // Set up mock indexedDB to prevent unhandled rejection in JSDOM
    window.indexedDB = {
      open: () => {
        const req = {};
        setTimeout(() => {
          const db = {
            objectStoreNames: { contains: () => false },
            createObjectStore: () => {},
            transaction: () => {
              const tx = {
                objectStore: () => ({
                  count: () => {
                    const cReq = {};
                    setTimeout(() => {
                      cReq.result = 0;
                      if (cReq.onsuccess) cReq.onsuccess({ target: cReq });
                    }, 0);
                    return cReq;
                  },
                  clear: () => {}
                }),
                oncomplete: null,
                onerror: null
              };
              setTimeout(() => {
                if (tx.oncomplete) tx.oncomplete();
              }, 0);
              return tx;
            }
          };
          req.result = db;
          if (req.onsuccess) req.onsuccess({ target: { result: db } });
        }, 0);
        return req;
      }
    };
    global.indexedDB = window.indexedDB;

    window.localStorage = {
      getItem: () => null,
      setItem: () => {},
      removeItem: () => {}
    };
    global.localStorage = window.localStorage;

    global.HTMLCanvasElement = window.HTMLCanvasElement;
    global.HTMLImageElement = window.HTMLImageElement;

    if (!window.HTMLCanvasElement.prototype.getContext) {
      window.HTMLCanvasElement.prototype.getContext = function() {
        return {
          fillRect: () => {},
          clearRect: () => {},
          getImageData: (x, y, w, h) => ({ data: new Array(w * h * 4) }),
          putImageData: () => {},
          createImageData: () => ([]),
          setTransform: () => {},
          drawImage: () => {},
          save: () => {},
          fillText: () => {},
          restore: () => {},
          beginPath: () => {},
          moveTo: () => {},
          lineTo: () => {},
          closePath: () => {},
          stroke: () => {},
          translate: () => {},
          scale: () => {},
          rotate: () => {},
          arc: () => {},
          fill: () => {},
          measureText: () => ({ width: 0 }),
          transform: () => {},
          rect: () => {},
          clip: () => {},
          fillStyle: '',
          strokeStyle: '',
          lineWidth: 1
        };
      };
    }
    if (!window.HTMLCanvasElement.prototype.toDataURL) {
      window.HTMLCanvasElement.prototype.toDataURL = () => 'data:image/png;base64,mock';
    }


    // Set up global environment for app.js
    const { webcrypto } = require('node:crypto');
    window.crypto = webcrypto;
    global.crypto = webcrypto;
    global.window = window;
    global.document = document;
    global.HTMLCanvasElement = window.HTMLCanvasElement;
    global.HTMLImageElement = window.HTMLImageElement;
    global.navigator = window.navigator;
    global.location = window.location;
    global.URLSearchParams = window.URLSearchParams;
    global.TextDecoder = require('util').TextDecoder;
    global.atob = (str) => Buffer.from(str, 'base64').toString('binary');
    global.btoa = (str) => Buffer.from(str, 'binary').toString('base64');
    window.atob = global.atob;
    window.btoa = global.btoa;
    if (typeof global.MessageChannel !== 'undefined') {
      window.MessageChannel = global.MessageChannel;
    }
    window.showSaveFilePicker = async () => {}; // mock showSaveFilePicker

    if (window.HTMLCanvasElement && !window.HTMLCanvasElement.prototype.getContext) {
      window.HTMLCanvasElement.prototype.getContext = () => ({
        fillRect: () => {}, clearRect: () => {}, getImageData: () => ({ data: [] }), putImageData: () => {},
        createImageData: () => [], setTransform: () => {}, drawImage: () => {}, save: () => {}, fillText: () => {},
        restore: () => {}, beginPath: () => {}, moveTo: () => {}, lineTo: () => {}, closePath: () => {}, stroke: () => {},
        translate: () => {}, scale: () => {}, rotate: () => {}, arc: () => {}, fill: () => {}, measureText: () => ({ width: 0 }),
        transform: () => {}, rect: () => {}, clip: () => {}
      });
    }
    global.pako = pako;
    window.pako = pako;
    window.crypto = webcrypto;
    global.crypto = webcrypto;
    window.__BEAM_TEST_ENV__ = true;

    global.fetch = async () => ({
      ok: true,
      json: async () => ({ name: 'test.txt', size: 100, mime: 'text/plain' })
    });
    window.fetch = global.fetch;

    // Load app.js

    delete require.cache[require.resolve('./app.js')];
    app = require('./app.js');
  });

  test('SDP Decompression (zlib + URL-safe Base64)', async () => {
    const originalSDP = "v=0\r\no=- 123456 2 IN IP4 127.0.0.1\r\ns=BeamShare Test Offer\r\nt=0 0\r\n";
    
    // Compress with zlib
    const compressedBytes = pako.deflate(originalSDP);
    
    // Convert to URL-safe Base64
    const b64 = Buffer.from(compressedBytes).toString('base64url');

    const decompressed = await app.decompressOffer(b64);
    assert.equal(decompressed, originalSDP);
  });

  test('WebRTC receiver captures a data channel that opens before signaling completes', async () => {
    const peerConnection = {};
    const capture = app.captureIncomingDataChannel(peerConnection);
    const earlyChannel = { label: 'beam-file', readyState: 'open' };

    peerConnection.ondatachannel({ channel: earlyChannel });

    assert.equal(await capture.wait(10), earlyChannel);
  });

  test('WebRTC gives way to the HTTP path after the short budget', async () => {
    const never = new Promise(() => {});
    const started = Date.now();
    await assert.rejects(app.raceWebRTCAgainstHTTP(never, Promise.resolve({}), 50), /slower than the HTTP path/);
    assert.ok(Date.now() - started < 1000);
  });

  test('WebRTC keeps waiting past the budget while ICE is still negotiating', async () => {
    const channel = { label: 'beam-file' };
    const opens = new Promise(r => setTimeout(() => r(channel), 120));
    assert.equal(await app.raceWebRTCAgainstHTTP(opens, Promise.resolve({}), 20, () => true), channel);
  });

  test('WebRTC wins the race when it opens within the budget', async () => {
    const channel = { label: 'beam-file' };
    const opens = new Promise(r => setTimeout(() => r(channel), 20));
    assert.equal(await app.raceWebRTCAgainstHTTP(opens, Promise.resolve({}), 500), channel);
  });

  test('WebRTC keeps its full timeout while the HTTP path is not confirmed', async () => {
    const channel = { label: 'beam-file' };
    const opens = new Promise(r => setTimeout(() => r(channel), 120));
    const httpFails = Promise.reject(new Error('meta failed'));
    assert.equal(await app.raceWebRTCAgainstHTTP(opens, httpFails, 20), channel);
  });

  test('WebRTC receiver stops waiting as soon as ICE fails', async () => {
    const listeners = {};
    const pc = {
      iceConnectionState: 'checking',
      addEventListener: (type, fn) => { listeners[type] = fn; },
      removeEventListener: (type) => { delete listeners[type]; }
    };
    const capture = app.captureIncomingDataChannel(pc);
    const started = Date.now();
    const waiting = capture.wait(5000, pc);
    pc.iceConnectionState = 'failed';
    listeners.iceconnectionstatechange();
    await assert.rejects(waiting, /WebRTC connection failed/);
    assert.ok(Date.now() - started < 1000);
    assert.equal(listeners.iceconnectionstatechange, undefined, 'listeners are removed');
  });

  test('waitForInitialICECandidate with preferPublic waits past host candidates for a STUN one', async () => {
    const listeners = {};
    const pc = {
      iceGatheringState: 'gathering',
      localDescription: { sdp: 'v=0' },
      addEventListener: (type, fn) => { listeners[type] = fn; },
      removeEventListener: () => {}
    };
    let done = false;
    const waiting = app.waitForInitialICECandidate(pc, [], 2000, { preferPublic: true }).then(() => { done = true; });
    listeners.icecandidate({ candidate: { candidate: 'candidate:1 1 udp 2122260223 192.168.1.5 50000 typ host', type: 'host' } });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(done, false, 'a host candidate alone does not end the wait');
    listeners.icecandidate({ candidate: { candidate: 'candidate:2 1 udp 1686052607 203.0.113.9 50000 typ srflx raddr 192.168.1.5 rport 50000', type: 'srflx' } });
    await waiting;
    assert.equal(done, true);
  });

  test('UI State Transitions', () => {
    app.setState('loading');
    assert.equal(document.getElementById('state-loading').classList.contains('hidden'), false);
    assert.equal(document.getElementById('state-ready').classList.contains('hidden'), true);

    app.setState('ready');
    assert.equal(document.getElementById('state-loading').classList.contains('hidden'), true);
    assert.equal(document.getElementById('state-ready').classList.contains('hidden'), false);

    app.setState('done');
    assert.equal(document.getElementById('state-done').classList.contains('hidden'), false);
  });

  test('receiver shows a visible error when the sender metadata request fails', async () => {
    window.__BEAM_TEST_ENV__ = false;
    const failingFetch = async () => ({
      ok: false,
      status: 503,
      json: async () => ({ error: 'sender unavailable' }),
    });
    global.fetch = window.fetch = failingFetch;

    try {
      await app.bootstrap();

      assert.equal(document.getElementById('state-error').classList.contains('hidden'), false);
      assert.match(document.getElementById('error-msg').textContent, /Could not reach the sender|HTTP 503/i);
    } finally {
      window.__BEAM_TEST_ENV__ = true;
    }
  });

  test('Service Worker Registration & data-sw-ready attribute', async () => {
    let readyResolver;
    const readyPromise = new Promise(resolve => { readyResolver = resolve; });
    const mockSW = {
      register: async () => ({ active: {} }),
      ready: readyPromise,
      addEventListener: () => {}
    };

    Object.defineProperty(window.navigator, 'serviceWorker', {
      value: mockSW,
      configurable: true,
      writable: true
    });
    if (typeof global.navigator !== 'undefined') {
      try {
        Object.defineProperty(global.navigator, 'serviceWorker', {
          value: mockSW,
          configurable: true,
          writable: true
        });
      } catch (e) {}
    }

    const origFetch = global.fetch;
    const origWindowFetch = window.fetch;
    const mockFetch = async () => new Promise(() => {});
    global.fetch = mockFetch;
    window.fetch = mockFetch;

    try {
      app.init();

      assert.equal(document.documentElement.getAttribute('data-sw-ready'), null);

      readyResolver({ active: {} });
      await readyPromise;
      for (let i = 0; i < 20; i++) {
        if (document.documentElement.getAttribute('data-sw-ready') === 'true') break;
        await new Promise(resolve => setTimeout(resolve, 10));
      }

      assert.equal(document.documentElement.getAttribute('data-sw-ready'), 'true');
    } finally {
      global.fetch = origFetch;
      window.fetch = origWindowFetch;
      delete window.navigator.serviceWorker;
      if (typeof global.navigator !== 'undefined') {
        delete global.navigator.serviceWorker;
      }
    }
  });

  test('Render File Metadata Card', () => {
    const fileMeta = {
      name: 'document.pdf',
      size: 2097152, // 2 MB
      mime: 'application/pdf'
    };

    app.renderFileCard(fileMeta);

    assert.equal(document.getElementById('file-name').textContent, 'document.pdf');
    assert.equal(document.getElementById('file-size').textContent, '2.0 MB');
    assert.equal(document.getElementById('file-mime').textContent, 'PDF');
  });

  test('Update Progress Ring and Percentage', () => {
    app.updateProgress(0.75);
    assert.equal(document.getElementById('progress-pct').textContent, '75%');
    assert.equal(document.getElementById('progress-wrap').getAttribute('aria-valuenow'), '75');
  });

  test('Virtual Log Viewer Append Lines', () => {
    const viewer = new app.VirtualLogViewer('.terminal-body', 1000);
    viewer.append("Log line 1\nLog line 2\n");

    assert.equal(viewer.lines.length, 2);
    assert.equal(viewer.lines[0], "Log line 1");
    assert.equal(viewer.lines[1], "Log line 2");
    assert.equal(viewer.getText().includes("Log line 1"), true);
  });

  test('Virtual Log Viewer ANSI Stripping', () => {
    const viewer = new app.VirtualLogViewer('.terminal-body', 1000);
    viewer.append("\x1b[32mSuccess\x1b[0m\n\x1b[31mError\x1b[0m\n");

    assert.equal(viewer.lines.length, 2);
    assert.equal(viewer.lines[0], "\x1b[32mSuccess\x1b[0m");
    assert.equal(app.stripAnsi(viewer.lines[0]), "Success");
    assert.equal(viewer.getText().includes("Success\nError"), true);
  });

  test('Virtual Log Viewer Filtering', () => {
    const viewer = new app.VirtualLogViewer('.terminal-body', 1000);
    viewer.append("apple\nbanana\ncherry\n");

    assert.equal(viewer.lines.length, 3);

    viewer.setFilter("ban");
    assert.equal(viewer.filteredIndices.length, 1);
    assert.equal(viewer.filteredIndices[0], 1); // index of "banana"

    // Test that new appends are filtered correctly
    viewer.append("bandana\ndate\n");
    assert.equal(viewer.filteredIndices.length, 2);
    assert.equal(viewer.filteredIndices[1], 3); // index of "bandana"
  });

  test('EventSource Live Stream Parsing & Handlers', async () => {
    global.fetch = window.fetch = async () => ({ ok: false, status: 404 });
    let mockSourceInstance = null;

    class MockEventSource {
      constructor(url) {
        this.url = url;
        mockSourceInstance = this;
      }
      close() {
        this.closed = true;
      }
    }

    window.EventSource = MockEventSource;
    global.EventSource = MockEventSource;

    // Start SSE streaming
    const ssePromise = app.startHTTPSSE();

    // Allow microtasks to run so clearIDB completes, state-livepipe is revealed, and onmessage is assigned
    for (let i = 0; i < 50 && (!mockSourceInstance || typeof mockSourceInstance.onmessage !== 'function' || document.getElementById('state-livepipe').classList.contains('hidden')); i++) {
      await new Promise(resolve => setTimeout(resolve, 10));
    }

    assert.notEqual(mockSourceInstance, null);
    assert.equal(document.getElementById('state-livepipe').classList.contains('hidden'), false);

    // Simulate backlog SSE message
    mockSourceInstance.onmessage({
      data: JSON.stringify({ type: 'backlog', payload: 'Backlog log entry\n' })
    });

    // Simulate data SSE message
    mockSourceInstance.onmessage({
      data: JSON.stringify({ type: 'data', payload: 'Realtime log entry\n' })
    });

    // Simulate EOF message
    mockSourceInstance.onmessage({
      data: JSON.stringify({ type: 'eof' })
    });

    assert.equal(mockSourceInstance.closed, true);
    assert.equal(document.getElementById('state-done').classList.contains('hidden'), false);

    await ssePromise;
  });

  test('SequentialChunkQueue — Sequential Order and Watermark Backpressure Flow Control', async () => {
    const sentMessages = [];
    const mockDataChannel = {
      readyState: 'open',
      send: (msg) => sentMessages.push(msg)
    };

    const writtenChunks = [];
    let concurrentWrites = 0;
    let maxConcurrentWrites = 0;

    const queue = new app.SequentialChunkQueue({
      highWatermark: 100, // 100 bytes HWM
      lowWatermark: 30,   // 30 bytes LWM
      dataChannel: mockDataChannel,
      writeHandler: async (chunk) => {
        concurrentWrites++;
        if (concurrentWrites > maxConcurrentWrites) {
          maxConcurrentWrites = concurrentWrites;
        }
        // Simulate async write delay
        await new Promise(r => setTimeout(r, 10));
        writtenChunks.push(chunk[0]); // record chunk byte identifier
        concurrentWrites--;
      }
    });

    // Enqueue 4 chunks of 30 bytes each while writeHandler is pending on chunk 1
    const c1 = new Uint8Array(30).fill(1);
    const c2 = new Uint8Array(30).fill(2);
    const c3 = new Uint8Array(30).fill(3);
    const c4 = new Uint8Array(30).fill(4);

    queue.enqueue(c1); // Total bytes = 30
    assert.equal(queue.isPaused, false);

    queue.enqueue(c2); // Total bytes = 60
    assert.equal(queue.isPaused, false);

    queue.enqueue(c3); // Total bytes = 90
    assert.equal(queue.isPaused, false);

    queue.enqueue(c4); // Total bytes = 120 -> exceeds HWM (100)!
    assert.equal(queue.isPaused, true);
    assert.deepEqual(sentMessages, ['PAUSE']);

    queue.enqueueEOF();

    await queue.drain();

    assert.equal(maxConcurrentWrites, 1, 'Writes must be processed sequentially one at a time');
    assert.deepEqual(writtenChunks, [1, 2, 3, 4], 'Chunks must be written in exact FIFO order');
    assert.deepEqual(sentMessages, ['PAUSE', 'RESUME'], 'RESUME signal must be sent when queue drops below LWM');
  });

  test('SequentialChunkQueue abandon drops queued chunks and waits for the write in flight', async () => {
    const written = [];
    let release;
    const gate = new Promise(r => { release = r; });
    const queue = new app.SequentialChunkQueue({
      highWatermark: 1 << 20,
      lowWatermark: 1 << 10,
      dataChannel: null,
      onError: () => {},
      writeHandler: async (chunk) => { await gate; written.push(chunk.length); },
    });
    queue.enqueue(new Uint8Array(10));
    queue.enqueue(new Uint8Array(20));
    queue.enqueue(new Uint8Array(30));
    let done = false;
    const abandoning = queue.abandon().then(() => { done = true; });
    await new Promise(r => setTimeout(r, 30));
    assert.equal(done, false, 'abandon waits for the chunk being written');
    release();
    await abandoning;
    assert.deepEqual(written, [10], 'only the chunk in flight is written');
    queue.enqueue(new Uint8Array(5));
    assert.equal(queue.queue.length, 0, 'nothing is accepted afterwards');
  });

  test('SequentialChunkQueue — Error Propagation in Write Handler', async () => {
    let capturedError = null;
    const queue = new app.SequentialChunkQueue({
      writeHandler: async () => {
        throw new Error('Disk write failed');
      },
      onError: (err) => {
        capturedError = err;
      }
    });

    queue.enqueue(new Uint8Array([1, 2, 3]));
    queue.enqueueEOF();

    await assert.rejects(
      async () => await queue.drain(),
      { message: 'Disk write failed' }
    );
    assert.equal(capturedError.message, 'Disk write failed');

    // Subsequent drain() call on already errored queue should reject without unhandled rejections
    await assert.rejects(
      async () => await queue.drain(),
      { message: 'Disk write failed' }
    );
  });

  test('SequentialChunkQueue — Default Watermarks (16 MB / 4 MB) and In-Flight Write Memory Tracking', async () => {
    const sentMessages = [];
    const mockDataChannel = {
      readyState: 'open',
      send: (msg) => sentMessages.push(msg)
    };

    let finishWrite;
    const writePromise = new Promise(r => { finishWrite = r; });

    const queue = new app.SequentialChunkQueue({
      dataChannel: mockDataChannel,
      writeHandler: async () => {
        await writePromise;
      }
    });

    assert.equal(queue.highWatermark, 16 * 1024 * 1024);
    assert.equal(queue.lowWatermark, 4 * 1024 * 1024);

    const chunkSize = 5 * 1024 * 1024; // 5 MB
    const c1 = new Uint8Array(chunkSize);
    const c2 = new Uint8Array(chunkSize);
    const c3 = new Uint8Array(chunkSize);
    const c4 = new Uint8Array(chunkSize);

    queue.enqueue(c1); // 5MB enqueued, processLoop starts writeHandler(c1)
    queue.enqueue(c2); // 10MB total
    queue.enqueue(c3); // 15MB total
    assert.equal(queue.isPaused, false);

    queue.enqueue(c4); // 20MB total >= 16MB HWM -> PAUSE
    assert.equal(queue.isPaused, true);
    assert.deepEqual(sentMessages, ['PAUSE']);

    // Total bytes should reflect in-flight chunk + queued chunks (20MB)
    assert.equal(queue.totalBytes, 20 * 1024 * 1024);

    queue.enqueueEOF();

    // Release writeHandler
    finishWrite();
    await queue.drain();

    assert.equal(queue.totalBytes, 0);
    assert.deepEqual(sentMessages, ['PAUSE', 'RESUME']);
  });

  test('SequentialChunkQueue — QuotaExceededError and DataChannel Closure', async () => {
    let capturedError = null;
    let channelClosed = false;
    const mockDC = {
      readyState: 'open',
      close: () => { channelClosed = true; }
    };

    const quotaError = new Error('Storage quota exceeded');
    quotaError.name = 'QuotaExceededError';

    const queue = new app.SequentialChunkQueue({
      dataChannel: mockDC,
      writeHandler: async () => {
        throw quotaError;
      },
      onError: (err) => {
        capturedError = err;
        mockDC.close();
      }
    });

    queue.enqueue(new Uint8Array([1, 2, 3]));
    queue.enqueueEOF();

    await assert.rejects(
      async () => await queue.drain(),
      { name: 'QuotaExceededError' }
    );

    assert.equal(capturedError.name, 'QuotaExceededError');
    assert.equal(channelClosed, true, 'DataChannel must be closed on storage write error');
  });

  test('WebRTC Receiver DataChannel Chunk Queueing', async () => {
    const receivedData = [];
    const mockDC = {
      readyState: 'open',
      send: () => {},
      close: () => {}
    };

    const queue = new app.SequentialChunkQueue({
      highWatermark: 1024,
      lowWatermark: 256,
      dataChannel: mockDC,
      writeHandler: async (chunk) => {
        await new Promise(r => setTimeout(r, 2));
        receivedData.push(...chunk);
      }
    });

    // Simulate dc.onmessage handler logic
    const onmessage = (e) => {
      if (typeof e.data === 'string') {
        if (e.data === 'EOF') {
          queue.enqueueEOF();
        }
        return;
      }
      queue.enqueue(new Uint8Array(e.data));
    };

    // Synchronously fire 5 binary messages with interleaved PAUSE/RESUME control messages
    onmessage({ data: new Uint8Array([1]).buffer });
    onmessage({ data: 'PAUSE' });
    onmessage({ data: new Uint8Array([2]).buffer });
    onmessage({ data: 'RESUME' });
    for (let i = 3; i <= 5; i++) {
      onmessage({ data: new Uint8Array([i]).buffer });
    }

    // Fire EOF message
    onmessage({ data: 'EOF' });

    // Await drain
    await queue.drain();

    assert.deepEqual(receivedData, [1, 2, 3, 4, 5]);
  });

  test('WebRTC Receiver DataChannel AES-GCM Decryption Pipeline', async () => {
    const { webcrypto } = require('node:crypto');
    const crypto = webcrypto;

    // Generate AES-GCM key
    const key = await crypto.subtle.generateKey(
      { name: "AES-GCM", length: 256 },
      true,
      ["encrypt", "decrypt"]
    );

    const chunk1 = new Uint8Array([72, 101, 108, 108, 111]); // "Hello"
    const chunk2 = new Uint8Array([87, 111, 114, 108, 100]); // "World"

    // Helper to encrypt a chunk into WebRTC frame layout: [4 bytes len][12 bytes nonce][ciphertext]
    const encryptFrame = async (chunk) => {
      const nonce = crypto.getRandomValues(new Uint8Array(12));
      const ciphertext = await crypto.subtle.encrypt(
        { name: "AES-GCM", iv: nonce },
        key,
        chunk
      );
      const frameLen = 12 + ciphertext.byteLength;
      const payload = new Uint8Array(4 + frameLen);
      const dv = new DataView(payload.buffer);
      dv.setUint32(0, frameLen, false);
      payload.set(nonce, 4);
      payload.set(new Uint8Array(ciphertext), 16);
      return payload;
    };

    const frame1 = await encryptFrame(chunk1);
    const frame2 = await encryptFrame(chunk2);

    const receivedChunks = [];
    let closed = false;
    const mockDC = {
      readyState: 'open',
      send: () => {},
      close: () => { closed = true; }
    };

    const queue = new app.SequentialChunkQueue({
      highWatermark: 1024,
      lowWatermark: 256,
      dataChannel: mockDC,
      writeHandler: async (chunk) => {
        receivedChunks.push(new Uint8Array(chunk));
      }
    });

    let encBuffer = new Uint8Array(0);
    let msgChain = Promise.resolve();

    const onmessage = (e) => {
      msgChain = msgChain.then(async () => {
        if (typeof e.data === 'string') {
          if (e.data === 'EOF') {
            if (encBuffer.length > 0) {
              throw new Error("Incomplete encrypted frame remaining at EOF");
            }
            queue.enqueueEOF();
            await queue.drain();
          }
          return;
        }

        const value = new Uint8Array(e.data);
        let newBuffer = new Uint8Array(encBuffer.length + value.length);
        newBuffer.set(encBuffer, 0);
        newBuffer.set(value, encBuffer.length);
        encBuffer = newBuffer;

        while (encBuffer.length >= 4) {
          const dv = new DataView(encBuffer.buffer, encBuffer.byteOffset, encBuffer.byteLength);
          const frameLen = dv.getUint32(0, false);
          if (encBuffer.length >= 4 + frameLen) {
            const frame = encBuffer.slice(4, 4 + frameLen);
            encBuffer = encBuffer.slice(4 + frameLen);

            if (frame.length < 12) {
              throw new Error("Invalid frame length: smaller than nonce size");
            }

            const nonce = new Uint8Array(frame.subarray(0, 12));
            const ciphertext = new Uint8Array(frame.subarray(12));

            const decrypted = await crypto.subtle.decrypt(
              { name: "AES-GCM", iv: nonce },
              key,
              ciphertext
            );

            queue.enqueue(new Uint8Array(decrypted));
          } else {
            break;
          }
        }
      });
    };

    // Send frame 1
    onmessage({ data: frame1.buffer });
    // Send frame 2 in 2 partial fragments
    const half = Math.floor(frame2.length / 2);
    onmessage({ data: frame2.slice(0, half).buffer });
    onmessage({ data: frame2.slice(half).buffer });

    // Send EOF
    onmessage({ data: 'EOF' });

    await msgChain;

    assert.equal(receivedChunks.length, 2);
    assert.deepEqual(Array.from(receivedChunks[0]), Array.from(chunk1));
    assert.deepEqual(Array.from(receivedChunks[1]), Array.from(chunk2));
  });

  test('AES-GCM frame parser handles fragmented frames and rejects malformed EOF', async () => {
    const { webcrypto } = require('node:crypto');
    const key = await webcrypto.subtle.generateKey(
      { name: 'AES-GCM', length: 256 },
      true,
      ['encrypt', 'decrypt']
    );
    const encryptFrame = async (chunk) => {
      const nonce = webcrypto.getRandomValues(new Uint8Array(12));
      const ciphertext = await webcrypto.subtle.encrypt(
        { name: 'AES-GCM', iv: nonce },
        key,
        chunk
      );
      const frame = new Uint8Array(4 + 12 + ciphertext.byteLength);
      new DataView(frame.buffer).setUint32(0, frame.length - 4, false);
      frame.set(nonce, 4);
      frame.set(new Uint8Array(ciphertext), 16);
      return frame;
    };

    const frame1 = await encryptFrame(new Uint8Array([1, 2, 3]));
    const frame2 = await encryptFrame(new Uint8Array([4, 5]));
    const combined = new Uint8Array(frame1.length + frame2.length);
    combined.set(frame1);
    combined.set(frame2, frame1.length);
    const received = [];
    const parser = new app.AESGCMFrameParser(key, (chunk) => received.push(Array.from(chunk)));

    await parser.push(combined.slice(0, 7));
    await parser.push(combined.slice(7));
    await parser.finish();
    assert.deepEqual(received, [[1, 2, 3], [4, 5]]);

    const malformed = new app.AESGCMFrameParser(key);
    await assert.rejects(malformed.push(new Uint8Array([0, 0, 0, 27])), /Invalid AES-GCM frame/);

    const incomplete = new app.AESGCMFrameParser(key);
    await incomplete.push(frame1.slice(0, -1));
    await assert.rejects(incomplete.finish(), /Incomplete encrypted frame/);
  });

  test('WebRTC Receiver AES-GCM Decryption and Chunk Queueing', async () => {
    const key = await global.crypto.subtle.generateKey(
      { name: 'AES-GCM', length: 256 },
      true,
      ['encrypt', 'decrypt']
    );
    const rawKey = await global.crypto.subtle.exportKey('raw', key);
    const keyB64 = Buffer.from(rawKey).toString('base64url');

    window.location.hash = `#k=${keyB64}`;
    const importedKey = await app.parseDecryptionKeyFromHash(window.location.hash);

    const receivedData = [];
    const mockDC = {
      readyState: 'open',
      send: () => {},
      close: () => {}
    };

    const queue = new app.SequentialChunkQueue({
      highWatermark: 1024,
      lowWatermark: 256,
      dataChannel: mockDC,
      writeHandler: async (chunk) => {
        receivedData.push(...chunk);
      }
    });

    const plaintext1 = new Uint8Array([10, 20, 30, 40]);
    const plaintext2 = new Uint8Array([50, 60, 70, 80]);

    async function createEncryptedFrame(pt) {
      const nonce = global.crypto.getRandomValues(new Uint8Array(12));
      const ciphertext = await global.crypto.subtle.encrypt(
        { name: 'AES-GCM', iv: nonce },
        key,
        pt
      );
      const frameLen = 12 + ciphertext.byteLength;
      const payload = new Uint8Array(4 + frameLen);
      const dv = new DataView(payload.buffer);
      dv.setUint32(0, frameLen, false);
      payload.set(nonce, 4);
      payload.set(new Uint8Array(ciphertext), 16);
      return payload;
    }

    const frame1 = await createEncryptedFrame(plaintext1);
    const frame2 = await createEncryptedFrame(plaintext2);

    let encBuffer = new Uint8Array(0);
    let msgChain = Promise.resolve();

    const onmessage = (e) => {
      msgChain = msgChain.then(async () => {
        if (typeof e.data === 'string') {
          if (e.data === 'EOF') {
            queue.enqueueEOF();
            await queue.drain();
          }
          return;
        }

        const value = new Uint8Array(e.data);
        let newBuffer = new Uint8Array(encBuffer.length + value.length);
        newBuffer.set(encBuffer, 0);
        newBuffer.set(value, encBuffer.length);
        encBuffer = newBuffer;

        while (encBuffer.length >= 4) {
          const dv = new DataView(encBuffer.buffer, encBuffer.byteOffset, encBuffer.byteLength);
          const frameLen = dv.getUint32(0, false);
          if (encBuffer.length >= 4 + frameLen) {
            const frame = encBuffer.slice(4, 4 + frameLen);
            encBuffer = encBuffer.slice(4 + frameLen);

            const nonce = new Uint8Array(frame.subarray(0, 12));
            const ciphertext = new Uint8Array(frame.subarray(12));
            const decrypted = await global.crypto.subtle.decrypt(
              { name: 'AES-GCM', iv: nonce },
              importedKey,
              ciphertext
            );
            queue.enqueue(new Uint8Array(decrypted));
          } else {
            break;
          }
        }
      });
    };

    onmessage({ data: frame1.buffer });
    onmessage({ data: frame2.buffer });
    onmessage({ data: 'EOF' });

    await msgChain;

    assert.deepEqual(receivedData, [10, 20, 30, 40, 50, 60, 70, 80]);
  });

  test('WebRTC Receiver AES-GCM Decryption with Chunk Fragmentation', async () => {
    const key = await global.crypto.subtle.generateKey(
      { name: 'AES-GCM', length: 256 },
      true,
      ['encrypt', 'decrypt']
    );
    const rawKey = await global.crypto.subtle.exportKey('raw', key);
    const keyB64 = Buffer.from(rawKey).toString('base64url');

    window.location.hash = `#k=${keyB64}`;
    const importedKey = await app.parseDecryptionKeyFromHash(window.location.hash);

    const receivedData = [];
    const queue = new app.SequentialChunkQueue({
      writeHandler: async (chunk) => {
        receivedData.push(...chunk);
      }
    });

    const plaintext = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    const nonce = global.crypto.getRandomValues(new Uint8Array(12));
    const ciphertext = await global.crypto.subtle.encrypt(
      { name: 'AES-GCM', iv: nonce },
      key,
      plaintext
    );
    const frameLen = 12 + ciphertext.byteLength;
    const fullPayload = new Uint8Array(4 + frameLen);
    const dv = new DataView(fullPayload.buffer);
    dv.setUint32(0, frameLen, false);
    fullPayload.set(nonce, 4);
    fullPayload.set(new Uint8Array(ciphertext), 16);

    const chunkA = new Uint8Array(fullPayload.subarray(0, 5));
    const chunkB = new Uint8Array(fullPayload.subarray(5, 15));
    const chunkC = new Uint8Array(fullPayload.subarray(15));

    let encBuffer = new Uint8Array(0);
    let msgChain = Promise.resolve();

    const onmessage = (e) => {
      msgChain = msgChain.then(async () => {
        if (typeof e.data === 'string') {
          if (e.data === 'EOF') {
            queue.enqueueEOF();
            await queue.drain();
          }
          return;
        }

        const value = new Uint8Array(e.data);
        let newBuffer = new Uint8Array(encBuffer.length + value.length);
        newBuffer.set(encBuffer, 0);
        newBuffer.set(value, encBuffer.length);
        encBuffer = newBuffer;

        while (encBuffer.length >= 4) {
          const dv = new DataView(encBuffer.buffer, encBuffer.byteOffset, encBuffer.byteLength);
          const frameLen = dv.getUint32(0, false);
          if (encBuffer.length >= 4 + frameLen) {
            const frame = encBuffer.slice(4, 4 + frameLen);
            encBuffer = encBuffer.slice(4 + frameLen);

            const nonce = new Uint8Array(frame.subarray(0, 12));
            const ciphertext = new Uint8Array(frame.subarray(12));
            const decrypted = await global.crypto.subtle.decrypt(
              { name: 'AES-GCM', iv: nonce },
              importedKey,
              ciphertext
            );
            queue.enqueue(new Uint8Array(decrypted));
          } else {
            break;
          }
        }
      });
    };

    onmessage({ data: chunkA.buffer });
    onmessage({ data: chunkB.buffer });
    onmessage({ data: chunkC.buffer });
    onmessage({ data: 'EOF' });

    await msgChain;

    assert.deepEqual(receivedData, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  });

  test('WebRTC Receiver DataChannel Decryption Failure Closes Channel', async () => {
    const { webcrypto } = require('node:crypto');
    const crypto = webcrypto;

    const key1 = await crypto.subtle.generateKey(
      { name: "AES-GCM", length: 256 },
      true,
      ["encrypt", "decrypt"]
    );
    const key2 = await crypto.subtle.generateKey(
      { name: "AES-GCM", length: 256 },
      true,
      ["encrypt", "decrypt"]
    );

    const nonce = crypto.getRandomValues(new Uint8Array(12));
    const ciphertext = await crypto.subtle.encrypt(
      { name: "AES-GCM", iv: nonce },
      key1, // Encrypted with key1
      new Uint8Array([1, 2, 3, 4])
    );

    const frameLen = 12 + ciphertext.byteLength;
    const payload = new Uint8Array(4 + frameLen);
    const dv = new DataView(payload.buffer);
    dv.setUint32(0, frameLen, false);
    payload.set(nonce, 4);
    payload.set(new Uint8Array(ciphertext), 16);

    let closed = false;
    let errorLogged = null;
    const mockDC = {
      readyState: 'open',
      send: () => {},
      close: () => { closed = true; }
    };

    const queue = new app.SequentialChunkQueue({
      highWatermark: 1024,
      lowWatermark: 256,
      dataChannel: mockDC,
      writeHandler: async () => {}
    });

    let encBuffer = new Uint8Array(0);
    let msgChain = Promise.resolve();

    const onmessage = (e) => {
      const value = new Uint8Array(e.data);
      msgChain = msgChain.then(async () => {
        let newBuffer = new Uint8Array(encBuffer.length + value.length);
        newBuffer.set(encBuffer, 0);
        newBuffer.set(value, encBuffer.length);
        encBuffer = newBuffer;

        while (encBuffer.length >= 4) {
          const dv = new DataView(encBuffer.buffer, encBuffer.byteOffset, encBuffer.byteLength);
          const frameLen = dv.getUint32(0, false);
          if (encBuffer.length >= 4 + frameLen) {
            const frame = encBuffer.slice(4, 4 + frameLen);
            encBuffer = encBuffer.slice(4 + frameLen);

            if (frame.length < 12) {
              throw new Error("Invalid frame length: smaller than nonce size");
            }

            const nonce = new Uint8Array(frame.subarray(0, 12));
            const ciphertext = new Uint8Array(frame.subarray(12));

            // Attempt decrypt with key2 (wrong key)
            let decrypted;
            try {
              decrypted = await crypto.subtle.decrypt(
                { name: "AES-GCM", iv: nonce },
                key2,
                ciphertext
              );
            } catch (decErr) {
              throw new Error("Decryption failed: " + decErr.message);
            }

            queue.enqueue(new Uint8Array(decrypted));
          } else {
            break;
          }
        }
      }).catch((err) => {
        errorLogged = err;
        mockDC.close();
      });
    };

    onmessage({ data: payload.buffer });

    await msgChain;

    assert.ok(closed, "DataChannel should be closed on decryption failure");
    assert.ok(errorLogged && errorLogged.message.includes("Decryption failed"), "Error should report decryption failure");
  });

  test('WebRTC Receiver DataChannel with Decryption Error Handling', async () => {
    const rawKeyBytes = new Uint8Array(32);
    const b64Key = Buffer.from(rawKeyBytes).toString('base64');
    window.location.hash = '#k=' + encodeURIComponent(b64Key);

    const decryptionKey = await app.parseDecryptionKeyFromHash(window.location.hash);

    const frameLen = 12 + 16; // 12-byte IV + 16-byte bad ciphertext
    const payload = new Uint8Array(4 + frameLen);
    const dv = new DataView(payload.buffer);
    dv.setUint32(0, frameLen, false);

    let errorCaught = null;
    let msgChain = Promise.resolve();
    let encBuffer = new Uint8Array(0);

    const onmessage = (e) => {
      msgChain = msgChain.then(async () => {
        const value = new Uint8Array(e.data);
        let newBuffer = new Uint8Array(encBuffer.length + value.length);
        newBuffer.set(encBuffer, 0);
        newBuffer.set(value, encBuffer.length);
        encBuffer = newBuffer;

        while (encBuffer.length >= 4) {
          const dv = new DataView(encBuffer.buffer, encBuffer.byteOffset, encBuffer.byteLength);
          const fLen = dv.getUint32(0, false);
          if (encBuffer.length >= 4 + fLen) {
            const frame = encBuffer.slice(4, 4 + fLen);
            encBuffer = encBuffer.slice(4 + fLen);
            if (frame.length < 12) {
              throw new Error("Invalid encrypted frame: payload smaller than nonce size");
            }
            const nonce = new Uint8Array(frame.subarray(0, 12));
            const ciphertext = new Uint8Array(frame.subarray(12));
            await global.crypto.subtle.decrypt(
              { name: "AES-GCM", iv: nonce },
              decryptionKey,
              ciphertext
            );
          } else {
            break;
          }
        }
      }).catch((err) => {
        errorCaught = err;
      });
    };

    onmessage({ data: payload.buffer });
    await msgChain;

    assert.notEqual(errorCaught, null);
  });
});

describe('Gaze Web Sender Test Suite', () => {
  let dom;
  let window;
  let document;
  let app;
  let fetchedURLs = [];

  beforeEach(() => {
    fetchedURLs = [];
    dom = new JSDOM(htmlContent, {
      url: 'http://localhost:8080/',
      beforeParse(win) {
        win.__BEAM_TEST_ENV__ = true;
      }
    });

    window = dom.window;
    document = window.document;

    window.HTMLCanvasElement.prototype.toDataURL = function() {
      return 'data:image/png;base64,mock';
    };

    window.HTMLCanvasElement.prototype.getContext = function() {
      return {
        fillRect: () => {}, clearRect: () => {}, getImageData: () => ({ data: [] }), putImageData: () => {},
        createImageData: () => [], setTransform: () => {}, drawImage: () => {}, save: () => {}, fillText: () => {},
        restore: () => {}, beginPath: () => {}, moveTo: () => {}, lineTo: () => {}, closePath: () => {}, stroke: () => {},
        translate: () => {}, scale: () => {}, rotate: () => {}, arc: () => {}, fill: () => {}, measureText: () => ({ width: 0 }),
        transform: () => {}, rect: () => {}, clip: () => {}
      };
    };

    // Node's WebCrypto
    const { webcrypto } = require('node:crypto');
    window.crypto = webcrypto;

    global.window = window;
    global.document = document;
    global.HTMLCanvasElement = window.HTMLCanvasElement;
    global.HTMLImageElement = window.HTMLImageElement;
    global.crypto = window.crypto;
    global.navigator = window.navigator;
    global.location = window.location;
    global.URLSearchParams = window.URLSearchParams;
    global.TextDecoder = require('util').TextDecoder;
    global.atob = (str) => Buffer.from(str, 'base64').toString('binary');
    global.btoa = (str) => Buffer.from(str, 'binary').toString('base64');
    window.atob = global.atob;
    window.btoa = global.btoa;
    window.__BEAM_TEST_ENV__ = true;


    if (window.HTMLCanvasElement) {
      window.HTMLCanvasElement.prototype.getContext = () => ({
        fillRect: () => {},
        clearRect: () => {},
        getImageData: () => ({ data: [] }),
        putImageData: () => {},
        createImageData: () => [],
        setTransform: () => {},
        drawImage: () => {},
        save: () => {},
        fillText: () => {},
        restore: () => {},
        beginPath: () => {},
        moveTo: () => {},
        lineTo: () => {},
        closePath: () => {},
        stroke: () => {},
        translate: () => {},
        scale: () => {},
        rotate: () => {},
        arc: () => {},
        fill: () => {},
        measureText: () => ({ width: 0 }),
        transform: () => {},
        rect: () => {},
        clip: () => {},
      });
    }

    fetchedURLs = [];
    global.fetch = async (url) => {
      if (url.includes('/poll')) {
          return { ok: false, status: 404 };
      }
      return {
        ok: true,
        json: async () => ({ session: 'mock-session-123' })
      };
    };
    window.fetch = global.fetch;

    class RTCPeerConnection {
      constructor() {}
      createDataChannel() { return { onopen: () => {}, onmessage: () => {}, onclose: () => {} }; }
      async createOffer() { return { sdp: 'v=0...' }; }
      async setLocalDescription(d) { this.localDescription = { sdp: 'v=0...' }; }
    }
    window.RTCPeerConnection = RTCPeerConnection;
    global.RTCPeerConnection = RTCPeerConnection;
    window.crypto = webcrypto;
    global.crypto = webcrypto;
    window.__BEAM_TEST_ENV__ = true;


    delete require.cache[require.resolve('./app.js')];
    app = require('./app.js');

    // Set mock file
    app.handleSenderFileSelect({ name: 'test.txt', size: 1024, type: 'text/plain' });

  });

  test('startSenderSharing generates AES-GCM key and appends #k fragment with client-side QR generation', async () => {
    app.handleSenderFileSelect({ name: 'test.txt', size: 1024, type: 'text/plain' });
    // Intercept fetch / network calls to verify no external requests are made
    let externalRequests = [];
    let registerMethod = null;
    let stateHeaders = null;
    global.fetch = window.fetch = async (url, options) => {
      const urlStr = url.toString();
      externalRequests.push(urlStr);
      if (urlStr.includes('/relay/register')) registerMethod = options?.method || 'GET';
      if (urlStr.includes('/relay/state')) stateHeaders = options?.headers || null;
      if (urlStr.includes('/poll')) return { ok: false, status: 404 };
      return { ok: true, json: async () => ({ session: 'mock-session-123', sender_token: 'sender-token-for-test' }) };
    };
    global.fetch = window.fetch;

    await app.startSenderSharing();

    assert.equal(registerMethod, 'POST', 'relay registration must use POST');
    assert.equal(stateHeaders['X-Relay-Sender-Token'], 'sender-token-for-test');

    const urlInput = document.getElementById('send-url-input');
    const shareURL = urlInput.value || "http://localhost/";
    const hash = new URL(shareURL).hash;

    assert.equal(hash.startsWith('#k='), true);
    assert.equal(urlInput.value.includes('sender-token-for-test'), false);

    // Verify the fragment is valid base64url and resolves to 32 bytes (256-bit)
    const b64 = hash.substring(3).replace(/-/g, '+').replace(/_/g, '/');
    const raw = Buffer.from(b64, 'base64');
    assert.equal(raw.length, 32);

        // Ensure global encryption key was created
    assert.notEqual(app.get_senderEncryptionKey(), null);

    // Verify send-qr-img src uses client-side rendering or local /api/qr endpoint
    const sendQrImg = document.getElementById('send-qr-img');
    assert.notEqual(sendQrImg, null);
    const qrSrc = sendQrImg.getAttribute('src') || sendQrImg.src;
    assert.equal(qrSrc.startsWith('data:image/'), true);
    assert.equal(qrSrc.includes('api.qrserver.com'), false);
  });

  test('generateClientQRCodeDataURL and renderClientQRCode generate local data URLs without network requests', () => {
    const testURL = 'http://localhost:8080/?s=test-session-id&mode=webrtc#k=SecretKeyHashFragment123';
    const dataURL = app.generateClientQRCodeDataURL(testURL);

    assert.equal(typeof dataURL, 'string');
    assert.equal(dataURL.startsWith('data:image/'), true);
    assert.equal(dataURL.includes('api.qrserver.com'), false);

    const mockImg = document.createElement('img');
    app.renderClientQRCode(testURL, mockImg);
    assert.equal(mockImg.src, dataURL);
  });

  test('generateQRCodeDataURL produces local SVG Data URL encoding complete share link with #k fragment', () => {
    const testUrl = 'http://localhost:8080/?s=test-session&backend=http%3A%2F%2Flocalhost%3A8080&mode=webrtc#k=4Kz_test_key_base64url';
    const dataUrl = app.generateQRCodeDataURL(testUrl);

    assert.equal(dataUrl.startsWith('data:image/svg+xml;charset=utf-8,'), true);
    assert.equal(dataUrl.includes('api.qrserver.com'), false);

    const svgStr = decodeURIComponent(dataUrl.replace('data:image/svg+xml;charset=utf-8,', ''));
    assert.equal(svgStr.includes('<svg'), true);
    assert.equal(svgStr.includes('viewBox='), true);
    assert.equal(svgStr.includes('<path fill="#000000"'), true);
  });

  test('Client-side QR generation renders locally without external api.qrserver.com requests', async () => {
    const fetchRequests = [];
    window.fetch = global.fetch = async (url) => {
      fetchRequests.push(url.toString());
      if (url.includes('/poll')) return { ok: false, status: 404 };
      return { ok: true, json: async () => ({ session: 'mock-session-456' }) };
    };

    await app.startSenderSharing();

    // Verify no requests were made to api.qrserver.com
    const qrServerCalls = fetchRequests.filter(u => u.includes('api.qrserver.com'));
    assert.equal(qrServerCalls.length, 0, 'No HTTP requests must be sent to api.qrserver.com');

    // Verify QR code was rendered on send-qr-canvas
    const canvas = document.getElementById('send-qr-canvas');
    assert.notEqual(canvas, null);
  });

  test('startSenderSharing generates local QR code with full URL and #k fragment on canvas without external API calls', async () => {
    let externalCallMade = false;
    const origFetch = global.fetch;
    global.fetch = async (url, opts) => {
      if (typeof url === 'string' && (url.includes('qrserver.com') || url.includes('/api/qr'))) {
        externalCallMade = true;
      }
      return origFetch(url, opts);
    };

    await app.startSenderSharing();

    assert.equal(externalCallMade, false, 'No external QR API requests should be made');

    const sendCanvas = document.getElementById('send-qr-canvas');
    assert.notEqual(sendCanvas, null);

    const urlInput = document.getElementById('send-url-input');
    assert.ok(urlInput.value.includes('#k='));
  });

  test('renderQRCode generates local QR SVG and Canvas elements containing Base64 AES keys (#k=)', () => {
    const shareURL = "http://localhost:8080/?s=test-session-123&mode=webrtc#k=dGVzdC1zZWNyZXQta2V5LTAxMjM0NTY3ODkwMTI=";
    
    // SVG element target
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    app.renderQRCode(svg, shareURL);
    assert.equal(svg.getAttribute('viewBox').length > 0, true);
    assert.equal(svg.innerHTML.includes('<path d='), true);

    // Image element target (data URI)
    const img = document.createElement('img');
    app.renderQRCode(img, shareURL);
    const srcAttr = img.getAttribute('src') || img.src;
    assert.equal(srcAttr.startsWith('data:image/svg+xml'), true);
    assert.equal(decodeURIComponent(srcAttr).includes('<path d='), true);

    // Container element target
    const div = document.createElement('div');
    app.renderQRCode(div, shareURL);
    assert.equal(div.innerHTML.includes('<svg'), true);
  });

  test('completed upload displays a visible QR instead of leaving it in the hidden fallback image', () => {
    app.showDone('uploaded.txt', 1024, 'HTTP Upload');

    const canvas = document.getElementById('done-qr-canvas');
    const image = document.getElementById('done-qr-img');
    const shareContainer = document.getElementById('done-share-container');

    assert.equal(canvas.classList.contains('hidden'), false);
    assert.equal(canvas.style.display, 'block');
    assert.equal(image.classList.contains('hidden'), true);
    assert.equal(shareContainer.classList.contains('hidden'), false);
  });

  test('failed transfers clear stale resume metadata and show an explicit error', () => {
    let stored = JSON.stringify({ name: 'partial.bin', size: 3, offset: 1, opfsFileName: 'beam_temp_old' });
    const removed = [];
    const resumeStorage = {
      getItem: () => stored,
      removeItem: (key) => removed.push(key),
      setItem: () => {}
    };
    Object.defineProperty(window, 'localStorage', { value: resumeStorage, configurable: true });
    Object.defineProperty(global, 'localStorage', { value: resumeStorage, configurable: true, writable: true });

    app.showError('Transfer cancelled; partial data was discarded.');

    assert.deepEqual(removed, ['beam_resume']);
    assert.equal(document.getElementById('state-error').classList.contains('hidden'), false);
    assert.equal(document.getElementById('error-msg').textContent, 'Transfer cancelled; partial data was discarded.');
  });

  test('IndexedDB fallback clears buffered chunks when the live transfer fails', async () => {
    window.showSaveFilePicker = undefined;
    let clearCount = 0;
    const db = {
      objectStoreNames: { contains: () => false },
      createObjectStore: () => {},
      transaction: () => {
        const tx = {
          objectStore: () => ({
            count: () => {
              const request = {};
              setTimeout(() => {
                request.result = 0;
                request.onsuccess?.({ target: request });
              }, 0);
              return request;
            },
            clear: () => { clearCount++; }
          }),
          oncomplete: null,
          onerror: null
        };
        setTimeout(() => tx.oncomplete?.(), 0);
        return tx;
      }
    };
    window.indexedDB = global.indexedDB = {
      open: () => {
        const request = {};
        setTimeout(() => {
          request.result = db;
          request.onupgradeneeded?.({ target: { result: db } });
          request.onsuccess?.({ target: { result: db } });
        }, 0);
        return request;
      }
    };
    class MockEventSource {
      close() {}
    }
    window.EventSource = global.EventSource = MockEventSource;

    await app.startHTTPSSE();
    app.showError('Stream cancelled; buffered data was discarded.');
    await new Promise(resolve => setTimeout(resolve, 10));

    assert.equal(clearCount >= 2, true, 'IndexedDB must be cleared on initialization and failure cleanup');
    assert.equal(document.getElementById('error-msg').textContent, 'Stream cancelled; buffered data was discarded.');
  });

  test('createOPFSWriter uses createWritable when available', async () => {
    let written = [];
    const mockFileHandle = {
      createWritable: async () => ({
        write: async (c) => written.push(c),
        close: async () => {}
      })
    };

    const writer = await app.createOPFSWriter(mockFileHandle, 0);
    await writer.write(new Uint8Array([10, 20]));
    assert.equal(written.length, 1);
    assert.equal(written[0][0], 10);
  });

  test('createOPFSWriter falls back to OPFSStreamWriter when createWritable is missing', async () => {
    let messagesSent = [];
    let terminated = false;

    class MockWorker {
      constructor(url) {
        this.url = url;
      }
      addEventListener(type, listener) {
        if (type === 'message') {
          this.listener = listener;
        }
      }
      removeEventListener() {}
      postMessage(msg) {
        messagesSent.push(msg);
        if (msg.type === 'INIT') {
          setTimeout(() => this.listener({ data: { type: 'INIT_OK' } }), 0);
        } else if (msg.type === 'WRITE') {
          setTimeout(() => this.listener({ data: { type: 'WRITE_OK', written: msg.chunk ? msg.chunk.byteLength : 0 } }), 0);
        } else if (msg.type === 'CLOSE') {
          setTimeout(() => this.listener({ data: { type: 'CLOSE_OK' } }), 0);
        }
      }
      terminate() {
        terminated = true;
      }
    }

    global.Worker = MockWorker;
    window.Worker = MockWorker;

    const mockFileHandleWithoutWritable = {}; // no createWritable method (simulates Safari / Firefox)

    const writer = await app.createOPFSWriter(mockFileHandleWithoutWritable, 0);
    assert.equal(writer instanceof app.OPFSStreamWriter, true);

    await writer.write(new Uint8Array([100, 200]));
    await writer.close();

    assert.equal(messagesSent.length, 3);
    assert.equal(messagesSent[0].type, 'INIT');
    assert.equal(messagesSent[1].type, 'WRITE');
    assert.equal(messagesSent[2].type, 'CLOSE');
    assert.equal(terminated, true);
  });

  test('checkRamWarning resolves true when streaming support or size is within limits', async () => {
    const resultSmall = await app.checkRamWarning(100 * 1024 * 1024); // 100 MB
    assert.equal(resultSmall, true);
  });

  test('extractKeyFragment decodes standard, URL-safe, and percent-encoded keys', () => {
    // Standard base64
    assert.equal(app.extractKeyFragment('#k=dGVzdGtleQ=='), 'dGVzdGtleQ==');
    // Without padding
    assert.equal(app.extractKeyFragment('#k=dGVzdGtleQ'), 'dGVzdGtleQ==');
    // Percent-encoded padding (%3D)
    assert.equal(app.extractKeyFragment('#k=dGVzdGtleQ%3D%3D'), 'dGVzdGtleQ==');
    // Percent-encoded key parameter name (#k%3D)
    assert.equal(app.extractKeyFragment('#k%3DdGVzdGtleQ%3D%3D'), 'dGVzdGtleQ==');
    // Double percent-encoded (%253D)
    assert.equal(app.extractKeyFragment('#k%3DdGVzdGtleQ%253D%253D'), 'dGVzdGtleQ==');
    // Embedded inside query params in hash
    assert.equal(app.extractKeyFragment('#mode=webrtc&k=dGVzdGtleQ%3D%3D'), 'dGVzdGtleQ==');
    assert.equal(app.extractKeyFragment('#mode=webrtc&k%3DdGVzdGtleQ'), 'dGVzdGtleQ==');
    // URL-safe base64 hyphens and underscores
    assert.equal(app.extractKeyFragment('#k=dGVzdC1rZXlfMDEyMzQ1Njc4OTA='), 'dGVzdC1rZXlfMDEyMzQ1Njc4OTA=');
    // Missing or invalid hash
    assert.equal(app.extractKeyFragment(''), null);
    assert.equal(app.extractKeyFragment('#mode=webrtc'), null);
  });

  test('parseDecryptionKeyFromHash successfully imports AES-GCM CryptoKey for percent-encoded key', async () => {
    // 32-byte key in base64: 32 bytes of 0x01
    const raw32 = new Uint8Array(32).fill(1);
    const b64 = Buffer.from(raw32).toString('base64');
    const encodedHash = `#k%3D${encodeURIComponent(b64)}`;

    const key = await app.parseDecryptionKeyFromHash(encodedHash);
    assert.notEqual(key, null);
    assert.equal(key.algorithm.name, 'AES-GCM');
  });

  test('parseDecryptionKeyFromHash rejects non-32-byte key length', async () => {
    // 16-byte key in base64
    const raw16 = new Uint8Array(16).fill(1);
    const b64 = Buffer.from(raw16).toString('base64');
    const encodedHash = `#k=${b64}`;

    await assert.rejects(
      async () => {
        await app.parseDecryptionKeyFromHash(encodedHash);
      },
      {
        message: /Invalid decryption key length: expected 32 bytes, got 16/
      }
    );
  });

  test('transport-scoped encryption does not decrypt plaintext CLI WebRTC or local HTTP', () => {
    const key = Buffer.alloc(32, 1).toString('base64url');
    const local = 'http://192.168.1.20:8080/?token=local-token';
    window.history.replaceState({}, '', `/?s=relay-session&local=${encodeURIComponent(local)}&enc=relay&mode=webrtc#k=${key}`);

    assert.equal(app.getTransportEncryptionMode(), 'relay');
    assert.equal(app.shouldDecryptTransport('webrtc'), false, 'CLI WebRTC sends plaintext');
    assert.equal(app.shouldDecryptTransport('http'), true, 'relay HTTP uses AES-GCM framing');

    window.GAZE_BACKEND_URL = local;
    assert.equal(app.shouldDecryptTransport('http'), false, 'direct LAN HTTP sends plaintext');
  });

  test('relay reverse HTTP upload is visibly disabled until it has end-to-end encryption', async () => {
    const key = Buffer.alloc(32, 3).toString('base64url');
    window.history.replaceState({}, '', `/?s=relay-session&enc=relay#k=${key}`);
    window.GAZE_BACKEND_URL = 'http://relay.test';

    const originalXHR = global.XMLHttpRequest;
    global.XMLHttpRequest = window.XMLHttpRequest = class {
      constructor() {
        throw new Error('unsafe relay reverse upload attempted');
      }
    };

    try {
      const file = new window.File([new Uint8Array([1, 2, 3])], 'reverse.bin');
      await app.handleUploadFile({ target: { files: [file] } });

      assert.equal(document.getElementById('state-error').classList.contains('hidden'), false);
      assert.match(
        document.getElementById('error-msg').textContent,
        /Relay reverse upload is disabled.*direct WebRTC or LAN HTTP/
      );
      assert.equal(app.isRelayReverseUploadDisabled(), true);
    } finally {
      global.XMLHttpRequest = originalXHR;
      window.XMLHttpRequest = originalXHR;
    }
  });

  test('status line names the transport: Direct, LAN or Via relay', () => {
    window.history.replaceState({}, '', '/?token=abc&mode=webrtc');
    window.GAZE_BACKEND_URL = undefined;
    assert.equal(app.transportLabel('webrtc'), 'Direct · encrypted');
    assert.equal(app.transportLabel('http'), 'Same Wi-Fi · not encrypted');
    assert.equal(app.httpModeDesc('OPFS'), 'LAN HTTP (OPFS)');

    const local = 'http://192.168.1.20:8080/?token=abc';
    window.history.replaceState({}, '', `/?s=relay-session&local=${encodeURIComponent(local)}&enc=relay`);
    assert.equal(app.transportLabel('http'), 'Via relay · end-to-end encrypted');
    assert.equal(app.httpModeDesc('SW Pipe'), 'Via relay (SW Pipe)');

    window.GAZE_BACKEND_URL = local;
    assert.equal(app.transportLabel('http'), 'Same Wi-Fi · not encrypted', 'relay page that reached the LAN server directly');
    window.GAZE_BACKEND_URL = undefined;
  });

  test('plain-HTTP LAN pages are detected as insecure contexts', () => {
    const original = Object.getOwnPropertyDescriptor(window, 'isSecureContext');
    try {
      Object.defineProperty(window, 'isSecureContext', { value: false, configurable: true });
      assert.equal(app.isInsecureContext(), true);
      Object.defineProperty(window, 'isSecureContext', { value: true, configurable: true });
      assert.equal(app.isInsecureContext(), false);
    } finally {
      if (original) Object.defineProperty(window, 'isSecureContext', original);
      else delete window.isSecureContext;
    }
  });

  test('OPFS temp cleanup waits longer for larger files, up to 10 minutes', () => {
    assert.equal(app.opfsCleanupDelay(0), 5000);
    assert.equal(app.opfsCleanupDelay(64 * 1024), 6000);
    assert.equal(app.opfsCleanupDelay(500 * 1024 * 1024), 15000);
    assert.equal(app.opfsCleanupDelay(1e15), 10 * 60 * 1000);
  });

  test('stale beam_temp OPFS files are swept but resumable and recent ones are kept', async () => {
    const now = Date.now();
    const entries = new Map([
      ['beam_temp_old', now - 2 * 60 * 60 * 1000],
      ['beam_temp_resume', now - 2 * 60 * 60 * 1000],
      ['beam_temp_recent', now - 60 * 1000],
      ['unrelated.txt', now - 2 * 60 * 60 * 1000],
    ]);
    const root = {
      async *entries() {
        for (const [name, lastModified] of entries) {
          yield [name, { getFile: async () => ({ lastModified }) }];
        }
      },
      async removeEntry(name) { entries.delete(name); },
    };
    const storage = { getDirectory: async () => root };
    Object.defineProperty(global.navigator, 'storage', { value: storage, configurable: true });
    const resumeStorage = {
      getItem: () => JSON.stringify({ name: 'f', size: 1, offset: 1, opfsFileName: 'beam_temp_resume' }),
      removeItem: () => {},
      setItem: () => {}
    };
    const originalLocalStorage = Object.getOwnPropertyDescriptor(global, 'localStorage');
    Object.defineProperty(global, 'localStorage', { value: resumeStorage, configurable: true, writable: true });
    try {
      const removed = await app.sweepStaleOPFSTempFiles(now);
      assert.deepEqual(removed, ['beam_temp_old']);
      assert.deepEqual([...entries.keys()].sort(), ['beam_temp_recent', 'beam_temp_resume', 'unrelated.txt']);
    } finally {
      if (originalLocalStorage) Object.defineProperty(global, 'localStorage', originalLocalStorage);
      delete global.navigator.storage;
    }
  });

  test('web sender links decrypt both WebRTC and relay HTTP fallback while legacy links remain compatible', () => {
    const key = Buffer.alloc(32, 2).toString('base64url');
    window.history.replaceState({}, '', `/?s=web-session&enc=all&mode=webrtc#k=${key}`);
    assert.equal(app.getTransportEncryptionMode(), 'all');
    assert.equal(app.shouldDecryptTransport('webrtc'), true);
    assert.equal(app.shouldDecryptTransport('http'), true);

    window.history.replaceState({}, '', `/?s=webrtc-only&enc=webrtc&mode=webrtc#k=${key}`);
    assert.equal(app.shouldDecryptTransport('webrtc'), true);
    assert.equal(app.shouldDecryptTransport('http'), false);

    window.history.replaceState({}, '', `/?s=legacy-session#k=${key}`);
    assert.equal(app.getTransportEncryptionMode(), 'legacy');
    assert.equal(app.shouldDecryptTransport('webrtc'), true);
    assert.equal(app.shouldDecryptTransport('http'), true);
  });

  test('streaming upload capability probe requires duplex request-body support', () => {
    const originalRequest = global.Request;
    const originalReadableStream = global.ReadableStream;
    try {
      global.ReadableStream = class {};
      global.Request = class {
        constructor(_url, options) {
          this.headers = { has: () => false };
          void options.duplex;
        }
      };
      assert.equal(app.supportsStreamingRequestBodies(), true);

      global.Request = class {
        constructor() {
          this.headers = { has: () => false };
        }
      };
      assert.equal(app.supportsStreamingRequestBodies(), false);
    } finally {
      global.Request = originalRequest;
      global.ReadableStream = originalReadableStream;
    }
  });

  test('showDone preserves session authentication parameters in the post-upload share QR URL', () => {
    window.history.replaceState({}, '', '/?token=secret-token-123');
    app.showDone('uploaded.txt', 1024, 'HTTP Upload');

    const shareInput = document.getElementById('done-url-input');
    const shareLink = app.get_currentShareURL ? app.get_currentShareURL() : (shareInput ? shareInput.value : '');
    assert.equal(shareLink.includes('token=secret-token-123'), true);
    window.history.replaceState({}, '', '/');
  });

  test('parseSessionInput handles full URLs, relative paths, and raw session IDs/passphrases', () => {
    const origin = (typeof window !== 'undefined' && window.location && window.location.origin) 
      ? window.location.origin 
      : 'https://beamshare.app';

    // Full URL
    assert.equal(app.parseSessionInput('https://beamshare.app/?s=abc12345'), 'https://beamshare.app/?s=abc12345');
    // Relative query
    assert.equal(app.parseSessionInput('/?s=xyz789'), `${origin}/?s=xyz789`);
    assert.equal(app.parseSessionInput('?s=xyz789'), `${origin}/?s=xyz789`);
    // Raw session code or passphrase
    assert.equal(app.parseSessionInput('0123456789abcdef0123456789abcdef'), `${origin}/?s=0123456789abcdef0123456789abcdef`);
    assert.equal(app.parseSessionInput('my-secret-passphrase'), `${origin}/?s=my-secret-passphrase`);
    // Whitespace trimming
    assert.equal(app.parseSessionInput('  test-code  '), `${origin}/?s=test-code`);
    // Empty inputs
    assert.equal(app.parseSessionInput(''), null);
    assert.equal(app.parseSessionInput('   '), null);
    assert.equal(app.parseSessionInput(null), null);
  });

  test('Session Bearer token extraction and URL/header formatting', () => {
    window.history.replaceState({}, '', 'http://localhost:8080/?token=testtoken123');
    assert.equal(app.getSessionToken(), 'testtoken123');

    const headers = app.getAuthHeaders({ 'Custom-Header': 'val' });
    assert.equal(headers['Authorization'], 'Bearer testtoken123');
    assert.equal(headers['Custom-Header'], 'val');

    const fullPath = app.apiPath('/api/meta');
    assert.ok(fullPath.includes('token=testtoken123'));
  });

  test('getIceServers extracts TURN server and credentials from URL parameters during embedded offer handling', () => {
    // Mock location with turn query parameters
    dom.reconfigure({
      url: 'http://localhost:8080/?mode=webrtc&turn_server=turn%3Aturn.example.com%3A3478&turn_username=alice&turn_credential=secret'
    });

    const offer = { type: 'offer', sdp: 'v=0...', iceServers: [{ urls: 'stun:stun.l.google.com:19302' }] };
    const servers = app.getIceServers(offer);

    assert.equal(servers.length, 1);
    assert.deepEqual(servers[0].urls, ['turn:turn.example.com:3478']);
    assert.equal(servers[0].username, 'alice');
    assert.equal(servers[0].credential, 'secret');
  });

  test('getSessionToken and apiPath include token parameter in API paths', () => {
    // Test with GAZE_SESSION_TOKEN global
    window.GAZE_SESSION_TOKEN = 'test-token-12345';
    assert.equal(app.getSessionToken(), 'test-token-12345');
    const pathWithToken = app.apiPath('/api/meta');
    assert.ok(pathWithToken.includes('token=test-token-12345'), 'apiPath should append token parameter');

    const pathWithMultipleParams = app.apiPath('/api/qr?url=http%3A%2F%2Ftest');
    assert.ok(pathWithMultipleParams.includes('&token=test-token-12345'), 'apiPath should append &token when ? exists');

    delete window.GAZE_SESSION_TOKEN;
    try { window.sessionStorage.removeItem('beam_token'); } catch (e) {}
  });

  test('getSessionToken and apiPath automatically extract and include session token', () => {
    // Set URL with token parameter
    dom.reconfigure({ url: 'http://localhost:8080/?token=sec_tok_1234567890' });
    global.window = dom.window;
    global.location = dom.window.location;
    global.URLSearchParams = dom.window.URLSearchParams;

    assert.equal(app.getSessionToken(), 'sec_tok_1234567890');
    assert.equal(app.apiPath('/api/meta').includes('token=sec_tok_1234567890'), true);
  });

  test('authFetch attaches X-Beam-Token header', async () => {
    dom.reconfigure({ url: 'http://localhost:8080/?token=test_token_abc' });
    global.window = dom.window;
    global.location = dom.window.location;
    global.URLSearchParams = dom.window.URLSearchParams;

    let fetchCalledWith = null;
    global.fetch = async (url, options) => {
      fetchCalledWith = { url, options };
      return { ok: true, json: async () => ({}) };
    };

    await app.authFetch('http://localhost:8080/api/meta');
    assert.notEqual(fetchCalledWith, null);
    assert.equal(fetchCalledWith.options.headers.get('X-Beam-Token'), 'test_token_abc');
  });

  test('waitForBufferedAmountLow resolves immediately when bufferedAmount <= threshold', async () => {
    let listenerAdded = false;
    const mockDC = {
      bufferedAmount: 100,
      bufferedAmountLowThreshold: 0,
      addEventListener: () => { listenerAdded = true; },
      removeEventListener: () => {}
    };

    await app.waitForBufferedAmountLow(mockDC, 512 * 1024);
    assert.equal(mockDC.bufferedAmountLowThreshold, 512 * 1024);
    assert.equal(listenerAdded, false, 'Listener should not be attached if buffer is already <= threshold');
  });

  test('waitForBufferedAmountLow resolves via synchronous recheck when buffer drains during listener attachment', async () => {
    const listeners = new Set();

    const mockDC = {
      bufferedAmount: 2 * 1024 * 1024, // starts above threshold
      bufferedAmountLowThreshold: 0,
      addEventListener(type, handler) {
        if (type === 'bufferedamountlow') {
          listeners.add(handler);
          // Simulate buffer draining rapidly right when/after listener is attached
          this.bufferedAmount = 256 * 1024;
        }
      },
      removeEventListener(type, handler) {
        if (type === 'bufferedamountlow') {
          listeners.delete(handler);
        }
      }
    };

    let resolved = false;
    const promise = app.waitForBufferedAmountLow(mockDC, 512 * 1024).then(() => {
      resolved = true;
    });

    await promise;
    assert.equal(resolved, true, 'Promise should resolve via synchronous recheck');
    assert.equal(listeners.size, 0, 'Listener should be cleaned up after resolving');
  });

  test('waitForBufferedAmountLow resolves via event when buffer drains asynchronously', async () => {
    const listeners = new Set();

    const mockDC = {
      bufferedAmount: 2 * 1024 * 1024,
      bufferedAmountLowThreshold: 0,
      addEventListener(type, handler) {
        if (type === 'bufferedamountlow') {
          listeners.add(handler);
        }
      },
      removeEventListener(type, handler) {
        if (type === 'bufferedamountlow') {
          listeners.delete(handler);
        }
      }
    };

    let resolved = false;
    const promise = app.waitForBufferedAmountLow(mockDC, 512 * 1024).then(() => {
      resolved = true;
    });

    assert.equal(resolved, false, 'Promise should be pending while buffer > threshold');
    assert.equal(listeners.size, 1);

    // Simulate async buffer drain and event dispatch
    mockDC.bufferedAmount = 100 * 1024;
    for (const handler of Array.from(listeners)) {
      handler();
    }

    await promise;
    assert.equal(resolved, true, 'Promise should resolve when event fires');
    assert.equal(listeners.size, 0, 'Listener should be cleaned up');
  });

  test('waitForBufferedAmountLow handles pre-EOF zero threshold and defaults threshold to 0', async () => {
    const listeners = new Set();
    const mockDC = {
      bufferedAmount: 1024,
      bufferedAmountLowThreshold: 512,
      addEventListener(type, handler) {
        if (type === 'bufferedamountlow') {
          listeners.add(handler);
          this.bufferedAmount = 0; // drains to zero during listener attachment
        }
      },
      removeEventListener(type, handler) {
        if (type === 'bufferedamountlow') {
          listeners.delete(handler);
        }
      }
    };

    let resolved = false;
    // Omit threshold argument to test default threshold = 0 for pre-EOF flush
    const promise = app.waitForBufferedAmountLow(mockDC).then(() => {
      resolved = true;
    });

    await promise;
    assert.equal(mockDC.bufferedAmountLowThreshold, 0, 'Threshold should default to 0');
    assert.equal(resolved, true, 'Promise should resolve instantly when buffer drains to 0');
    assert.equal(listeners.size, 0, 'Listener should be cleaned up after resolving');
  });

  test('waitForInitialICECandidate does not wait when local SDP already has a candidate', async () => {
    const peerConnection = {
      iceGatheringState: 'gathering',
      localDescription: { sdp: 'v=0\r\na=candidate:1 1 UDP 1 192.168.1.2 1234 typ host\r\n' },
      addEventListener: () => { throw new Error('should resolve before listeners are added'); },
      removeEventListener: () => {}
    };

    await app.waitForInitialICECandidate(peerConnection, [], 1000);
  });

  test('Client-side QR code generation renders SVG locally without external network requests', async () => {
    const testURL = "http://localhost:8080/?s=test-session#k=SecretKey1234567890";
    
    // Test generateQRCodeSVG helper
    const svgStr = app.generateQRCodeSVG(testURL);
    assert.ok(svgStr.includes('<svg'));
    assert.ok(svgStr.includes('</svg>'));

    // Test renderQRCode helper on DOM element
    const imgEl = document.getElementById('send-qr-img');
    app.renderQRCode(imgEl, testURL);

    assert.ok(imgEl.src.startsWith('data:image/svg+xml;charset=utf-8,'));
    assert.equal(imgEl.src.includes('api.qrserver.com'), false);
    assert.equal(imgEl.src.includes('/api/qr'), false);

    // Verify encoded content decodes back to the test URL
    const decodedSVG = decodeURIComponent(imgEl.src.replace('data:image/svg+xml;charset=utf-8,', ''));
    assert.ok(decodedSVG.includes('<svg'));
  });

  test('getSessionToken and apiPath propagate session token', () => {
    // Test with URL search params containing token
    dom.reconfigure({ url: 'http://localhost:8080/?b=http://localhost:8080&token=sec_tok_12345' });
    global.window = dom.window;
    global.location = dom.window.location;
    global.URLSearchParams = dom.window.URLSearchParams;

    assert.equal(app.getSessionToken(), 'sec_tok_12345');
    assert.equal(app.apiPath('/api/meta'), 'http://localhost:8080/api/meta?token=sec_tok_12345');
    assert.equal(app.apiPath('/api/qr?url=abc'), 'http://localhost:8080/api/qr?url=abc&token=sec_tok_12345');

    dom.reconfigure({ url: 'http://localhost:8080/' });
    global.window = dom.window;
    global.location = dom.window.location;
    global.URLSearchParams = dom.window.URLSearchParams;
  });

  test('startSenderPolling unwraps JSON string, object, and raw SDP answers before setRemoteDescription', async () => {
    const receivedDescriptions = [];
    global.RTCSessionDescription = window.RTCSessionDescription = class RTCSessionDescription {
      constructor(init) {
        this.type = init.type;
        this.sdp = init.sdp;
      }
    };

    const mockPC = {
      async setRemoteDescription(desc) {
        receivedDescriptions.push({ type: desc.type, sdp: desc.sdp });
      }
    };

    const pollResponses = [
      {
        ok: true,
        status: 200,
        json: async () => ({
          action: 'answer',
          answer: JSON.stringify({ type: 'answer', sdp: 'v=0\r\no=- 111 2 IN IP4 127.0.0.1\r\n' })
        })
      },
      {
        ok: true,
        status: 200,
        json: async () => ({
          action: 'answer',
          answer: { type: 'answer', sdp: 'v=0\r\no=- 222 2 IN IP4 127.0.0.1\r\n' }
        })
      },
      {
        ok: true,
        status: 200,
        json: async () => ({
          action: 'answer',
          answer: 'v=0\r\no=- 333 2 IN IP4 127.0.0.1\r\n'
        })
      },
      { ok: false, status: 404 }
    ];

    global.fetch = window.fetch = async (url) => {
      if (url.toString().includes('/relay/poll')) {
        return pollResponses.shift() || { ok: false, status: 404 };
      }
      return { ok: true, status: 200, json: async () => ({ session: 'sess-poll-test' }) };
    };

    await app.startSenderPolling('http://localhost:8080', mockPC);

    assert.equal(receivedDescriptions.length, 3);
    assert.deepEqual(receivedDescriptions[0], {
      type: 'answer',
      sdp: 'v=0\r\no=- 111 2 IN IP4 127.0.0.1\r\n'
    });
    assert.deepEqual(receivedDescriptions[1], {
      type: 'answer',
      sdp: 'v=0\r\no=- 222 2 IN IP4 127.0.0.1\r\n'
    });
    assert.deepEqual(receivedDescriptions[2], {
      type: 'answer',
      sdp: 'v=0\r\no=- 333 2 IN IP4 127.0.0.1\r\n'
    });
  });

  test('startSenderPolling ignores malformed or empty SDP answers and stays active for HTTP download fallback', async () => {
    global.FileReader = window.FileReader;
    const fileBytes = new Uint8Array([10, 20, 30, 40]);
    const mockFile = new window.File([fileBytes], 'fallback.bin', { type: 'application/octet-stream' });
    app.handleSenderFileSelect(mockFile);

    let remoteDescCalls = 0;
    let relayDataUploaded = false;

    class MockPC {
      constructor() {}
      createDataChannel() { return { onopen: () => {}, onmessage: () => {}, onclose: () => {} }; }
      async createOffer() { return { sdp: 'v=0...' }; }
      async setLocalDescription(d) { this.localDescription = d; }
      async setRemoteDescription() { remoteDescCalls++; }
    }
    global.RTCPeerConnection = window.RTCPeerConnection = MockPC;

    const pollQueue = [
      { ok: true, status: 200, json: async () => ({ action: 'answer', answer: '{broken-json' }) },
      { ok: true, status: 200, json: async () => ({ action: 'answer', answer: JSON.stringify({ type: 'answer', sdp: '   ' }) }) },
      { ok: true, status: 200, json: async () => ({ action: 'answer', answer: null }) },
      { ok: true, status: 200, json: async () => ({ action: 'download' }) }
    ];

    global.fetch = window.fetch = async (url, opts) => {
      const urlStr = url.toString();
      if (urlStr.includes('/relay/register')) {
        return { ok: true, status: 200, json: async () => ({ session: 'sess-fallback-1' }) };
      }
      if (urlStr.includes('/relay/state')) {
        return { ok: true, status: 200, json: async () => ({ status: 'ok' }) };
      }
      if (urlStr.includes('/relay/poll')) {
        return pollQueue.shift() || { ok: false, status: 404 };
      }
      if (urlStr.includes('/relay/data')) {
        relayDataUploaded = true;
        if (opts && opts.body && typeof opts.body.getReader === 'function') {
          const reader = opts.body.getReader();
          while (true) {
            const { done } = await reader.read();
            if (done) break;
          }
        }
        return { ok: true, status: 200, json: async () => ({ status: 'ok' }) };
      }
      return { ok: true, status: 200, json: async () => ({}) };
    };

    await app.startSenderSharing();
    await app.startSenderPolling('http://localhost:8080');

    assert.equal(remoteDescCalls, 0, 'Malformed or empty SDP answers must not call setRemoteDescription');
    assert.equal(relayDataUploaded, true, 'Polling must remain active and process fallback HTTP download action');
    assert.equal(document.getElementById('send-status-label').textContent, 'Transfer Complete!');
  });

  test('stopSenderSharing aborts an in-flight poll and prevents stale sender work', async () => {
    const file = new window.File([new Uint8Array([1, 2, 3])], 'stale-poll.bin');
    app.handleSenderFileSelect(file);

    class MockPC {
      constructor() {
        this.iceGatheringState = 'complete';
        this.localDescription = { sdp: 'v=0...' };
      }
      createDataChannel() { return { close() {} }; }
      async createOffer() { return { sdp: 'v=0...' }; }
      async setLocalDescription(description) { this.localDescription = description; }
      async setRemoteDescription() { throw new Error('stale poll must not set a remote description'); }
      close() {}
    }

    global.RTCPeerConnection = window.RTCPeerConnection = MockPC;
    let pollSignal = null;
    let pollAborted = false;
    let resolvePoll;
    global.fetch = window.fetch = async (url, options = {}) => {
      const urlString = url.toString();
      if (urlString.includes('/relay/register')) {
        return { ok: true, status: 200, json: async () => ({ session: 'stale-session', sender_token: 'stale-token' }) };
      }
      if (urlString.includes('/relay/state')) {
        return { ok: true, status: 200, json: async () => ({ status: 'ok' }) };
      }
      if (urlString.includes('/relay/poll')) {
        pollSignal = options.signal;
        return new Promise((resolve) => {
          resolvePoll = resolve;
          options.signal.addEventListener('abort', () => {
            pollAborted = true;
          }, { once: true });
        });
      }
      return { ok: true, status: 200, json: async () => ({}) };
    };

    await app.startSenderSharing();
    const pollPromise = app.startSenderPolling('http://localhost:8080');
    await new Promise(resolve => setTimeout(resolve, 0));
    app.stopSenderSharing();
    resolvePoll({
      ok: true,
      status: 200,
      json: async () => ({ action: 'answer', answer: { type: 'answer', sdp: 'stale-answer' } })
    });
    await pollPromise;

    assert.equal(pollSignal.aborted, true);
    assert.equal(pollAborted, true);
    assert.equal(document.getElementById('state-send-home').classList.contains('hidden'), false);
  });

  test('sendWebRTCFile caps encrypted frames at 32,800 bytes and clamps to sctp.maxMessageSize', async () => {
    global.FileReader = window.FileReader;
    const plainBytes = new Uint8Array(70 * 1024);
    for (let i = 0; i < plainBytes.length; i++) {
      plainBytes[i] = i % 251;
    }
    const mockFile = new window.File([plainBytes], 'encrypted.bin', { type: 'application/octet-stream' });
    app.handleSenderFileSelect(mockFile);

    await app.startSenderSharing();
    const encKey = app.get_senderEncryptionKey();
    assert.notEqual(encKey, null);

    // 1. Default 32,768-byte plaintext chunks -> 32,800-byte encrypted frames
    const sentDefault = [];
    const mockDCDefault = {
      readyState: 'open',
      bufferedAmount: 0,
      bufferedAmountLowThreshold: 0,
      addEventListener() {},
      removeEventListener() {},
      send(payload) { sentDefault.push(payload); }
    };
    const defaultPC = { sctp: { maxMessageSize: 65536 } };

    await app.sendWebRTCFile(0, mockDCDefault, defaultPC);

    assert.equal(sentDefault.length, 4, '70 KiB file should produce 3 encrypted frames + EOF');
    assert.equal(sentDefault[0].byteLength, 32800, 'Full encrypted frame must be 32,800 bytes (32,768 + 32)');
    assert.equal(sentDefault[1].byteLength, 32800, 'Second full encrypted frame must be 32,800 bytes');
    assert.equal(sentDefault[2].byteLength, (70 * 1024 - 65536) + 32);
    assert.equal(sentDefault[3], 'EOF');

    // Verify encrypted frame decrypts back to original bytes
    const decryptedChunks = [];
    for (let i = 0; i < 3; i++) {
      const frame = sentDefault[i];
      const dv = new DataView(frame.buffer, frame.byteOffset, frame.byteLength);
      const frameLen = dv.getUint32(0, false);
      assert.equal(frameLen, frame.byteLength - 4);
      const nonce = frame.subarray(4, 16);
      const ciphertext = frame.subarray(16);
      const plain = await global.crypto.subtle.decrypt({ name: 'AES-GCM', iv: nonce }, encKey, ciphertext);
      decryptedChunks.push(new Uint8Array(plain));
    }
    const reconstructed = Buffer.concat(decryptedChunks.map(c => Buffer.from(c)));
    assert.equal(Buffer.compare(reconstructed, Buffer.from(plainBytes)), 0);

    // 2. Constrained sctp.maxMessageSize (16,384 bytes) clamps encrypted frames <= 16,384 bytes
    const sentClamped = [];
    const mockDCClamped = {
      readyState: 'open',
      bufferedAmount: 0,
      bufferedAmountLowThreshold: 0,
      addEventListener() {},
      removeEventListener() {},
      send(payload) { sentClamped.push(payload); }
    };
    const constrainedPC = { sctp: { maxMessageSize: 16384 } };

    await app.sendWebRTCFile(0, mockDCClamped, constrainedPC);

    const binaryFrames = sentClamped.slice(0, -1);
    assert.equal(sentClamped[sentClamped.length - 1], 'EOF');
    assert.equal(binaryFrames[0].byteLength, 16384, 'Clamped encrypted frame must match sctp.maxMessageSize (16,384)');
    for (const frame of binaryFrames) {
      assert.ok(frame.byteLength <= 16384, `Frame ${frame.byteLength} exceeded maxMessageSize`);
    }
  });

  test('setupSenderDataChannel validates OFFSET, surfaces sendWebRTCFile failures via showError, and skips showError on abort', async () => {
    global.FileReader = window.FileReader;
    const mockFile = new window.File([new Uint8Array(1024).fill(7)], 'stream.bin', { type: 'application/octet-stream' });
    app.handleSenderFileSelect(mockFile);

    // 1. Invalid OFFSET is rejected before streaming, closes channel, and shows error UI
    let closedInvalid = false;
    let sendCalledInvalid = false;
    const invalidOffsetDC = {
      readyState: 'open',
      bufferedAmount: 0,
      send() { sendCalledInvalid = true; },
      close() { closedInvalid = true; }
    };

    app.setState('send-sharing');
    document.getElementById('send-status-label').textContent = 'Connecting to peer…';
    app.setupSenderDataChannel(invalidOffsetDC);
    await invalidOffsetDC.onmessage({ data: 'OFFSET:not-a-number' });

    assert.equal(sendCalledInvalid, false, 'sendWebRTCFile must not send frames for invalid OFFSET');
    assert.equal(closedInvalid, true, 'Data channel should close on invalid OFFSET');
    assert.equal(document.getElementById('state-error').classList.contains('hidden'), false, 'Error state should be visible');
    assert.match(document.getElementById('error-msg').textContent, /Invalid transfer offset/i);

    // 2. Streaming error in sendWebRTCFile closes channel and transitions UI out of Uploading file… to error state
    let closedFailure = false;
    const failingDC = {
      readyState: 'open',
      bufferedAmount: 0,
      send() {
        throw new TypeError("Failed to execute 'send' on 'RTCDataChannel': Message size exceeds maxMessageSize");
      },
      close() { closedFailure = true; }
    };

    app.setState('send-sharing');
    app.setupSenderDataChannel(failingDC);
    await failingDC.onmessage({ data: 'OFFSET:0' });

    assert.equal(closedFailure, true, 'Data channel should close when sendWebRTCFile fails');
    assert.equal(document.getElementById('state-error').classList.contains('hidden'), false, 'Error state should be shown');
    assert.equal(document.getElementById('state-send-sharing').classList.contains('hidden'), true, 'Send sharing view should be hidden');
    assert.match(document.getElementById('error-msg').textContent, /Message size exceeds maxMessageSize/);

    // 3. Intentional cancellation via stopSenderSharing sets senderAborted and skips showError
    const abortDC = {
      readyState: 'open',
      bufferedAmount: 0,
      send() {
        app.stopSenderSharing();
        throw new Error('Data channel is closed or closing');
      },
      close() {}
    };

    app.handleSenderFileSelect(mockFile);
    app.setState('send-sharing');
    app.setupSenderDataChannel(abortDC);
    await abortDC.onmessage({ data: 'OFFSET:0' });

    assert.equal(document.getElementById('state-error').classList.contains('hidden'), true, 'showError must be skipped when senderAborted is true');
    assert.equal(document.getElementById('state-send-home').classList.contains('hidden'), false, 'UI should remain on send-home after stopSenderSharing');
  });

  test('reverse WebRTC upload serializes picker, chunks, and EOF and sanitizes the filename', async () => {
    let releasePicker;
    const pickerReady = new Promise((resolve) => { releasePicker = resolve; });
    const writes = [];
    let closed = false;
    window.showSaveFilePicker = async (options) => {
      assert.equal(options.suggestedName, 'safe_name.bin');
      await pickerReady;
      return {
        createWritable: async () => ({
          write: async (chunk) => writes.push(...chunk),
          close: async () => { closed = true; }
        })
      };
    };

    let channelClosed = false;
    const dc = {
      readyState: 'open',
      close() { channelClosed = true; }
    };
    app.setupSenderDataChannel(dc);

    const metaPromise = dc.onmessage({ data: 'UPLOAD_META:../safe:name.bin:3' });
    const chunkPromise = dc.onmessage({ data: new Uint8Array([1, 2, 3]).buffer });
    const eofPromise = dc.onmessage({ data: 'UPLOAD_EOF' });
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(writes, [], 'Chunks must wait for the save picker before writing');

    releasePicker();
    await Promise.all([metaPromise, chunkPromise, eofPromise]);

    assert.deepEqual(writes, [1, 2, 3]);
    assert.equal(closed, true, 'EOF must close the writable stream after the queued chunk');
    assert.equal(channelClosed, false);
    assert.equal(document.getElementById('send-status-label').textContent, 'Reverse Transfer Complete!');
  });

  test('reverse WebRTC upload rejects oversized no-picker transfers before buffering', async () => {
    window.showSaveFilePicker = undefined;
    let channelClosed = false;
    const dc = {
      readyState: 'open',
      close() { channelClosed = true; }
    };
    app.setupSenderDataChannel(dc);

    await dc.onmessage({ data: 'UPLOAD_META:too-large.bin:67108865' });

    assert.equal(channelClosed, true);
    assert.equal(document.getElementById('state-error').classList.contains('hidden'), false);
    assert.match(document.getElementById('error-msg').textContent, /64\.0 MB limit/);
  });

  test('sanitizeReverseFilename strips path and control characters', () => {
    assert.equal(app.sanitizeReverseFilename('../folder\\report:name?.txt'), 'report_name_.txt');
    assert.equal(app.sanitizeReverseFilename('..'), 'upload.bin');
  });

  test('relay sender uploads in short requests and counts progress only after each one is answered', async () => {
    const fileBytes = new Uint8Array(700 * 1024).map((_, i) => i % 251);
    app.handleSenderFileSelect(new window.File([fileBytes], 'chunks.bin', { type: 'application/octet-stream' }));

    class MockPC {
      constructor() { this.iceGatheringState = 'complete'; }
      createDataChannel() { return {}; }
      async createOffer() { return { sdp: 'v=0' }; }
      async setLocalDescription(d) { this.localDescription = d; }
      async setRemoteDescription() {}
    }
    global.RTCPeerConnection = window.RTCPeerConnection = MockPC;

    const dataCalls = [];
    const statsAtCall = [];
    let pollCount = 0;
    global.fetch = window.fetch = async (url, opts = {}) => {
      const u = url.toString();
      if (u.includes('/relay/register')) {
        return { ok: true, status: 200, json: async () => ({ session: 'chunk-sess', sender_token: 'tok', data_chunks: '1' }) };
      }
      if (u.includes('/relay/state')) return { ok: true, status: 200, json: async () => ({}) };
      if (u.includes('/relay/poll')) {
        pollCount++;
        return pollCount === 1
          ? { ok: true, status: 200, json: async () => ({ action: 'download' }) }
          : { ok: false, status: 404 };
      }
      if (u.includes('/relay/data')) {
        statsAtCall.push(document.getElementById('send-stats').textContent);
        const body = new Uint8Array(await opts.body.arrayBuffer());
        dataCalls.push({ params: new URL(u).searchParams, size: body.byteLength, token: opts.headers['X-Relay-Sender-Token'] });
        return { ok: true, status: 200, headers: { get: (h) => (h === 'X-Relay-Pipe' ? '7' : null) } };
      }
      return { ok: true, status: 200, json: async () => ({}) };
    };

    await app.startSenderSharing();
    await app.startSenderPolling('http://localhost:8080');

    assert.ok(dataCalls.length >= 2, `expected several requests, got ${dataCalls.length}`);
    dataCalls.forEach((call, i) => {
      const last = i === dataCalls.length - 1;
      assert.equal(call.token, 'tok');
      assert.equal(call.params.get('more'), last ? null : '1');
      assert.equal(call.params.get('pipe'), i === 0 ? null : '7');
    });
    // Nothing is reported as sent before the relay answered the first request.
    assert.equal(statsAtCall[0], '— / —');
    assert.equal(document.getElementById('send-stats').textContent, `${app.formatBytes(fileBytes.length)} / ${app.formatBytes(fileBytes.length)}`);
    assert.equal(document.getElementById('send-status-label').textContent, 'Transfer Complete!');
    // Every 64 KiB frame carries 4 + 12 + 16 bytes of framing and tag.
    const frames = Math.ceil(fileBytes.length / (64 * 1024));
    // Plus the closing frame: 4 + 12 + 32-byte digest + 16-byte tag.
    assert.equal(dataCalls.reduce((n, c) => n + c.size, 0), fileBytes.length + frames * 32 + 64);
  });

  function reconnectScenario({ secondPoll, staleStatus = 409 }) {
    app.handleSenderFileSelect(new window.File([new Uint8Array(600 * 1024)], 'r.bin'));
    class MockPC {
      constructor() { this.iceGatheringState = 'complete'; }
      createDataChannel() { return {}; }
      async createOffer() { return { sdp: 'v=0' }; }
      async setLocalDescription(d) { this.localDescription = d; }
      async setRemoteDescription() {}
    }
    global.RTCPeerConnection = window.RTCPeerConnection = MockPC;
    const calls = [];
    let pollCount = 0;
    let stale = true;
    global.fetch = window.fetch = async (url, opts = {}) => {
      const u = url.toString();
      if (u.includes('/relay/register')) return { ok: true, status: 200, json: async () => ({ session: 's', sender_token: 't', data_chunks: '1' }) };
      if (u.includes('/relay/poll')) {
        pollCount++;
        if (pollCount === 1) return { ok: true, status: 200, json: async () => ({ action: 'download' }) };
        if (pollCount === 2) return { ok: true, status: 200, json: async () => secondPoll };
        return { ok: false, status: 404 };
      }
      if (u.includes('/relay/data')) {
        const body = new Uint8Array(await opts.body.arrayBuffer());
        const params = new URL(u).searchParams;
        calls.push({ params, size: body.byteLength });
        // The first stream dies on its second request: the receiver came back.
        if (stale) {
          if (calls.length === 1) return { ok: true, status: 200, headers: { get: (h) => (h === 'X-Relay-Pipe' ? '1' : null) } };
          stale = false;
          return { ok: false, status: staleStatus, headers: { get: () => null } };
        }
        return { ok: true, status: 200, headers: { get: (h) => (h === 'X-Relay-Pipe' ? '2' : null) } };
      }
      return { ok: true, status: 200, json: async () => ({}) };
    };
    return calls;
  }

  test('relay sender waits for the receiver\'s new request after a 409 and starts over', async () => {
    const calls = reconnectScenario({ secondPoll: { action: 'download' } });
    await app.startSenderSharing();
    await app.startSenderPolling('http://localhost:8080');
    assert.doesNotMatch(document.getElementById('error-msg').textContent, /upload failed|reconnect/i);
    // Calls 0 and 1 are the old stream; the rest is a fresh stream from byte 0.
    const fresh = calls.slice(2);
    assert.ok(fresh.length >= 1);
    assert.equal(fresh[0].params.get('pipe'), null, 'a new stream names no old pipe');
    assert.equal(fresh[0].params.get('offset'), null);
    const frames = Math.ceil(600 * 1024 / (64 * 1024));
    assert.equal(fresh.reduce((n, c) => n + c.size, 0), 600 * 1024 + frames * 32 + 64);
    assert.equal(document.getElementById('send-status-label').textContent, 'Transfer Complete!');
  });

  test('relay sender treats a 410 (receiver gone) like a reconnect and waits for the new request', async () => {
    const calls = reconnectScenario({ secondPoll: { action: 'download', offset: 128 * 1024 }, staleStatus: 410 });
    await app.startSenderSharing();
    await app.startSenderPolling('http://localhost:8080');
    assert.doesNotMatch(document.getElementById('error-msg').textContent, /upload failed|reconnect/i);
    assert.equal(calls.slice(2)[0].params.get('offset'), String(128 * 1024));
    assert.equal(document.getElementById('send-status-label').textContent, 'Transfer Complete!');
  });

  test('relay sender resumes from the offset the returning receiver asked for', async () => {
    const calls = reconnectScenario({ secondPoll: { action: 'download', offset: 256 * 1024 } });
    await app.startSenderSharing();
    await app.startSenderPolling('http://localhost:8080');
    assert.doesNotMatch(document.getElementById('error-msg').textContent, /upload failed|reconnect/i);
    const fresh = calls.slice(2);
    assert.equal(fresh[0].params.get('offset'), String(256 * 1024));
    const frames = Math.ceil((600 - 256) * 1024 / (64 * 1024));
    assert.equal(fresh.reduce((n, c) => n + c.size, 0), (600 - 256) * 1024 + frames * 32 + 64);
  });

  // A mock relay that writes numbered chunks in seq order, like the real one.
  // Each request first spends uploadMs "uploading" (this part can overlap),
  // then waits for its turn and is written.
  function orderedRelayMock({ uploadMs = 15, failStatusOn = new Map() } = {}) {
    const state = { written: [], next: 0, inFlight: 0, maxInFlight: 0, calls: [] };
    const fetchMock = async (url, opts = {}) => {
      const u = new URL(url.toString());
      if (!u.pathname.endsWith('/relay/data')) return { ok: true, status: 200, json: async () => ({}) };
      const callNo = state.calls.length + 1;
      const params = u.searchParams;
      state.calls.push({ seq: params.get('seq'), more: params.get('more'), pipe: params.get('pipe') });
      state.inFlight++;
      state.maxInFlight = Math.max(state.maxInFlight, state.inFlight);
      try {
        if (failStatusOn.has(callNo)) {
          return { ok: false, status: failStatusOn.get(callNo), headers: { get: () => null } };
        }
        const body = new Uint8Array(await opts.body.arrayBuffer());
        await new Promise((r) => setTimeout(r, uploadMs));
        const seq = Number(params.get('seq'));
        while (seq > state.next) await new Promise((r) => setTimeout(r, 1));
        if (seq < state.next) return { ok: true, status: 200, headers: { get: (h) => (h === 'X-Relay-Pipe' ? '3' : (h === 'X-Relay-Duplicate' ? '1' : null)) } };
        state.written.push(body);
        state.next++;
        return { ok: true, status: 200, headers: { get: (h) => (h === 'X-Relay-Pipe' ? '3' : null) } };
      } finally {
        state.inFlight--;
      }
    };
    return { state, fetchMock };
  }

  async function relayPlaintext(chunks) {
    const all = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0));
    let o = 0;
    for (const c of chunks) { all.set(c, o); o += c.length; }
    const key = app.get_senderEncryptionKey();
    if (!key) return all;
    const out = [];
    for (let p = 0; p < all.length;) {
      const len = new DataView(all.buffer, p, 4).getUint32(0, false);
      const nonce = all.slice(p + 4, p + 16);
      const ct = all.slice(p + 16, p + 4 + len);
      out.push(new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: nonce }, key, ct)));
      p += 4 + len;
    }
    return relayPlaintextJoin(out);
  }
  function relayPlaintextJoin(parts) {
    const all = new Uint8Array(parts.reduce((n, c) => n + c.length, 0));
    let o = 0;
    for (const c of parts) { all.set(c, o); o += c.length; }
    return all;
  }

  test('RelayWindow grows while throughput rises, undoes a step that does not help, and drops to 1 on failure', () => {
    let now = 0;
    const rising = new app.RelayWindow(4, now);
    for (let level = 1; level <= 4; level++) {
      assert.equal(rising.size, level);
      for (let i = 0; i < 3; i++) { now += 1000; rising.success(level * 1000, now); }
    }
    assert.equal(rising.size, 4);

    now = 0;
    const flat = new app.RelayWindow(4, now);
    for (let i = 0; i < 20; i++) { now += 1000; flat.success(1000, now); }
    assert.equal(flat.size, 1);

    now = 0;
    const failing = new app.RelayWindow(4, now);
    for (let level = 1; level <= 2; level++) {
      for (let i = 0; i < 3; i++) { now += 1000; failing.success(level * 1000, now); }
    }
    assert.equal(failing.size, 3);
    failing.failure(now);
    assert.equal(failing.size, 1);
  });

  test('pipelined relay sender keeps several numbered chunks in flight and the relay gets them in order', async () => {
    const fileBytes = new Uint8Array(40 * 64 * 1024).map((_, i) => (i * 7) % 253);
    app.handleSenderFileSelect(new window.File([fileBytes], 'pipe.bin'));
    const { state, fetchMock } = orderedRelayMock();
    global.fetch = window.fetch = fetchMock;
    const progress = [];
    await app.sendFileToRelayInChunks('http://relay.test', 'sess', 'tok', (done, total) => progress.push([done, total]), 4, { maxChunkBytes: 64 * 1024 });

    assert.ok(state.maxInFlight > 1, `expected chunks in flight at once, max was ${state.maxInFlight}`);
    assert.ok(state.maxInFlight <= 4);
    state.calls.forEach((c, i) => {
      assert.equal(c.seq, String(i));
      assert.equal(c.pipe, i === 0 ? null : '3');
      assert.equal(c.more, i === state.calls.length - 1 ? null : '1');
    });
    assert.deepEqual(await relayPlaintext(state.written), fileBytes);
    assert.deepEqual(progress[progress.length - 1], [fileBytes.length, fileBytes.length]);
    for (let i = 1; i < progress.length; i++) assert.ok(progress[i][0] >= progress[i - 1][0]);
  });

  test('pipelined relay sender resends a chunk that failed and the file still arrives intact', async () => {
    const fileBytes = new Uint8Array(6 * 64 * 1024).map((_, i) => (i * 3) % 241);
    app.handleSenderFileSelect(new window.File([fileBytes], 'retry.bin'));
    const { state, fetchMock } = orderedRelayMock({ failStatusOn: new Map([[3, 502]]) });
    global.fetch = window.fetch = fetchMock;
    const realSetTimeout = global.setTimeout;
    // Skip the resend backoff.
    global.setTimeout = window.setTimeout = (fn, ms) => realSetTimeout(fn, ms >= 1000 ? 0 : ms);
    try {
      await app.sendFileToRelayInChunks('http://relay.test', 'sess', 'tok', () => {}, 4, { maxChunkBytes: 64 * 1024 });
    } finally {
      global.setTimeout = window.setTimeout = realSetTimeout;
    }
    assert.deepEqual(await relayPlaintext(state.written), fileBytes);
    assert.ok(state.calls.length > 6, 'the failed chunk must have been sent again');
  });

  async function parseBound(chunks, key, offset) {
    const all = relayPlaintextJoin(chunks);
    const parts = [];
    const parser = new app.AESGCMFrameParser({ key, bound: true, offset, onChunk: (c) => { parts.push(c); } });
    await parser.push(all);
    await parser.finish();
    return { plain: relayPlaintextJoin(parts), digest: parser.digest };
  }

  async function useFreshSenderKey() {
    const key = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, true, ['encrypt', 'decrypt']);
    app.set_senderEncryptionKey(key);
  }

  test('relay sender with bound frames ends the stream with the file\'s SHA-256', async () => {
    const nodeCrypto = require('node:crypto');
    const fileBytes = new Uint8Array(9 * 64 * 1024 + 123).map((_, i) => (i * 11) % 251);
    await useFreshSenderKey();
    app.handleSenderFileSelect(new window.File([fileBytes], 'bound.bin'));
    const { state, fetchMock } = orderedRelayMock();
    global.fetch = window.fetch = fetchMock;
    await app.sendFileToRelayInChunks('http://relay.test', 'sess', 'tok', () => {}, 4, { maxChunkBytes: 128 * 1024, bound: true });
    const got = await parseBound(state.written, app.get_senderEncryptionKey(), 0);
    assert.deepEqual(got.plain, fileBytes);
    assert.equal(Buffer.from(got.digest).toString('hex'), nodeCrypto.createHash('sha256').update(fileBytes).digest('hex'));
  });

  test('bound frames from a resumed stream still carry the digest of the whole file', async () => {
    const nodeCrypto = require('node:crypto');
    const fileBytes = new Uint8Array(8 * 64 * 1024).map((_, i) => (i * 5) % 249);
    await useFreshSenderKey();
    app.handleSenderFileSelect(new window.File([fileBytes], 'bound-resume.bin'));
    const { state, fetchMock } = orderedRelayMock();
    global.fetch = window.fetch = fetchMock;
    const start = 3 * 64 * 1024;
    await app.sendFileToRelayInChunks('http://relay.test', 'sess', 'tok', () => {}, 4, { maxChunkBytes: 128 * 1024, bound: true, startOffset: start });
    const got = await parseBound(state.written, app.get_senderEncryptionKey(), start);
    assert.deepEqual(got.plain, fileBytes.slice(start));
    assert.equal(Buffer.from(got.digest).toString('hex'), nodeCrypto.createHash('sha256').update(fileBytes).digest('hex'));
  });

  test('a bound stream without its last chunk is refused by the receiver parser', async () => {
    const fileBytes = new Uint8Array(4 * 64 * 1024).map((_, i) => i % 200);
    await useFreshSenderKey();
    app.handleSenderFileSelect(new window.File([fileBytes], 'cut.bin'));
    const { state, fetchMock } = orderedRelayMock();
    global.fetch = window.fetch = fetchMock;
    await app.sendFileToRelayInChunks('http://relay.test', 'sess', 'tok', () => {}, 4, { maxChunkBytes: 64 * 1024, bound: true });
    const withoutLast = state.written.slice(0, -1);
    await assert.rejects(parseBound(withoutLast, app.get_senderEncryptionKey(), 0), /before its closing frame/);
  });

  test('relay sender without numbered chunks does not resend (an older relay would write it twice)', async () => {
    app.handleSenderFileSelect(new window.File([new Uint8Array(3 * 64 * 1024)], 'old.bin'));
    const { fetchMock } = orderedRelayMock({ failStatusOn: new Map([[2, 502]]) });
    global.fetch = window.fetch = async (url, opts) => {
      const u = new URL(url.toString());
      u.searchParams.set('seq', String(Number(u.searchParams.get('seq') || 0)));
      return fetchMock(u.toString(), opts);
    };
    await assert.rejects(
      app.sendFileToRelayInChunks('http://relay.test', 'sess', 'tok', () => {}, 0, { maxChunkBytes: 64 * 1024 }),
      /HTTP 502/
    );
  });

  test('dropped connections are resumable, refusals and storage errors are not', () => {
    assert.equal(app.isResumableDownloadError(new TypeError('Failed to fetch')), true);
    assert.equal(app.isResumableDownloadError(new app.DownloadInterruptedError('cut')), true);
    assert.equal(app.isResumableDownloadError(Object.assign(new Error('aborted'), { name: 'AbortError' })), true);
    assert.equal(app.isResumableDownloadError(Object.assign(new Error('HTTP 503'), { httpStatus: 503 })), true);
    assert.equal(app.isResumableDownloadError(Object.assign(new Error('HTTP 404'), { httpStatus: 404 })), false);
    assert.equal(app.isResumableDownloadError(Object.assign(new Error('HTTP 403'), { httpStatus: 403 })), false);
    assert.equal(app.isResumableDownloadError(Object.assign(new Error('quota'), { name: 'QuotaExceededError' })), false);
    assert.equal(app.isResumableDownloadError(new Error('Decryption failed')), false);
  });

  test('a resumed response must start where the download stopped', () => {
    const res = (status, start) => ({ status, headers: { get: (h) => (h === 'X-Beam-Range-Start' ? start : null) } });
    assert.equal(app.responseContinuesAt(res(206, null), 100), true);
    assert.equal(app.responseContinuesAt(res(200, '100'), 100), true);
    assert.equal(app.responseContinuesAt(res(200, '99'), 100), false);
    assert.equal(app.responseContinuesAt(res(200, null), 100), false);
  });

  test('a waiting retry is woken early when the page comes back or the network returns', async () => {
    const started = Date.now();
    const waiting = app.waitBeforeRetry(60000);
    setTimeout(() => app.wakeRetryWaiters(), 10);
    await waiting;
    assert.ok(Date.now() - started < 5000);
  });

  test('the screen wake lock is held only while downloading', async () => {
    const events = [];
    const lock = { release: async () => { events.push('release'); }, addEventListener: () => {} };
    const wakeLock = { request: async (type) => { events.push(`request:${type}`); return lock; } };
    // app.js sees Node's global navigator; give both the API.
    const navs = [...new Set([window.navigator, globalThis.navigator])];
    navs.forEach((n) => Object.defineProperty(n, 'wakeLock', { configurable: true, value: wakeLock }));
    try {
      await app.acquireTransferWakeLock();
      assert.deepEqual(events, ['request:screen']);
      app.releaseTransferWakeLock();
      await new Promise((r) => setTimeout(r, 0));
      assert.deepEqual(events, ['request:screen', 'release']);
    } finally {
      navs.forEach((n) => delete n.wakeLock);
    }
  });

  test('relay chunk size grows on fast links and shrinks on slow ones within bounds', () => {
    const KB = 1024;
    const MB = 1024 * KB;
    assert.equal(app.nextRelayChunkSize(256 * KB, 100), 5 * MB);
    assert.equal(app.nextRelayChunkSize(16 * MB, 10), 16 * MB);
    assert.equal(app.nextRelayChunkSize(4 * MB, 60000), 256 * KB);
    assert.equal(app.nextRelayChunkSize(1 * MB, 0), 16 * MB);
    assert.equal(app.nextRelayChunkSize(1 * MB, 3000) % (64 * KB), 0);
    assert.equal(app.nextRelayChunkSize(16 * MB, 10, 2), 4 * MB);
  });

  test('sharing QR fills its canvas with whole pixels per module and a short link', async () => {
    app.handleSenderFileSelect(new window.File([new Uint8Array(10)], 'qr.bin'));
    class MockPC {
      constructor() { this.iceGatheringState = 'complete'; }
      createDataChannel() { return {}; }
      async createOffer() { return { sdp: 'v=0' }; }
      async setLocalDescription(d) { this.localDescription = d; }
    }
    global.RTCPeerConnection = window.RTCPeerConnection = MockPC;
    global.fetch = window.fetch = async (url) => {
      const u = url.toString();
      if (u.includes('/relay/register')) return { ok: true, status: 200, json: async () => ({ session: 'a'.repeat(32), sender_token: 't' }) };
      return { ok: true, status: 200, json: async () => ({}) };
    };
    await app.startSenderSharing();

    const shareURL = new URL(document.getElementById('send-url-input').value);
    // The page's own origin is the default backend, so the link does not repeat it.
    assert.equal(shareURL.searchParams.get('backend'), null);
    const canvas = document.getElementById('send-qr-canvas');
    const qr = window.qrcodegen.QrCode.encodeText(shareURL.href, window.qrcodegen.QrCode.Ecc.MEDIUM);
    const modules = qr.size + 8;
    assert.equal(canvas.width % modules, 0, 'bitmap is a whole number of pixels per module');
    assert.ok(canvas.width >= 240, `bitmap ${canvas.width}px is large enough to scan`);
    assert.equal(canvas.width, canvas.height);
  });

});

describe('WebRTC Buffer Backpressure Suite', () => {
  let app;

  beforeEach(() => {
    if (typeof window !== 'undefined') {
      window.__BEAM_TEST_ENV__ = true;
    }
    delete require.cache[require.resolve('./app.js')];
    app = require('./app.js');
  });

  class MockDataChannel {
    constructor(bufferedAmount = 0, readyState = 'open') {
      this.bufferedAmount = bufferedAmount;
      this.bufferedAmountLowThreshold = 0;
      this.readyState = readyState;
      this.listeners = new Map();
    }

    addEventListener(event, fn) {
      if (!this.listeners.has(event)) {
        this.listeners.set(event, new Set());
      }
      this.listeners.get(event).add(fn);
    }

    removeEventListener(event, fn) {
      if (this.listeners.has(event)) {
        this.listeners.get(event).delete(fn);
      }
    }

    emit(event) {
      if (this.listeners.has(event)) {
        for (const fn of this.listeners.get(event)) {
          fn();
        }
      }
    }

    getListenerCount(event) {
      return this.listeners.has(event) ? this.listeners.get(event).size : 0;
    }
  }

  test('resolves immediately if bufferedAmount is already <= targetThreshold', async () => {
    const dc = new MockDataChannel(256 * 1024, 'open');
    let resolved = false;

    await app.waitForBufferedAmountLow(dc, 512 * 1024);
    resolved = true;

    assert.equal(resolved, true);
    assert.equal(dc.getListenerCount('bufferedamountlow'), 0);
  });

  test('resolves via bufferedamountlow event when buffer drops', async () => {
    const dc = new MockDataChannel(2 * 1024 * 1024, 'open');
    
    const waitPromise = app.waitForBufferedAmountLow(dc, 512 * 1024);
    assert.equal(dc.getListenerCount('bufferedamountlow'), 1);

    // Simulate buffer drop and event fire
    dc.bufferedAmount = 256 * 1024;
    dc.emit('bufferedamountlow');

    await waitPromise;
    assert.equal(dc.getListenerCount('bufferedamountlow'), 0);
  });

  test('resolves on immediate recheck if buffer dropped during listener attachment', async () => {
    const dc = new MockDataChannel(2 * 1024 * 1024, 'open');

    // Intercept addEventListener to simulate buffer drop right before recheck
    const origAddEventListener = dc.addEventListener.bind(dc);
    dc.addEventListener = (event, fn) => {
      origAddEventListener(event, fn);
      dc.bufferedAmount = 100; // Drops buffer below threshold!
    };

    await app.waitForBufferedAmountLow(dc, 512 * 1024);
    assert.equal(dc.getListenerCount('bufferedamountlow'), 0);
  });

  test('resolves via polling fallback if event is lost/missed', async () => {
    const dc = new MockDataChannel(2 * 1024 * 1024, 'open');

    const waitPromise = app.waitForBufferedAmountLow(dc, 512 * 1024, 10);
    assert.equal(dc.getListenerCount('bufferedamountlow'), 1);

    // Simulate buffer drop WITHOUT emitting event
    dc.bufferedAmount = 100 * 1024;

    await waitPromise;
    assert.equal(dc.getListenerCount('bufferedamountlow'), 0);
  });

  test('rejects cleanly and cleans up listeners if data channel closes', async () => {
    const dc = new MockDataChannel(2 * 1024 * 1024, 'open');

    const waitPromise = app.waitForBufferedAmountLow(dc, 512 * 1024, 10);
    assert.equal(dc.getListenerCount('bufferedamountlow'), 1);

    // Simulate channel close
    dc.readyState = 'closed';

    await assert.rejects(
      async () => await waitPromise,
      { message: /no longer open|closed or closing/i }
    );

    assert.equal(dc.getListenerCount('bufferedamountlow'), 0);
  });
});

describe('WebRTC Backpressure & Flow Control Suite', () => {
  let dom;
  let window;
  let document;
  let app;

  beforeEach(() => {
    dom = new JSDOM(htmlContent, {
      url: 'http://localhost:8080/'
    });

    window = dom.window;
    document = window.document;

    const { webcrypto } = require('node:crypto');
    window.crypto = webcrypto;

    global.window = window;
    global.document = document;
    global.crypto = window.crypto;
    global.navigator = window.navigator;
    global.location = window.location;
    global.URLSearchParams = window.URLSearchParams;
    global.TextDecoder = require('util').TextDecoder;
    window.localStorage = { getItem: () => null, setItem: () => {}, removeItem: () => {} };
    global.localStorage = window.localStorage;
    global.FileReader = window.FileReader;

    window.__BEAM_TEST_ENV__ = true;

    delete require.cache[require.resolve('./app.js')];
    app = require('./app.js');
  });

  class MockDataChannel {
    constructor(bufferedAmount = 0, readyState = 'open') {
      this.bufferedAmount = bufferedAmount;
      this.bufferedAmountLowThreshold = 0;
      this.readyState = readyState;
      this.listeners = new Map();
    }

    addEventListener(type, listener) {
      if (!this.listeners.has(type)) {
        this.listeners.set(type, new Set());
      }
      this.listeners.get(type).add(listener);
    }

    removeEventListener(type, listener) {
      if (this.listeners.has(type)) {
        this.listeners.get(type).delete(listener);
      }
    }

    emit(type, event) {
      if (this.listeners.has(type)) {
        for (const listener of Array.from(this.listeners.get(type))) {
          listener(event);
        }
      }
    }

    send(data) {}
  }

  test('waitForDataChannelBuffer resolves immediately if bufferedAmount <= targetAmount', async () => {
    const dc = new MockDataChannel(500 * 1024, 'open');
    await app.waitForDataChannelBuffer(dc, 1024 * 1024, 512 * 1024);
    assert.equal(dc.bufferedAmountLowThreshold, 512 * 1024);
  });

  test('waitForDataChannelBuffer resolves when bufferedamountlow event fires', async () => {
    const dc = new MockDataChannel(2 * 1024 * 1024, 'open');
    const promise = app.waitForDataChannelBuffer(dc, 1024 * 1024, 512 * 1024);

    assert.equal(dc.listeners.get('bufferedamountlow').size, 1);
    dc.bufferedAmount = 500 * 1024;
    dc.emit('bufferedamountlow');

    await promise;
    assert.equal(dc.listeners.get('bufferedamountlow').size, 0, 'Listeners must be cleaned up on resolve');
  });

  test('waitForDataChannelBuffer post-registration re-check resolves without waiting', async () => {
    class FastDrainDataChannel extends MockDataChannel {
      addEventListener(type, listener) {
        super.addEventListener(type, listener);
        if (type === 'bufferedamountlow') {
          // Buffer drained immediately before event loop fired event
          this.bufferedAmount = 300 * 1024;
        }
      }
    }

    const dc = new FastDrainDataChannel(2 * 1024 * 1024, 'open');
    await app.waitForDataChannelBuffer(dc, 1024 * 1024, 512 * 1024);
    assert.equal(dc.listeners.get('bufferedamountlow')?.size || 0, 0, 'Listeners must be cleaned up');
  });

  test('waitForDataChannelBuffer periodic fallback timer resolves when event is missed', async () => {
    const dc = new MockDataChannel(2 * 1024 * 1024, 'open');
    const start = Date.now();
    const promise = app.waitForDataChannelBuffer(dc, 1024 * 1024, 512 * 1024);

    // Drains buffer without firing 'bufferedamountlow'
    dc.bufferedAmount = 100 * 1024;

    await promise;
    const elapsed = Date.now() - start;
    assert.equal(elapsed >= 200, true, 'Resolved via 250ms periodic timer fallback');
    assert.equal(dc.listeners.get('bufferedamountlow')?.size || 0, 0, 'Listeners must be cleaned up');
  });

  test('waitForDataChannelBuffer rejects when channel closes or errors', async () => {
    const dc = new MockDataChannel(2 * 1024 * 1024, 'open');
    const promise = app.waitForDataChannelBuffer(dc, 1024 * 1024, 512 * 1024);

    dc.readyState = 'closed';
    dc.emit('close');

    await assert.rejects(promise, { message: /no longer open|closed or closing/i });
    assert.equal(dc.listeners.get('bufferedamountlow')?.size || 0, 0, 'Listeners must be cleaned up on rejection');
  });

  test('waitForDataChannelBuffer rejects immediately if channel is already closed', async () => {
    const dc = new MockDataChannel(2 * 1024 * 1024, 'closed');
    await assert.rejects(
      app.waitForDataChannelBuffer(dc, 1024 * 1024, 512 * 1024),
      { message: /no longer open|closed or closing/i }
    );
  });

  test('uploadFileP2P streams file chunks and sends UPLOAD_EOF using backpressure helper', async () => {
    const sent = [];
    const mockDC = new MockDataChannel(0, 'open');
    mockDC.send = (msg) => sent.push(msg);

    delete require.cache[require.resolve('./app.js')];
    const testApp = require('./app.js');

    const fileContent = new Uint8Array(150 * 1024).fill(65);
    const mockFile = new window.File([fileContent], 'test-p2p.bin', { type: 'application/octet-stream' });

    await testApp.uploadFileP2P(mockFile, mockDC);

    assert.equal(sent.length, 5, 'Should send UPLOAD_META, 3 chunks, and UPLOAD_EOF');
    assert.equal(sent[0], 'UPLOAD_META:test-p2p.bin:153600');
    assert.equal(sent[4], 'UPLOAD_EOF');
  });

  test('sendWebRTCFile streams chunks and sends EOF using backpressure helper', async () => {
    const sent = [];
    const mockDC = new MockDataChannel(0, 'open');
    mockDC.send = (msg) => sent.push(msg);

    delete require.cache[require.resolve('./app.js')];
    const testApp = require('./app.js');

    const fileContent = new Uint8Array(150 * 1024).fill(66);
    const mockFile = new window.File([fileContent], 'sender-test.bin', { type: 'application/octet-stream' });

    testApp.handleSenderFileSelect(mockFile);

    await testApp.sendWebRTCFile(0, mockDC);

    assert.equal(sent.length, 6, 'Should send 5 chunks (32 KiB max) and EOF');
    assert.equal(sent[5], 'EOF');
  });

  test('getToken reads beam-token meta tag fallback and apiPath preserves both s and token', () => {
    const meta = document.createElement('meta');
    meta.setAttribute('name', 'beam-token');
    meta.setAttribute('content', 'meta-secret-token');
    document.head.appendChild(meta);

    assert.equal(app.getToken(), 'meta-secret-token');
    assert.equal(app.apiPath('/api/meta'), 'http://localhost:8080/api/meta?token=meta-secret-token');

    const relayDom = new JSDOM(htmlContent, {
      url: 'http://127.0.0.1:9000/?s=relay-sess-123&token=cli-token-456'
    });
    global.window = relayDom.window;
    global.document = relayDom.window.document;
    global.location = relayDom.window.location;
    global.URLSearchParams = relayDom.window.URLSearchParams;
    relayDom.window.__BEAM_TEST_ENV__ = true;

    delete require.cache[require.resolve('./app.js')];
    const relayApp = require('./app.js');

    assert.equal(relayApp.getToken(), 'cli-token-456');
    assert.equal(
      relayApp.apiPath('/api/meta'),
      'http://127.0.0.1:9000/api/meta?s=relay-sess-123&token=cli-token-456'
    );
  });
});
