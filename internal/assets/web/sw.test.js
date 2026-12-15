const { test, describe, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');

describe('Service Worker Stream Cleanup & RFC 6266 Tests', () => {
  let listeners = {};
  let mockSelf;

  beforeEach(() => {
    listeners = {};
    mockSelf = {
      addEventListener: (event, cb) => {
        listeners[event] = cb;
      },
      skipWaiting: () => {},
      clients: { claim: async () => {} }
    };
    global.self = mockSelf;

    // Reset module cache so sw.js re-registers event listeners
    delete require.cache[require.resolve('./sw.js')];
  });

  afterEach(() => {
    delete global.self;
  });

  test('Service worker posts READY message on port upon INIT_PORT', () => {
    const { streamMap } = require('./sw.js');
    const url = '/sw-download-pipe/test-port-ready';

    let postedMessages = [];
    const mockPort = {
      onmessage: null,
      onmessageerror: null,
      close: () => {},
      postMessage: (msg) => { postedMessages.push(msg); }
    };

    listeners['message']({
      data: {
        type: 'INIT_PORT',
        url,
        filename: 'test.bin',
        size: 100,
        mime: 'application/octet-stream'
      },
      ports: [mockPort]
    });

    assert.equal(streamMap.has(url), true);
    assert.equal(postedMessages.some(m => m && (m.type === 'PORT_READY' || m.type === 'READY')), true);
  });

  test('formatContentDisposition formats RFC 6266 dual parameters correctly', () => {
    const { formatContentDisposition } = require('./sw.js');

    // Case 1: Standard filename with spaces and parentheses
    const header1 = formatContentDisposition('Project Report (2026).pdf');
    assert.equal(
      header1,
      'attachment; filename="Project Report (2026).pdf"; filename*=UTF-8\'\'Project%20Report%20%282026%29.pdf'
    );

    // Case 2: Non-ASCII characters (unicode)
    const header2 = formatContentDisposition('résumé.pdf');
    assert.equal(
      header2,
      'attachment; filename="resume.pdf"; filename*=UTF-8\'\'r%C3%A9sum%C3%A9.pdf'
    );

    // Case 3: Quotes in filename
    const header3 = formatContentDisposition('file "test".txt');
    assert.equal(
      header3,
      'attachment; filename="file \\"test\\".txt"; filename*=UTF-8\'\'file%20%22test%22.txt'
    );

    // Case 4: Special RFC 5987 characters (single quote, asterisk) and backslashes
    const header4 = formatContentDisposition("test'file*.txt");
    assert.equal(
      header4,
      'attachment; filename="test\'file*.txt"; filename*=UTF-8\'\'test%27file%2A.txt'
    );

    // Case 5: Empty or missing filename fallback
    const header5 = formatContentDisposition('');
    assert.equal(
      header5,
      'attachment; filename="download"; filename*=UTF-8\'\'download'
    );
  });

  test('StreamMap entry deleted upon stream completion (EOF)', () => {
    const { streamMap } = require('./sw.js');
    const url = '/sw-download-pipe/test-eof';

    let closed = false;
    const mockPort = {
      onmessage: null,
      onmessageerror: null,
      close: () => { closed = true; },
      postMessage: () => {}
    };

    // Trigger INIT_PORT message
    listeners['message']({
      data: {
        type: 'INIT_PORT',
        url,
        filename: 'test.bin',
        size: 100,
        mime: 'application/octet-stream'
      },
      ports: [mockPort]
    });

    assert.equal(streamMap.has(url), true);

    // Send EOF
    mockPort.onmessage({ data: 'EOF' });

    assert.equal(streamMap.has(url), false);
    assert.equal(closed, true);
  });

  test('StreamMap entry deleted upon stream abort (ABORT)', () => {
    const { streamMap } = require('./sw.js');
    const url = '/sw-download-pipe/test-abort';

    let closed = false;
    const mockPort = {
      onmessage: null,
      onmessageerror: null,
      close: () => { closed = true; },
      postMessage: () => {}
    };

    listeners['message']({
      data: {
        type: 'INIT_PORT',
        url,
        filename: 'test.bin',
        size: 100,
        mime: 'application/octet-stream'
      },
      ports: [mockPort]
    });

    assert.equal(streamMap.has(url), true);

    // Send ABORT
    mockPort.onmessage({ data: { type: 'ABORT', reason: 'User canceled' } });

    assert.equal(streamMap.has(url), false);
    assert.equal(closed, true);
  });

  test('StreamMap entry deleted upon stream cancellation (ReadableStream cancel)', async () => {
    const { streamMap } = require('./sw.js');
    const url = '/sw-download-pipe/test-cancel';

    let postedMessage = null;
    let closed = false;
    const mockPort = {
      onmessage: null,
      onmessageerror: null,
      close: () => { closed = true; },
      postMessage: (msg) => { postedMessage = msg; }
    };

    listeners['message']({
      data: {
        type: 'INIT_PORT',
        url,
        filename: 'test.bin',
        size: 100,
        mime: 'application/octet-stream'
      },
      ports: [mockPort]
    });

    assert.equal(streamMap.has(url), true);
    const entry = streamMap.get(url);

    // Cancel the ReadableStream
    await entry.stream.cancel();

    assert.equal(streamMap.has(url), false);
    assert.deepEqual(postedMessage, { type: 'CANCEL' });
    assert.equal(closed, true);
  });

  test('StreamMap entry deleted upon port error (onmessageerror)', () => {
    const { streamMap } = require('./sw.js');
    const url = '/sw-download-pipe/test-error';

    let closed = false;
    const mockPort = {
      onmessage: null,
      onmessageerror: null,
      close: () => { closed = true; },
      postMessage: () => {}
    };

    listeners['message']({
      data: {
        type: 'INIT_PORT',
        url,
        filename: 'test.bin',
        size: 100,
        mime: 'application/octet-stream'
      },
      ports: [mockPort]
    });

    assert.equal(streamMap.has(url), true);

    // Trigger onmessageerror
    mockPort.onmessageerror();

    assert.equal(streamMap.has(url), false);
    assert.equal(closed, true);
  });

  test('StreamMap entry cleared automatically when TTL expires', async () => {
    const { streamMap, STREAM_TTL_MS } = require('./sw.js');
    const url = '/sw-download-pipe/test-ttl';

    // Mock setTimeout to capture TTL callback
    const originalSetTimeout = global.setTimeout;
    let timerCb = null;
    let timerDelay = 0;
    global.setTimeout = (cb, delay) => {
      timerCb = cb;
      timerDelay = delay;
      return 12345;
    };

    let closed = false;
    const mockPort = {
      onmessage: null,
      onmessageerror: null,
      close: () => { closed = true; },
      postMessage: () => {}
    };

    try {
      listeners['message']({
        data: {
          type: 'INIT_PORT',
          url,
          filename: 'test.bin',
          size: 100,
          mime: 'application/octet-stream'
        },
        ports: [mockPort]
      });

      assert.equal(streamMap.has(url), true);
      assert.equal(timerDelay, STREAM_TTL_MS);
      assert.notEqual(timerCb, null);

      // Trigger TTL timer expiration callback
      timerCb();

      assert.equal(streamMap.has(url), false);
      assert.equal(closed, true);
    } finally {
      global.setTimeout = originalSetTimeout;
    }
  });

  test('Fetch interceptor creates Response with RFC 6266 Content-Disposition', () => {
    const { streamMap } = require('./sw.js');
    const url = '/sw-download-pipe/test-fetch';
    const filename = 'Project Report (2026).pdf';

    const mockPort = {
      onmessage: null,
      onmessageerror: null,
      close: () => {},
      postMessage: () => {}
    };

    listeners['message']({
      data: {
        type: 'INIT_PORT',
        url,
        filename,
        size: 1024,
        mime: 'application/pdf'
      },
      ports: [mockPort]
    });

    assert.equal(streamMap.has(url), true);

    let responseResult = null;
    listeners['fetch']({
      request: { url: `http://localhost${url}` },
      respondWith: (resp) => {
        responseResult = resp;
      }
    });

    // Check that entry is deleted from streamMap upon fetch
    assert.equal(streamMap.has(url), false);
    assert.notEqual(responseResult, null);
    assert.equal(
      responseResult.headers.get('Content-Disposition'),
      'attachment; filename="Project Report (2026).pdf"; filename*=UTF-8\'\'Project%20Report%20%282026%29.pdf'
    );
    assert.equal(responseResult.headers.get('Content-Type'), 'application/pdf');
    assert.equal(responseResult.headers.get('Content-Length'), '1024');
  });

  test('INIT_PORT message handler posts READY message over message port', () => {
    require('./sw.js');
    const url = '/sw-download-pipe/test-ready';
    let readyPosted = false;

    const mockPort = {
      onmessage: null,
      onmessageerror: null,
      close: () => {},
      postMessage: (msg) => {
        if (msg && (msg.type === 'READY' || msg.type === 'PORT_READY')) {
          readyPosted = true;
        }
      }
    };

    listeners['message']({
      data: {
        type: 'INIT_PORT',
        url,
        filename: 'test.bin',
        size: 100,
        mime: 'application/octet-stream'
      },
      ports: [mockPort]
    });

    assert.equal(readyPosted, true);
    mockPort.onmessage({ data: 'EOF' });
  });

  test('Rolling inactivity timeout remains active on fetch, refreshes on chunks, and errors stalled Response stream', async () => {
    const { streamMap, STREAM_TTL_MS } = require('./sw.js');
    const url = '/sw-download-pipe/test-rolling-ttl';

    const originalSetTimeout = global.setTimeout;
    const originalClearTimeout = global.clearTimeout;
    let nextTimerId = 1;
    const activeTimers = new Map();

    global.setTimeout = (cb, delay) => {
      const id = nextTimerId++;
      activeTimers.set(id, { cb, delay });
      return id;
    };
    global.clearTimeout = (id) => {
      activeTimers.delete(id);
    };

    let portClosed = false;
    const mockPort = {
      onmessage: null,
      onmessageerror: null,
      close: () => { portClosed = true; },
      postMessage: () => {}
    };

    try {
      listeners['message']({
        data: {
          type: 'INIT_PORT',
          url,
          filename: 'large.bin',
          size: 2097152,
          mime: 'application/octet-stream'
        },
        ports: [mockPort]
      });

      assert.equal(activeTimers.size, 1);
      const initTimerId = Array.from(activeTimers.keys())[0];
      assert.equal(activeTimers.get(initTimerId).delay, STREAM_TTL_MS);

      // Attach fetch — timer must be refreshed, NOT permanently cleared
      let responseResult = null;
      listeners['fetch']({
        request: { url: `http://localhost${url}` },
        respondWith: (resp) => { responseResult = resp; }
      });

      assert.equal(streamMap.has(url), false);
      assert.notEqual(responseResult, null);
      assert.equal(activeTimers.has(initTimerId), false, 'Initial pre-fetch timer should be replaced');
      assert.equal(activeTimers.size, 1, 'Rolling inactivity timer must remain armed after fetch');
      const fetchTimerId = Array.from(activeTimers.keys())[0];

      const reader = responseResult.body.getReader();

      // Send a chunk — rolling timer must refresh again
      mockPort.onmessage({ data: new Uint8Array([1, 2, 3, 4]) });
      const firstRead = await reader.read();
      assert.equal(firstRead.done, false);
      assert.deepEqual(Array.from(firstRead.value), [1, 2, 3, 4]);

      assert.equal(activeTimers.has(fetchTimerId), false, 'Fetch timer should be replaced on chunk');
      assert.equal(activeTimers.size, 1, 'New rolling timer must be active after chunk');
      const chunkTimerId = Array.from(activeTimers.keys())[0];

      // Simulate inactivity expiration mid-stream after fetch + chunk
      const stalledTimer = activeTimers.get(chunkTimerId);
      stalledTimer.cb();

      assert.equal(activeTimers.size, 0, 'Cleanup must clear rolling timer');
      assert.equal(portClosed, true, 'Port must be closed on inactivity timeout');
      await assert.rejects(
        async () => await reader.read(),
        /Stream TTL expired/
      );
    } finally {
      global.setTimeout = originalSetTimeout;
      global.clearTimeout = originalClearTimeout;
    }
  });

  test('ABORT after fetch errors Response stream reader and clears rolling timer', async () => {
    require('./sw.js');
    const url = '/sw-download-pipe/test-abort-after-fetch';

    const originalSetTimeout = global.setTimeout;
    const originalClearTimeout = global.clearTimeout;
    let nextTimerId = 100;
    const activeTimers = new Map();

    global.setTimeout = (cb, delay) => {
      const id = nextTimerId++;
      activeTimers.set(id, { cb, delay });
      return id;
    };
    global.clearTimeout = (id) => {
      activeTimers.delete(id);
    };

    let portClosed = false;
    const mockPort = {
      onmessage: null,
      onmessageerror: null,
      close: () => { portClosed = true; },
      postMessage: () => {}
    };

    try {
      listeners['message']({
        data: {
          type: 'INIT_PORT',
          url,
          filename: 'aborted.bin',
          size: 4096,
          mime: 'application/octet-stream'
        },
        ports: [mockPort]
      });

      let responseResult = null;
      listeners['fetch']({
        request: { url: `http://localhost${url}` },
        respondWith: (resp) => { responseResult = resp; }
      });

      const reader = responseResult.body.getReader();
      mockPort.onmessage({ data: new Uint8Array([9, 8, 7]) });
      const chunk = await reader.read();
      assert.deepEqual(Array.from(chunk.value), [9, 8, 7]);
      assert.equal(activeTimers.size, 1);

      mockPort.onmessage({ data: { type: 'ABORT', reason: 'Upstream connection dropped' } });

      assert.equal(activeTimers.size, 0, 'ABORT must clear rolling inactivity timer');
      assert.equal(portClosed, true);
      await assert.rejects(
        async () => await reader.read(),
        /Upstream connection dropped/
      );
    } finally {
      global.setTimeout = originalSetTimeout;
      global.clearTimeout = originalClearTimeout;
    }
  });

  test('EOF after fetch closes Response stream cleanly and clears rolling timer', async () => {
    require('./sw.js');
    const url = '/sw-download-pipe/test-eof-after-fetch';

    const originalSetTimeout = global.setTimeout;
    const originalClearTimeout = global.clearTimeout;
    let nextTimerId = 200;
    const activeTimers = new Map();

    global.setTimeout = (cb, delay) => {
      const id = nextTimerId++;
      activeTimers.set(id, { cb, delay });
      return id;
    };
    global.clearTimeout = (id) => {
      activeTimers.delete(id);
    };

    const mockPort = {
      onmessage: null,
      onmessageerror: null,
      close: () => {},
      postMessage: () => {}
    };

    try {
      listeners['message']({
        data: {
          type: 'INIT_PORT',
          url,
          filename: 'complete.bin',
          size: 2,
          mime: 'application/octet-stream'
        },
        ports: [mockPort]
      });

      let responseResult = null;
      listeners['fetch']({
        request: { url: `http://localhost${url}` },
        respondWith: (resp) => { responseResult = resp; }
      });

      const reader = responseResult.body.getReader();
      mockPort.onmessage({ data: new Uint8Array([42, 43]) });
      mockPort.onmessage({ data: 'EOF' });

      assert.equal(activeTimers.size, 0, 'EOF must clear rolling timer');
      const first = await reader.read();
      assert.deepEqual(Array.from(first.value), [42, 43]);
      const end = await reader.read();
      assert.equal(end.done, true);
    } finally {
      global.setTimeout = originalSetTimeout;
      global.clearTimeout = originalClearTimeout;
    }
  });
});
