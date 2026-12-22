// Stream-Saver Service Worker Pipe
const streamMap = new Map();
const STREAM_TTL_MS = 300 * 1000; // 5 minutes TTL

function formatContentDisposition(filename) {
  const safeFilename = filename || 'download';
  // Fallback: ASCII characters only, strip/replace non-ASCII and sanitize quotes/backslashes
  const fallback = safeFilename
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^\x20-\x7E]/g, '_')
    .replace(/["\\]/g, '\\$&');
  
  // Extended parameter: RFC 5987 / RFC 8187 UTF-8 percent-encoded
  const encoded = encodeURIComponent(safeFilename)
    .replace(/['()*]/g, c => '%' + c.charCodeAt(0).toString(16).toUpperCase());
    
  return `attachment; filename="${fallback}"; filename*=UTF-8''${encoded}`;
}

self.addEventListener('install', (event) => {
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(self.clients.claim());
});

self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'CLAIM_CLIENTS') {
    if (event.waitUntil) {
      event.waitUntil(self.clients.claim());
    } else {
      self.clients.claim();
    }
    return;
  }

  if (event.data && event.data.type === 'INIT_PORT') {
    const { url, filename, size, mime } = event.data;
    const baseOrigin = (typeof self !== 'undefined' && self.location && self.location.origin) ? self.location.origin : 'https://beamshare.app';
    const cleanUrl = new URL(url, baseOrigin).pathname;
    const port = event.ports && event.ports[0];
    if (!port) return;

    let streamController = null;
    let isCleanedUp = false;
    let ttlTimer = null;

    const entry = {
      stream: null,
      filename,
      size,
      mime,
      cleanup: null,
      ttlTimer: null,
      refreshTTL: null,
      port
    };

    const cleanup = () => {
      if (isCleanedUp) return;
      isCleanedUp = true;

      if (ttlTimer) {
        clearTimeout(ttlTimer);
        ttlTimer = null;
      }
      entry.ttlTimer = null;

      if (streamMap.has(cleanUrl)) {
        streamMap.delete(cleanUrl);
      }

      try {
        port.close();
      } catch (_) {}
    };

    const onInactivityTimeout = () => {
      if (streamController) {
        try {
          streamController.error(new Error('Stream TTL expired'));
        } catch (_) {}
      }
      cleanup();
    };

    const refreshTTL = () => {
      if (isCleanedUp) return;
      if (ttlTimer) {
        clearTimeout(ttlTimer);
        ttlTimer = null;
      }
      ttlTimer = setTimeout(onInactivityTimeout, STREAM_TTL_MS);
      if (ttlTimer && typeof ttlTimer.unref === 'function') {
        ttlTimer.unref();
      }
      entry.ttlTimer = ttlTimer;
    };

    entry.cleanup = cleanup;
    entry.refreshTTL = refreshTTL;
    refreshTTL();

    const stream = new ReadableStream({
      start(controller) {
        streamController = controller;
      },
      cancel(reason) {
        try {
          port.postMessage({ type: 'CANCEL' });
        } catch (_) {}
        cleanup();
      }
    });
    entry.stream = stream;

    port.onmessage = (e) => {
      if (!e || !e.data) return;
      if (e.data === 'EOF' || (typeof e.data === 'object' && e.data.type === 'EOF')) {
        if (streamController) {
          try { streamController.close(); } catch (_) {}
        }
        cleanup();
      } else if (typeof e.data === 'object' && e.data.type === 'ABORT') {
        if (streamController) {
          const reason = e.data.reason instanceof Error
            ? e.data.reason
            : new Error(String(e.data.reason || 'Stream aborted'));
          try { streamController.error(reason); } catch (_) {}
        }
        cleanup();
      } else {
        refreshTTL();
        if (streamController) {
          try {
            streamController.enqueue(e.data); // data is Uint8Array
          } catch (err) {
            cleanup();
          }
        }
      }
    };

    port.onmessageerror = () => {
      if (streamController) {
        try { streamController.error(new Error('Port message error')); } catch (_) {}
      }
      cleanup();
    };

    streamMap.set(cleanUrl, entry);
    try {
      port.postMessage({ type: 'PORT_READY' });
    } catch (_) {}
  }
});

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  
  if (url.pathname === '/sw-ping') {
    event.respondWith(new Response('pong'));
    return;
  }

  // Intercept synthetic download URLs used by the service worker pipe
  if (url.pathname.startsWith('/sw-download-pipe/')) {
    let entry = streamMap.get(url.pathname);
    if (entry) {
      const { stream, filename, size, mime, refreshTTL } = entry;
      
      streamMap.delete(url.pathname); // Only download once per URL
      if (typeof refreshTTL === 'function') {
        refreshTTL();
      }
      
      const headers = new Headers({
        'Content-Type': mime || 'application/octet-stream',
        'Content-Disposition': formatContentDisposition(filename)
      });
      
      if (size && size > 0) {
        headers.set('Content-Length', size);
      }

      event.respondWith(new Response(stream, { headers }));
    } else {
      event.respondWith((async () => {
        let e;
        for (let i = 0; i < 20; i++) {
          await new Promise(r => setTimeout(r, 100));
          e = streamMap.get(url.pathname);
          if (e) break;
        }

        if (e) {
          const { stream, filename, size, mime, refreshTTL } = e;
          
          streamMap.delete(url.pathname); // Only download once per URL
          if (typeof refreshTTL === 'function') {
            refreshTTL();
          }
          
          const headers = new Headers({
            'Content-Type': mime || 'application/octet-stream',
            'Content-Disposition': formatContentDisposition(filename)
          });
          
          if (size && size > 0) {
            headers.set('Content-Length', size);
          }

          return new Response(stream, { headers });
        } else {
          return new Response('Stream not found or already downloaded.', { status: 404 });
        }
      })());
    }
  }
});

if (typeof module !== 'undefined' && module.exports) {
  module.exports = { streamMap, formatContentDisposition, STREAM_TTL_MS };
}

