function renderQRCode(arg1, arg2) {
  let text = null;
  let targetElement = null;
  if (arguments.length === 1 && typeof arg1 === 'string') {
    return generateClientQRCodeDataURL(arg1);
  }

  if (arg1 && typeof arg1 === 'object') {
    targetElement = arg1;
    text = arg2;
  } else if (arg2 && typeof arg2 === 'object') {
    targetElement = arg2;
    text = arg1;
  } else if (typeof arg1 === 'string' && typeof arg2 === 'string') {
    const el1 = document.getElementById(arg1);
    if (el1) {
      targetElement = el1;
      text = arg2;
    } else {
      const el2 = document.getElementById(arg2);
      if (el2) {
        targetElement = el2;
        text = arg1;
      } else {
        text = arg1;
      }
    }
  } else if (typeof arg1 === 'string') {
    targetElement = document.getElementById(arg1);
    text = arg2;
  }

  if (!text || !targetElement) return false;

  const tag = targetElement.tagName ? targetElement.tagName.toLowerCase() : '';

  try {
    let rawSvg = generateQRCodeSVG(text);
    if (typeof rawSvg === 'string' && rawSvg.startsWith('data:image/svg+xml')) {
      const commaIdx = rawSvg.indexOf(',');
      if (commaIdx !== -1) {
        rawSvg = decodeURIComponent(rawSvg.slice(commaIdx + 1));
      }
    }
    const svgStr = rawSvg.replace('<path fill="#000000" d=', '<path d=');

    if (tag === 'img') {
      targetElement.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svgStr);
      return true;
    } else if (tag === 'svg') {
    const vbMatch = svgStr.match(/viewBox="([^"]+)"/);
    if (vbMatch) {
      targetElement.setAttribute('viewBox', vbMatch[1]);
    }
    const innerMatch = svgStr.match(/<svg[^>]*>([\s\S]*)<\/svg>/);
    if (innerMatch) {
      targetElement.innerHTML = innerMatch[1];
    }
      return true;
  } else if (tag === 'canvas') {
    const qrc = (typeof window !== 'undefined' && window.qrcodegen) ? window.qrcodegen : (typeof globalThis !== 'undefined' && globalThis.qrcodegen ? globalThis.qrcodegen : (typeof qrcodegen !== 'undefined' ? qrcodegen : null));
    if (qrc && qrc.QrCode) {
      try {
        const qr = qrc.QrCode.encodeText(text, qrc.QrCode.Ecc.MEDIUM);
        // Size the bitmap to a whole number of pixels per module so the code
        // fills the canvas. A fixed 180px bitmap left large QR versions at
        // 2px per module in one corner, too small to scan.
        const border = 4;
        const modules = qr.size + border * 2;
        const displayPx = Math.max(targetElement.clientWidth || 0, 280);
        const dpr = (typeof window !== 'undefined' && window.devicePixelRatio) || 1;
        const cell = Math.max(2, Math.ceil((displayPx * dpr) / modules));
        targetElement.width = modules * cell;
        targetElement.height = modules * cell;
        renderQRToCanvas(qr, targetElement, border);
        return true;
      } catch (e) {
        console.warn('Canvas QR rendering failed; using image fallback.', e);
      }
    }
  } else {
    targetElement.innerHTML = svgStr;
    return true;
  }
  } catch (error) {
    console.error('QR rendering failed:', error);
  }
  return false;
}
function renderQRElements(url, canvasId, imgId) {
  const canvasEl = document.getElementById(canvasId);
  const imgEl = document.getElementById(imgId);
  let canvasRendered = false;
  if (canvasEl) {
    canvasRendered = renderQRCode(url, canvasEl);
  }
  const imageRendered = imgEl ? renderQRCode(url, imgEl) : false;

  if (canvasEl) {
    canvasEl.classList.toggle('hidden', !canvasRendered);
    canvasEl.style.display = canvasRendered ? 'block' : 'none';
  }
  if (imgEl) {
    const useImageFallback = !canvasRendered && imageRendered;
    imgEl.classList.toggle('hidden', !useImageFallback);
    imgEl.style.display = useImageFallback ? 'block' : 'none';
  }

  return canvasRendered || imageRendered;
}

function cleanTokenParam(tok) {
  if (!tok) return '';
  if (tok.includes('/')) {
    tok = tok.split('/')[0];
  }
  if (tok.includes('?')) {
    tok = tok.split('?')[0];
  }
  if (tok.includes('&')) {
    tok = tok.split('&')[0];
  }
  return tok;
}

function getAuthHeaders(headers = {}, customBackend) {
  const token = getSessionToken(customBackend);
  if (token) {
    return Object.assign({}, headers, {
      'Authorization': 'Bearer ' + token,
      'X-Beam-Token': token,
    });
  }
  return headers;
}
function getBackendURL() {
  const params = new URLSearchParams((typeof window !== 'undefined' && window.location && window.location.search) || '');
  let backend = (typeof window !== 'undefined' && window.GAZE_BACKEND_URL) || params.get('backend') || params.get('b') || (typeof window !== 'undefined' && window.BACKEND_URL) || '';
  if ((!backend || backend === 'null') && typeof window !== 'undefined' && window.location) {
    backend = (window.location.origin && window.location.origin !== 'null') ? window.location.origin : 'http://localhost';
    if (backend.includes('vercel.app') || backend.startsWith('file://')) {
      backend = 'https://beamshare.onrender.com';
    }
  }
  if (backend) {
    const hIdx = backend.indexOf('#');
    if (hIdx !== -1) backend = backend.substring(0, hIdx);
    const qIdx = backend.indexOf('?');
    if (qIdx !== -1) backend = backend.substring(0, qIdx);
    if (backend.endsWith('/')) {
      backend = backend.slice(0, -1);
    }
  }
  if (backend.includes('?')) {
    backend = backend.split('?')[0];
  }
  return backend;
}

function getSessionToken(customBackend) {
  if (typeof window === 'undefined') return '';
  const params = new URLSearchParams((window.location && window.location.search) || '');
  const sources = [
    customBackend,
    window.GAZE_BACKEND_URL,
    window.BACKEND_URL,
    params.get('backend'),
    params.get('b')
  ];
  for (const src of sources) {
    if (src && src.includes('?')) {
      let raw = src;
      const hIdx = raw.indexOf('#');
      if (hIdx !== -1) raw = raw.substring(0, hIdx);
      try {
        const bParams = new URLSearchParams(raw.split('?')[1]);
        const bTok = cleanTokenParam(bParams.get('token') || bParams.get('t') || bParams.get('s'));
        if (bTok) {
          if (!window.__BEAM_TEST_ENV__ && src !== customBackend && window.sessionStorage) {
            try { window.sessionStorage.setItem('beam_token', bTok); } catch (e) {}
          }
          return bTok;
        }
      } catch (e) {}
    }
  }
  let token = params.get('token') || params.get('t') || params.get('s') || window.GAZE_TOKEN || window.GAZE_SESSION_TOKEN || window.SESSION_TOKEN || '';
  if (!token) {
    const rawLocal = params.get('local') || '';
    if (rawLocal && rawLocal.includes('?')) {
      let raw = rawLocal;
      const hIdx = raw.indexOf('#');
      if (hIdx !== -1) raw = raw.substring(0, hIdx);
      try {
        const localParams = new URLSearchParams(raw.split('?')[1]);
        token = localParams.get('token') || localParams.get('t') || localParams.get('s') || '';
      } catch (e) {}
    }
  }
  if (!token && typeof document !== 'undefined' && typeof document.querySelector === 'function') {
    const meta = document.querySelector('meta[name="beam-token"]');
    if (meta && typeof meta.getAttribute === 'function') {
      token = meta.getAttribute('content') || '';
    }
  }
  token = cleanTokenParam(token);
  if (token) {
    if (!window.__BEAM_TEST_ENV__ && window.sessionStorage) {
      try { window.sessionStorage.setItem('beam_token', token); } catch (e) {}
    }
    return token;
  }
  if (!window.__BEAM_TEST_ENV__ && window.sessionStorage) {
    try {
      return cleanTokenParam(window.sessionStorage.getItem('beam_token') || '');
    } catch (e) {}
  }
  return '';
}

function getToken() {
  const params = new URLSearchParams(window.location.search);
  let token = params.get('token') || params.get('t') || window.GAZE_TOKEN || window.GAZE_SESSION_TOKEN || window.SESSION_TOKEN || null;
  if (!token) {
    const local = window.GAZE_BACKEND_URL || window.BACKEND_URL || params.get('backend') || params.get('b') || params.get('local');
    if (local) {
      try {
        const u = new URL(local, window.location.origin);
        token = u.searchParams.get('token') || u.searchParams.get('t') || u.searchParams.get('s');
      } catch (e) {}
    }
  }
  if (!token && typeof document !== 'undefined' && typeof document.querySelector === 'function') {
    const meta = document.querySelector('meta[name="beam-token"]');
    if (meta && typeof meta.getAttribute === 'function') {
      token = meta.getAttribute('content') || null;
    }
  }
  if (!token) {
    token = params.get('s') || null;
  }
  return token ? cleanTokenParam(token) : null;
}

function apiPath(path, customBackend) {
  const params = new URLSearchParams((typeof window !== 'undefined' && window.location && window.location.search) || '');
  let rawBackend = customBackend !== undefined ? customBackend : ((typeof window !== 'undefined' && window.GAZE_BACKEND_URL) || params.get('backend') || params.get('b') || (typeof window !== 'undefined' && window.BACKEND_URL) || '');
  let backend = customBackend !== undefined ? customBackend : getBackendURL();
  let sParam = null;
  let tokenParam = null;
  let hasBackendQueryAuth = false;

  if (rawBackend) {
    const hIdx = rawBackend.indexOf('#');
    if (hIdx !== -1) rawBackend = rawBackend.substring(0, hIdx);
    if (rawBackend.includes('?')) {
      const bQuery = rawBackend.split('?')[1];
      const bParams = new URLSearchParams(bQuery);
      if (bParams.get('s')) {
        sParam = cleanTokenParam(bParams.get('s'));
        hasBackendQueryAuth = true;
      }
      if (bParams.get('token') || bParams.get('t')) {
        tokenParam = cleanTokenParam(bParams.get('token') || bParams.get('t'));
        hasBackendQueryAuth = true;
      }
    }
  }

  if (!hasBackendQueryAuth) {
    if (!customBackend) {
      sParam = cleanTokenParam(params.get('s') || '');
      tokenParam = getToken() || getSessionToken() || '';
    } else {
      tokenParam = getSessionToken(customBackend) || '';
    }
  } else if (!customBackend) {
    if (!sParam) {
      const extraS = cleanTokenParam(params.get('s') || '');
      if (extraS && extraS !== tokenParam) {
        sParam = extraS;
      }
    }
    if (!tokenParam) {
      const extraToken = cleanTokenParam(
        params.get('token') ||
        params.get('t') ||
        (typeof window !== 'undefined' && (window.GAZE_TOKEN || window.GAZE_SESSION_TOKEN || window.SESSION_TOKEN)) ||
        ''
      );
      if (extraToken && extraToken !== sParam) {
        tokenParam = extraToken;
      }
    }
  }

  let cleanBackend = backend;
  if (cleanBackend) {
    const hIdx = cleanBackend.indexOf('#');
    if (hIdx !== -1) cleanBackend = cleanBackend.substring(0, hIdx);
    if (cleanBackend.includes('?')) {
      cleanBackend = cleanBackend.split('?')[0];
    }
    if (cleanBackend.endsWith('/')) {
      cleanBackend = cleanBackend.slice(0, -1);
    }
  }

  let fullPath = path;
  const queryParts = [];
  if (sParam && !fullPath.includes('s=')) {
    queryParts.push('s=' + encodeURIComponent(sParam));
  }
  if (tokenParam && tokenParam !== sParam && !fullPath.includes('token=')) {
    queryParts.push('token=' + encodeURIComponent(tokenParam));
  }
  if (queryParts.length > 0) {
    fullPath = fullPath.includes('?') ? fullPath + '&' + queryParts.join('&') : fullPath + '?' + queryParts.join('&');
  }

  if (cleanBackend) {
    return cleanBackend + fullPath;
  }
  return fullPath;
}

async function authFetch(url, options = {}, customBackend) {
  const token = getSessionToken(customBackend);
  const headers = new Headers(options.headers || {});
  if (token) {
    if (!headers.has('X-Beam-Token')) {
      headers.set('X-Beam-Token', token);
    }
    if (!headers.has('Authorization')) {
      headers.set('Authorization', 'Bearer ' + token);
    }
  }
  return fetch(url, { ...options, headers });
}
/**
 * app.js — Gaze Receiver (Phase 4 & 5: Direct-to-Disk + Live Pipe)
 *
 * Connection strategy (tries in order):
 *   1. WebRTC P2P via RTCDataChannel (works through client-isolated Wi-Fi)
 *   2. Direct HTTP fallback (same LAN, no firewall issues)
 *
 * Direct-to-Disk:
 *   - Uses the FileSystem Writable Stream API if available.
 *   - Saves chunks directly to disk without bloating RAM.
 *   - Falls back to Blob memory buffers if picker is denied or unsupported.
 *
 * Live Pipe:
 *   - Renders a terminal simulator scrolling live output from standard input.
 *   - Implements both WebRTC text data pipe and SSE (Server-Sent Events) live log bridge.
 */

'use strict';


// ── Local QR Code Generator & Renderer ─────────────────────────────────────
var qrcodegen = {};
"use strict";
(function (qrcodegen) {
 class QrCode {
 constructor(
 version, 
 errorCorrectionLevel, dataCodewords, msk) {
 this.version = version;
 this.errorCorrectionLevel = errorCorrectionLevel;
 this.modules = [];
 this.isFunction = [];
 if (version < QrCode.MIN_VERSION || version > QrCode.MAX_VERSION)
 throw new RangeError("Version value out of range");
 if (msk < -1 || msk > 7)
 throw new RangeError("Mask value out of range");
 this.size = version * 4 + 17;
 let row = [];
 for (let i = 0; i < this.size; i++)
 row.push(false);
 for (let i = 0; i < this.size; i++) {
 this.modules.push(row.slice()); 
 this.isFunction.push(row.slice());
 }
 this.drawFunctionPatterns();
 const allCodewords = this.addEccAndInterleave(dataCodewords);
 this.drawCodewords(allCodewords);
 if (msk == -1) { 
 let minPenalty = 1000000000;
 for (let i = 0; i < 8; i++) {
 this.applyMask(i);
 this.drawFormatBits(i);
 const penalty = this.getPenaltyScore();
 if (penalty < minPenalty) {
 msk = i;
 minPenalty = penalty;
 }
 this.applyMask(i); 
 }
 }
 assert(0 <= msk && msk <= 7);
 this.mask = msk;
 this.applyMask(msk); 
 this.drawFormatBits(msk); 
 this.isFunction = [];
 }
 static encodeText(text, ecl) {
 const segs = qrcodegen.QrSegment.makeSegments(text);
 return QrCode.encodeSegments(segs, ecl);
 }
 static encodeBinary(data, ecl) {
 const seg = qrcodegen.QrSegment.makeBytes(data);
 return QrCode.encodeSegments([seg], ecl);
 }
 static encodeSegments(segs, ecl, minVersion = 1, maxVersion = 40, mask = -1, boostEcl = true) {
 if (!(QrCode.MIN_VERSION <= minVersion && minVersion <= maxVersion && maxVersion <= QrCode.MAX_VERSION)
 || mask < -1 || mask > 7)
 throw new RangeError("Invalid value");
 let version;
 let dataUsedBits;
 for (version = minVersion;; version++) {
 const dataCapacityBits = QrCode.getNumDataCodewords(version, ecl) * 8; 
 const usedBits = QrSegment.getTotalBits(segs, version);
 if (usedBits <= dataCapacityBits) {
 dataUsedBits = usedBits;
 break; 
 }
 if (version >= maxVersion) 
 throw new RangeError("Data too long");
 }
 for (const newEcl of [QrCode.Ecc.MEDIUM, QrCode.Ecc.QUARTILE, QrCode.Ecc.HIGH]) { 
 if (boostEcl && dataUsedBits <= QrCode.getNumDataCodewords(version, newEcl) * 8)
 ecl = newEcl;
 }
 let bb = [];
 for (const seg of segs) {
 appendBits(seg.mode.modeBits, 4, bb);
 appendBits(seg.numChars, seg.mode.numCharCountBits(version), bb);
 for (const b of seg.getData())
 bb.push(b);
 }
 assert(bb.length == dataUsedBits);
 const dataCapacityBits = QrCode.getNumDataCodewords(version, ecl) * 8;
 assert(bb.length <= dataCapacityBits);
 appendBits(0, Math.min(4, dataCapacityBits - bb.length), bb);
 appendBits(0, (8 - bb.length % 8) % 8, bb);
 assert(bb.length % 8 == 0);
 for (let padByte = 0xEC; bb.length < dataCapacityBits; padByte ^= 0xEC ^ 0x11)
 appendBits(padByte, 8, bb);
 let dataCodewords = [];
 while (dataCodewords.length * 8 < bb.length)
 dataCodewords.push(0);
 bb.forEach((b, i) => dataCodewords[i >>> 3] |= b << (7 - (i & 7)));
 return new QrCode(version, ecl, dataCodewords, mask);
 }
 getModule(x, y) {
 return 0 <= x && x < this.size && 0 <= y && y < this.size && this.modules[y][x];
 }
 drawFunctionPatterns() {
 for (let i = 0; i < this.size; i++) {
 this.setFunctionModule(6, i, i % 2 == 0);
 this.setFunctionModule(i, 6, i % 2 == 0);
 }
 this.drawFinderPattern(3, 3);
 this.drawFinderPattern(this.size - 4, 3);
 this.drawFinderPattern(3, this.size - 4);
 const alignPatPos = this.getAlignmentPatternPositions();
 const numAlign = alignPatPos.length;
 for (let i = 0; i < numAlign; i++) {
 for (let j = 0; j < numAlign; j++) {
 if (!(i == 0 && j == 0 || i == 0 && j == numAlign - 1 || i == numAlign - 1 && j == 0))
 this.drawAlignmentPattern(alignPatPos[i], alignPatPos[j]);
 }
 }
 this.drawFormatBits(0); 
 this.drawVersion();
 }
 drawFormatBits(mask) {
 const data = this.errorCorrectionLevel.formatBits << 3 | mask; 
 let rem = data;
 for (let i = 0; i < 10; i++)
 rem = (rem << 1) ^ ((rem >>> 9) * 0x537);
 const bits = (data << 10 | rem) ^ 0x5412; 
 assert(bits >>> 15 == 0);
 for (let i = 0; i <= 5; i++)
 this.setFunctionModule(8, i, getBit(bits, i));
 this.setFunctionModule(8, 7, getBit(bits, 6));
 this.setFunctionModule(8, 8, getBit(bits, 7));
 this.setFunctionModule(7, 8, getBit(bits, 8));
 for (let i = 9; i < 15; i++)
 this.setFunctionModule(14 - i, 8, getBit(bits, i));
 for (let i = 0; i < 8; i++)
 this.setFunctionModule(this.size - 1 - i, 8, getBit(bits, i));
 for (let i = 8; i < 15; i++)
 this.setFunctionModule(8, this.size - 15 + i, getBit(bits, i));
 this.setFunctionModule(8, this.size - 8, true); 
 }
 drawVersion() {
 if (this.version < 7)
 return;
 let rem = this.version; 
 for (let i = 0; i < 12; i++)
 rem = (rem << 1) ^ ((rem >>> 11) * 0x1F25);
 const bits = this.version << 12 | rem; 
 assert(bits >>> 18 == 0);
 for (let i = 0; i < 18; i++) {
 const color = getBit(bits, i);
 const a = this.size - 11 + i % 3;
 const b = Math.floor(i / 3);
 this.setFunctionModule(a, b, color);
 this.setFunctionModule(b, a, color);
 }
 }
 drawFinderPattern(x, y) {
 for (let dy = -4; dy <= 4; dy++) {
 for (let dx = -4; dx <= 4; dx++) {
 const dist = Math.max(Math.abs(dx), Math.abs(dy)); 
 const xx = x + dx;
 const yy = y + dy;
 if (0 <= xx && xx < this.size && 0 <= yy && yy < this.size)
 this.setFunctionModule(xx, yy, dist != 2 && dist != 4);
 }
 }
 }
 drawAlignmentPattern(x, y) {
 for (let dy = -2; dy <= 2; dy++) {
 for (let dx = -2; dx <= 2; dx++)
 this.setFunctionModule(x + dx, y + dy, Math.max(Math.abs(dx), Math.abs(dy)) != 1);
 }
 }
 setFunctionModule(x, y, isDark) {
 this.modules[y][x] = isDark;
 this.isFunction[y][x] = true;
 }
 addEccAndInterleave(data) {
 const ver = this.version;
 const ecl = this.errorCorrectionLevel;
 if (data.length != QrCode.getNumDataCodewords(ver, ecl))
 throw new RangeError("Invalid argument");
 const numBlocks = QrCode.NUM_ERROR_CORRECTION_BLOCKS[ecl.ordinal][ver];
 const blockEccLen = QrCode.ECC_CODEWORDS_PER_BLOCK[ecl.ordinal][ver];
 const rawCodewords = Math.floor(QrCode.getNumRawDataModules(ver) / 8);
 const numShortBlocks = numBlocks - rawCodewords % numBlocks;
 const shortBlockLen = Math.floor(rawCodewords / numBlocks);
 let blocks = [];
 const rsDiv = QrCode.reedSolomonComputeDivisor(blockEccLen);
 for (let i = 0, k = 0; i < numBlocks; i++) {
 let dat = data.slice(k, k + shortBlockLen - blockEccLen + (i < numShortBlocks ? 0 : 1));
 k += dat.length;
 const ecc = QrCode.reedSolomonComputeRemainder(dat, rsDiv);
 if (i < numShortBlocks)
 dat.push(0);
 blocks.push(dat.concat(ecc));
 }
 let result = [];
 for (let i = 0; i < blocks[0].length; i++) {
 blocks.forEach((block, j) => {
 if (i != shortBlockLen - blockEccLen || j >= numShortBlocks)
 result.push(block[i]);
 });
 }
 assert(result.length == rawCodewords);
 return result;
 }
 drawCodewords(data) {
 if (data.length != Math.floor(QrCode.getNumRawDataModules(this.version) / 8))
 throw new RangeError("Invalid argument");
 let i = 0; 
 for (let right = this.size - 1; right >= 1; right -= 2) { 
 if (right == 6)
 right = 5;
 for (let vert = 0; vert < this.size; vert++) { 
 for (let j = 0; j < 2; j++) {
 const x = right - j; 
 const upward = ((right + 1) & 2) == 0;
 const y = upward ? this.size - 1 - vert : vert; 
 if (!this.isFunction[y][x] && i < data.length * 8) {
 this.modules[y][x] = getBit(data[i >>> 3], 7 - (i & 7));
 i++;
 }
 }
 }
 }
 assert(i == data.length * 8);
 }
 applyMask(mask) {
 if (mask < 0 || mask > 7)
 throw new RangeError("Mask value out of range");
 for (let y = 0; y < this.size; y++) {
 for (let x = 0; x < this.size; x++) {
 let invert;
 switch (mask) {
 case 0:
 invert = (x + y) % 2 == 0;
 break;
 case 1:
 invert = y % 2 == 0;
 break;
 case 2:
 invert = x % 3 == 0;
 break;
 case 3:
 invert = (x + y) % 3 == 0;
 break;
 case 4:
 invert = (Math.floor(x / 3) + Math.floor(y / 2)) % 2 == 0;
 break;
 case 5:
 invert = x * y % 2 + x * y % 3 == 0;
 break;
 case 6:
 invert = (x * y % 2 + x * y % 3) % 2 == 0;
 break;
 case 7:
 invert = ((x + y) % 2 + x * y % 3) % 2 == 0;
 break;
 default: throw new Error("Unreachable");
 }
 if (!this.isFunction[y][x] && invert)
 this.modules[y][x] = !this.modules[y][x];
 }
 }
 }
 getPenaltyScore() {
 let result = 0;
 for (let y = 0; y < this.size; y++) {
 let runColor = false;
 let runX = 0;
 let runHistory = [0, 0, 0, 0, 0, 0, 0];
 for (let x = 0; x < this.size; x++) {
 if (this.modules[y][x] == runColor) {
 runX++;
 if (runX == 5)
 result += QrCode.PENALTY_N1;
 else if (runX > 5)
 result++;
 }
 else {
 this.finderPenaltyAddHistory(runX, runHistory);
 if (!runColor)
 result += this.finderPenaltyCountPatterns(runHistory) * QrCode.PENALTY_N3;
 runColor = this.modules[y][x];
 runX = 1;
 }
 }
 result += this.finderPenaltyTerminateAndCount(runColor, runX, runHistory) * QrCode.PENALTY_N3;
 }
 for (let x = 0; x < this.size; x++) {
 let runColor = false;
 let runY = 0;
 let runHistory = [0, 0, 0, 0, 0, 0, 0];
 for (let y = 0; y < this.size; y++) {
 if (this.modules[y][x] == runColor) {
 runY++;
 if (runY == 5)
 result += QrCode.PENALTY_N1;
 else if (runY > 5)
 result++;
 }
 else {
 this.finderPenaltyAddHistory(runY, runHistory);
 if (!runColor)
 result += this.finderPenaltyCountPatterns(runHistory) * QrCode.PENALTY_N3;
 runColor = this.modules[y][x];
 runY = 1;
 }
 }
 result += this.finderPenaltyTerminateAndCount(runColor, runY, runHistory) * QrCode.PENALTY_N3;
 }
 for (let y = 0; y < this.size - 1; y++) {
 for (let x = 0; x < this.size - 1; x++) {
 const color = this.modules[y][x];
 if (color == this.modules[y][x + 1] &&
 color == this.modules[y + 1][x] &&
 color == this.modules[y + 1][x + 1])
 result += QrCode.PENALTY_N2;
 }
 }
 let dark = 0;
 for (const row of this.modules)
 dark = row.reduce((sum, color) => sum + (color ? 1 : 0), dark);
 const total = this.size * this.size; 
 const k = Math.ceil(Math.abs(dark * 20 - total * 10) / total) - 1;
 assert(0 <= k && k <= 9);
 result += k * QrCode.PENALTY_N4;
 assert(0 <= result && result <= 2568888); 
 return result;
 }
 getAlignmentPatternPositions() {
 if (this.version == 1)
 return [];
 else {
 const numAlign = Math.floor(this.version / 7) + 2;
 const step = (this.version == 32) ? 26 :
 Math.ceil((this.version * 4 + 4) / (numAlign * 2 - 2)) * 2;
 let result = [6];
 for (let pos = this.size - 7; result.length < numAlign; pos -= step)
 result.splice(1, 0, pos);
 return result;
 }
 }
 static getNumRawDataModules(ver) {
 if (ver < QrCode.MIN_VERSION || ver > QrCode.MAX_VERSION)
 throw new RangeError("Version number out of range");
 let result = (16 * ver + 128) * ver + 64;
 if (ver >= 2) {
 const numAlign = Math.floor(ver / 7) + 2;
 result -= (25 * numAlign - 10) * numAlign - 55;
 if (ver >= 7)
 result -= 36;
 }
 assert(208 <= result && result <= 29648);
 return result;
 }
 static getNumDataCodewords(ver, ecl) {
 return Math.floor(QrCode.getNumRawDataModules(ver) / 8) -
 QrCode.ECC_CODEWORDS_PER_BLOCK[ecl.ordinal][ver] *
 QrCode.NUM_ERROR_CORRECTION_BLOCKS[ecl.ordinal][ver];
 }
 static reedSolomonComputeDivisor(degree) {
 if (degree < 1 || degree > 255)
 throw new RangeError("Degree out of range");
 let result = [];
 for (let i = 0; i < degree - 1; i++)
 result.push(0);
 result.push(1); 
 let root = 1;
 for (let i = 0; i < degree; i++) {
 for (let j = 0; j < result.length; j++) {
 result[j] = QrCode.reedSolomonMultiply(result[j], root);
 if (j + 1 < result.length)
 result[j] ^= result[j + 1];
 }
 root = QrCode.reedSolomonMultiply(root, 0x02);
 }
 return result;
 }
 static reedSolomonComputeRemainder(data, divisor) {
 let result = divisor.map(_ => 0);
 for (const b of data) { 
 const factor = b ^ result.shift();
 result.push(0);
 divisor.forEach((coef, i) => result[i] ^= QrCode.reedSolomonMultiply(coef, factor));
 }
 return result;
 }
 static reedSolomonMultiply(x, y) {
 if (x >>> 8 != 0 || y >>> 8 != 0)
 throw new RangeError("Byte out of range");
 let z = 0;
 for (let i = 7; i >= 0; i--) {
 z = (z << 1) ^ ((z >>> 7) * 0x11D);
 z ^= ((y >>> i) & 1) * x;
 }
 assert(z >>> 8 == 0);
 return z;
 }
 finderPenaltyCountPatterns(runHistory) {
 const n = runHistory[1];
 assert(n <= this.size * 3);
 const core = n > 0 && runHistory[2] == n && runHistory[3] == n * 3 && runHistory[4] == n && runHistory[5] == n;
 return (core && runHistory[0] >= n * 4 && runHistory[6] >= n ? 1 : 0)
 + (core && runHistory[6] >= n * 4 && runHistory[0] >= n ? 1 : 0);
 }
 finderPenaltyTerminateAndCount(currentRunColor, currentRunLength, runHistory) {
 if (currentRunColor) { 
 this.finderPenaltyAddHistory(currentRunLength, runHistory);
 currentRunLength = 0;
 }
 currentRunLength += this.size; 
 this.finderPenaltyAddHistory(currentRunLength, runHistory);
 return this.finderPenaltyCountPatterns(runHistory);
 }
 finderPenaltyAddHistory(currentRunLength, runHistory) {
 if (runHistory[0] == 0)
 currentRunLength += this.size; 
 runHistory.pop();
 runHistory.unshift(currentRunLength);
 }
 }
 QrCode.MIN_VERSION = 1;
 QrCode.MAX_VERSION = 40;
 QrCode.PENALTY_N1 = 3;
 QrCode.PENALTY_N2 = 3;
 QrCode.PENALTY_N3 = 40;
 QrCode.PENALTY_N4 = 10;
 QrCode.ECC_CODEWORDS_PER_BLOCK = [
 [-1, 7, 10, 15, 20, 26, 18, 20, 24, 30, 18, 20, 24, 26, 30, 22, 24, 28, 30, 28, 28, 28, 28, 30, 30, 26, 28, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30],
 [-1, 10, 16, 26, 18, 24, 16, 18, 22, 22, 26, 30, 22, 22, 24, 24, 28, 28, 26, 26, 26, 26, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28],
 [-1, 13, 22, 18, 26, 18, 24, 18, 22, 20, 24, 28, 26, 24, 20, 30, 24, 28, 28, 26, 30, 28, 30, 30, 30, 30, 28, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30],
 [-1, 17, 28, 22, 16, 22, 28, 26, 26, 24, 28, 24, 28, 22, 24, 24, 30, 28, 28, 26, 28, 30, 24, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30], 
 ];
 QrCode.NUM_ERROR_CORRECTION_BLOCKS = [
 [-1, 1, 1, 1, 1, 1, 2, 2, 2, 2, 4, 4, 4, 4, 4, 6, 6, 6, 6, 7, 8, 8, 9, 9, 10, 12, 12, 12, 13, 14, 15, 16, 17, 18, 19, 19, 20, 21, 22, 24, 25],
 [-1, 1, 1, 1, 2, 2, 4, 4, 4, 5, 5, 5, 8, 9, 9, 10, 10, 11, 13, 14, 16, 17, 17, 18, 20, 21, 23, 25, 26, 28, 29, 31, 33, 35, 37, 38, 40, 43, 45, 47, 49],
 [-1, 1, 1, 2, 2, 4, 4, 6, 6, 8, 8, 8, 10, 12, 16, 12, 17, 16, 18, 21, 20, 23, 23, 25, 27, 29, 34, 34, 35, 38, 40, 43, 45, 48, 51, 53, 56, 59, 62, 65, 68],
 [-1, 1, 1, 2, 4, 4, 4, 5, 6, 8, 8, 11, 11, 16, 16, 18, 16, 19, 21, 25, 25, 25, 34, 30, 32, 35, 37, 40, 42, 45, 48, 51, 54, 57, 60, 63, 66, 70, 74, 77, 81], 
 ];
 qrcodegen.QrCode = QrCode;
 function appendBits(val, len, bb) {
 if (len < 0 || len > 31 || val >>> len != 0)
 throw new RangeError("Value out of range");
 for (let i = len - 1; i >= 0; i--) 
 bb.push((val >>> i) & 1);
 }
 function getBit(x, i) {
 return ((x >>> i) & 1) != 0;
 }
 function assert(cond) {
 if (!cond)
 throw new Error("Assertion error");
 }
 class QrSegment {
 constructor(
 mode, 
 numChars, 
 bitData) {
 this.mode = mode;
 this.numChars = numChars;
 this.bitData = bitData;
 if (numChars < 0)
 throw new RangeError("Invalid argument");
 this.bitData = bitData.slice(); 
 }
 static makeBytes(data) {
 let bb = [];
 for (const b of data)
 appendBits(b, 8, bb);
 return new QrSegment(QrSegment.Mode.BYTE, data.length, bb);
 }
 static makeNumeric(digits) {
 if (!QrSegment.isNumeric(digits))
 throw new RangeError("String contains non-numeric characters");
 let bb = [];
 for (let i = 0; i < digits.length;) { 
 const n = Math.min(digits.length - i, 3);
 appendBits(parseInt(digits.substr(i, n), 10), n * 3 + 1, bb);
 i += n;
 }
 return new QrSegment(QrSegment.Mode.NUMERIC, digits.length, bb);
 }
 static makeAlphanumeric(text) {
 if (!QrSegment.isAlphanumeric(text))
 throw new RangeError("String contains unencodable characters in alphanumeric mode");
 let bb = [];
 let i;
 for (i = 0; i + 2 <= text.length; i += 2) { 
 let temp = QrSegment.ALPHANUMERIC_CHARSET.indexOf(text.charAt(i)) * 45;
 temp += QrSegment.ALPHANUMERIC_CHARSET.indexOf(text.charAt(i + 1));
 appendBits(temp, 11, bb);
 }
 if (i < text.length) 
 appendBits(QrSegment.ALPHANUMERIC_CHARSET.indexOf(text.charAt(i)), 6, bb);
 return new QrSegment(QrSegment.Mode.ALPHANUMERIC, text.length, bb);
 }
 static makeSegments(text) {
 if (text == "")
 return [];
 else if (QrSegment.isNumeric(text))
 return [QrSegment.makeNumeric(text)];
 else if (QrSegment.isAlphanumeric(text))
 return [QrSegment.makeAlphanumeric(text)];
 else
 return [QrSegment.makeBytes(QrSegment.toUtf8ByteArray(text))];
 }
 static makeEci(assignVal) {
 let bb = [];
 if (assignVal < 0)
 throw new RangeError("ECI assignment value out of range");
 else if (assignVal < (1 << 7))
 appendBits(assignVal, 8, bb);
 else if (assignVal < (1 << 14)) {
 appendBits(0b10, 2, bb);
 appendBits(assignVal, 14, bb);
 }
 else if (assignVal < 1000000) {
 appendBits(0b110, 3, bb);
 appendBits(assignVal, 21, bb);
 }
 else
 throw new RangeError("ECI assignment value out of range");
 return new QrSegment(QrSegment.Mode.ECI, 0, bb);
 }
 static isNumeric(text) {
 return QrSegment.NUMERIC_REGEX.test(text);
 }
 static isAlphanumeric(text) {
 return QrSegment.ALPHANUMERIC_REGEX.test(text);
 }
 getData() {
 return this.bitData.slice(); 
 }
 static getTotalBits(segs, version) {
 let result = 0;
 for (const seg of segs) {
 const ccbits = seg.mode.numCharCountBits(version);
 if (seg.numChars >= (1 << ccbits))
 return Infinity; 
 result += 4 + ccbits + seg.bitData.length;
 }
 return result;
 }
 static toUtf8ByteArray(str) {
 str = encodeURI(str);
 let result = [];
 for (let i = 0; i < str.length; i++) {
 if (str.charAt(i) != "%")
 result.push(str.charCodeAt(i));
 else {
 result.push(parseInt(str.substr(i + 1, 2), 16));
 i += 2;
 }
 }
 return result;
 }
 }
 QrSegment.NUMERIC_REGEX = /^[0-9]*$/;
 QrSegment.ALPHANUMERIC_REGEX = /^[A-Z0-9 $%*+.\/:-]*$/;
 QrSegment.ALPHANUMERIC_CHARSET = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ $%*+-./:";
 qrcodegen.QrSegment = QrSegment;
})(qrcodegen || (qrcodegen = {}));
(function (qrcodegen) {
 var QrCode;
 (function (QrCode) {
 class Ecc {
 constructor(
 ordinal, 
 formatBits) {
 this.ordinal = ordinal;
 this.formatBits = formatBits;
 }
 }
 Ecc.LOW = new Ecc(0, 1); 
 Ecc.MEDIUM = new Ecc(1, 0); 
 Ecc.QUARTILE = new Ecc(2, 3); 
 Ecc.HIGH = new Ecc(3, 2); 
 QrCode.Ecc = Ecc;
 })(QrCode = qrcodegen.QrCode || (qrcodegen.QrCode = {}));
})(qrcodegen || (qrcodegen = {}));
(function (qrcodegen) {
 var QrSegment;
 (function (QrSegment) {
 class Mode {
 constructor(
 modeBits, 
 numBitsCharCount) {
 this.modeBits = modeBits;
 this.numBitsCharCount = numBitsCharCount;
 }
 numCharCountBits(ver) {
 return this.numBitsCharCount[Math.floor((ver + 7) / 17)];
 }
 }
 Mode.NUMERIC = new Mode(0x1, [10, 12, 14]);
 Mode.ALPHANUMERIC = new Mode(0x2, [9, 11, 13]);
 Mode.BYTE = new Mode(0x4, [8, 16, 16]);
 Mode.KANJI = new Mode(0x8, [8, 10, 12]);
 Mode.ECI = new Mode(0x7, [0, 0, 0]);
 QrSegment.Mode = Mode;
 })(QrSegment = qrcodegen.QrSegment || (qrcodegen.QrSegment = {}));
})(qrcodegen || (qrcodegen = {}));

if (typeof globalThis !== "undefined") globalThis.qrcodegen = qrcodegen;
if (typeof window !== "undefined") window.qrcodegen = qrcodegen;


function renderQRToCanvas(qr, canvas, border = 4) {
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error("Canvas 2D context unavailable");
  const size = qr.size;
  const totalSize = size + border * 2;
  const cellSize = Math.floor(Math.min(canvas.width, canvas.height) / totalSize) || 1;
  
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  
  ctx.fillStyle = '#000000';
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      if (qr.getModule(x, y)) {
        ctx.fillRect((x + border) * cellSize, (y + border) * cellSize, cellSize, cellSize);
      }
    }
  }
}

// ── Constants ─────────────────────────────────────────────────────────────────
// How long a receiver waits for a direct WebRTC channel before using the relay.
// A direct path that works opens within a few seconds; waiting longer only
// delays the fallback.
const WEBRTC_CONNECT_TIMEOUT_MS = 10000;
// Once the plain HTTP/relay path is known to work, WebRTC gets only this long
// (counted from that moment) before the transfer starts over HTTP instead.
const WEBRTC_RACE_BUDGET_MS = 3000;
const STUN_SERVERS    = [
  { urls: 'stun:stun.l.google.com:19302' },
  { urls: 'stun:stun1.l.google.com:19302' }
];

function getIceServers(offer) {
  const params = new URLSearchParams(window.location.search);
  const servers = [];

  if (params.get('turn_server') || params.get('stun_server') || params.get('ice_servers')) {
    if (params.get('ice_servers')) {
      try {
        const parsedIceServers = JSON.parse(params.get('ice_servers'));
        if (Array.isArray(parsedIceServers)) {
           return parsedIceServers;
        }
      } catch (e) {
        console.warn("Failed to parse ice_servers query param", e);
      }
    }
    if (params.get('turn_server')) {
      const turnServerParams = params.getAll('turn_server');
      const turnServers = turnServerParams.flatMap(s => s.split(',')).map(s => s.trim()).filter(Boolean);
      const username = params.get('turn_username');
      const credential = params.get('turn_credential');
      servers.push({
        urls: turnServers,
        username: username || '',
        credential: credential || ''
      });
    }
    if (params.get('stun_server')) {
      const stunServerParams = params.getAll('stun_server');
      const stunServers = stunServerParams.flatMap(s => s.split(',')).map(s => s.trim()).filter(Boolean);
      servers.push({ urls: stunServers });
    }
    if (servers.length > 0) {
      return servers;
    }
  }

  return offer && offer.iceServers ? offer.iceServers : STUN_SERVERS;
}

const CIRCUMFERENCE   = 2 * Math.PI * 42; // SVG progress ring

// ── State ──────────────────────────────────────────────────────────────────────
let currentFile      = null;
let transferMode     = 'http';   // 'webrtc' | 'http'
let startTime        = 0;
let receivedBytes    = 0;
let totalBytes       = 0;
let receivedChunks   = [];



// ── ANSI Escape Handling ───────────────────────────────────────────────────────
function stripAnsi(str) {
  // Pattern to match ANSI escape codes
  return str.replace(/\x1b\[[0-9;]*m/g, '');
}

function parseAnsiToHtml(str) {
  let html = '';
  let openSpans = 0;

  // Matches ANSI escape codes and captures the code inside [ and m
  const parts = str.split(/(\x1b\[[0-9;]*m)/g);

  for (const part of parts) {
    if (part.startsWith('\x1b[')) {
      const codeStr = part.substring(2, part.length - 1);
      if (codeStr === '0' || codeStr === '') {
        while (openSpans > 0) {
          html += '</span>';
          openSpans--;
        }
      } else {
        const codes = codeStr.split(';');
        for (const code of codes) {
          if (code === '32') {
            html += '<span style="color: #a7f3d0;">';
            openSpans++;
          } else if (code === '90') {
            html += '<span style="color: var(--zinc-600);">';
            openSpans++;
          } else if (code === '31') {
             html += '<span style="color: #ef4444;">';
             openSpans++;
          }
        }
      }
    } else if (part.length > 0) {
      // Escape HTML
      const escaped = part.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
      html += escaped;
    }
  }
  while (openSpans > 0) {
    html += '</span>';
    openSpans--;
  }
  return html;
}

class VirtualLogViewer {
  constructor(containerQuery, maxLines = 100000) {
    this.container = document.querySelector(containerQuery);
    if (!this.container) return;
    this.maxLines = maxLines;
    this.lines = [];
    this.filteredIndices = [];
    this.filterQuery = "";
    this.buffer = "";
    
    this.spacer = document.createElement('div');
    this.spacer.style.width = '1px';
    
    this.content = document.createElement('div');
    this.content.style.position = 'absolute';
    this.content.style.top = '0';
    this.content.style.left = '0';
    this.content.style.width = '100%';
    this.content.style.height = '100%';
    
    this.container.innerHTML = '';
    this.container.appendChild(this.spacer);
    this.container.appendChild(this.content);
    
    const testLine = document.createElement('div');
    testLine.textContent = 'A';
    testLine.className = 'log-line';
    testLine.style.fontFamily = "'Geist Mono', monospace";
    testLine.style.fontSize = "0.8125rem";
    testLine.style.lineHeight = "1.5";
    this.content.appendChild(testLine);
    this.lineHeight = testLine.getBoundingClientRect().height || 19.5;
    this.content.removeChild(testLine);
    
    this.visibleNodes = new Map();
    this.isAutoScroll = true;
    
    this.onScroll = () => {
      const maxScroll = this.container.scrollHeight - this.container.clientHeight;
      if (maxScroll - this.container.scrollTop < 10) {
         this.isAutoScroll = true;
      } else {
         this.isAutoScroll = false;
      }
      this.updatePauseButton();
      this.render();
    };
    
    this.container.addEventListener('scroll', this.onScroll, { passive: true });
    
    if (window.ResizeObserver) {
      this.ro = new ResizeObserver(() => this.render());
      this.ro.observe(this.container);
    }
  }

  updatePauseButton() {
    const btn = document.getElementById('btn-terminal-autoscroll');
    if (btn) {
      if (this.isAutoScroll) {
        btn.textContent = "Pause";
      } else {
        btn.textContent = "Resume";
      }
    }
  }

  toggleAutoScroll() {
    this.isAutoScroll = !this.isAutoScroll;
    if (this.isAutoScroll) {
      this.container.scrollTop = this.container.scrollHeight;
    }
    this.updatePauseButton();
  }

  setFilter(query) {
    this.filterQuery = query.toLowerCase();
    this.filteredIndices = [];
    if (this.filterQuery) {
      for (let i = 0; i < this.lines.length; i++) {
        if (stripAnsi(this.lines[i]).toLowerCase().includes(this.filterQuery)) {
          this.filteredIndices.push(i);
        }
      }
    }

    for (const [index, node] of this.visibleNodes.entries()) {
      node.remove();
    }
    this.visibleNodes.clear();

    const displayedCount = this.filterQuery ? this.filteredIndices.length : this.lines.length;
    this.spacer.style.height = `${(displayedCount * this.lineHeight) + 40}px`;

    if (this.isAutoScroll) {
      this.container.scrollTop = this.container.scrollHeight;
    }
    this.render();
  }

  append(text) {
    this.buffer += text;
    let newlineIdx;
    let added = false;
    
    while ((newlineIdx = this.buffer.indexOf('\n')) !== -1) {
      const line = this.buffer.substring(0, newlineIdx);
      this.lines.push(line);

      if (this.filterQuery) {
         if (stripAnsi(line).toLowerCase().includes(this.filterQuery)) {
           this.filteredIndices.push(this.lines.length - 1);
         }
      }

      this.buffer = this.buffer.substring(newlineIdx + 1);
      added = true;
    }
    
    if (this.lines.length > this.maxLines) {
      const overflow = this.lines.length - this.maxLines;
      this.lines.splice(0, overflow);

      let filteredOverflow = 0;
      if (this.filterQuery) {
        this.filteredIndices = this.filteredIndices
          .map(i => {
              const newI = i - overflow;
              if (newI < 0) filteredOverflow++;
              return newI;
          })
          .filter(i => i >= 0);
      }

      const shiftAmount = this.filterQuery ? filteredOverflow : overflow;
      const newVisibleNodes = new Map();
      for (const [key, node] of this.visibleNodes.entries()) {
        const newKey = key - shiftAmount;
        if (newKey >= 0) {
          node.style.top = `${newKey * this.lineHeight}px`;
          newVisibleNodes.set(newKey, node);
        } else {
          node.remove();
        }
      }
      this.visibleNodes = newVisibleNodes;
    }
    
    if (added) {
      const displayedCount = this.filterQuery ? this.filteredIndices.length : this.lines.length;
      this.spacer.style.height = `${(displayedCount * this.lineHeight) + 40}px`;
      if (this.isAutoScroll) {
        this.container.scrollTop = this.container.scrollHeight;
      }
      this.render();
    }
  }

  render() {
    const scrollTop = this.container.scrollTop;
    const viewportHeight = this.container.clientHeight || 320;
    
    const displayedCount = this.filterQuery ? this.filteredIndices.length : this.lines.length;

    const startIndex = Math.max(0, Math.floor(scrollTop / this.lineHeight) - 5);
    const endIndex = Math.min(displayedCount - 1, startIndex + Math.ceil(viewportHeight / this.lineHeight) + 10);
    
    const sel = window.getSelection();
    const hasSelection = sel && sel.rangeCount > 0 && !sel.isCollapsed;

    // Remove nodes that are out of bounds and NOT selected
    for (const [index, node] of this.visibleNodes.entries()) {
      if (index < startIndex || index > endIndex) {
        if (hasSelection && sel.containsNode(node, true)) {
          continue; // keep for selection integrity
        }
        node.remove();
        this.visibleNodes.delete(index);
      }
    }
    
    // Add missing visible nodes in DOM order
    let currentChild = this.content.firstChild;
    // Collect all indices we need to ensure are present (both selected out-of-bounds and currently visible in-bounds)
    const neededIndices = Array.from(this.visibleNodes.keys());
    for (let i = startIndex; i <= endIndex; i++) {
      if (!neededIndices.includes(i)) neededIndices.push(i);
    }
    neededIndices.sort((a, b) => a - b);
    
    for (const i of neededIndices) {
      if (i < 0 || i >= displayedCount) continue;

      let node = this.visibleNodes.get(i);
      if (!node) {
        const lineIndex = this.filterQuery ? this.filteredIndices[i] : i;
        const rawLine = this.lines[lineIndex] === '' ? ' ' : this.lines[lineIndex];

        node = document.createElement('div');
        node.innerHTML = parseAnsiToHtml(rawLine);
        node.className = 'log-line';
        node.style.fontFamily = "'Geist Mono', monospace";
        node.style.fontSize = "0.8125rem";
        node.style.lineHeight = "1.5";
        node.style.color = "#a7f3d0";
        node.style.position = "absolute";
        node.style.top = `${i * this.lineHeight}px`;
        node.style.left = "1.25rem";
        node.style.right = "1.25rem";
        node.style.whiteSpace = "pre-wrap";
        node.style.wordBreak = "break-all";
        
        this.visibleNodes.set(i, node);
      }
      
      // Ensure DOM order
      if (node.parentNode !== this.content) {
        if (currentChild) {
          this.content.insertBefore(node, currentChild);
        } else {
          this.content.appendChild(node);
        }
      }
      currentChild = node.nextSibling;
    }
  }

  clear() {
    this.lines = [];
    this.filteredIndices = [];
    this.buffer = "";
    this.spacer.style.height = '40px';
    this.content.innerHTML = '';
    this.visibleNodes.clear();
  }

  getText() {
    return stripAnsi(this.lines.join('\n') + (this.buffer ? '\n' + this.buffer : ''));
  }
}

let virtualViewer = null;

let initialOffset    = 0;
let lastSavedOffset  = 0;
let resumeMetadata   = null;
let activeStorageSink = null;
let activeOpfsFileName = null;

function readResumeRecord() {
  try {
    if (typeof localStorage === 'undefined' || !localStorage || typeof localStorage.getItem !== 'function') {
      return null;
    }
    const saved = localStorage.getItem('beam_resume');
    if (!saved) return null;
    const data = JSON.parse(saved);
    if (!data || typeof data !== 'object') return null;
    return data;
  } catch (_) {
    return null;
  }
}

function clearResumeCheckpoint() {
  resumeMetadata = null;
  if (typeof localStorage !== 'undefined' && localStorage && typeof localStorage.removeItem === 'function') {
    try { localStorage.removeItem('beam_resume'); } catch (_) {}
  }
}

function hasValidResumeForBackend(backend, expectedOpfsFileName = null) {
  const data = readResumeRecord();
  if (!data) return false;
  const effectiveBackend = data.backend || (data.opfsFileName ? 'opfs' : null);
  if (effectiveBackend !== backend) return false;
  if (typeof data.offset !== 'number' || !(data.offset > 0)) return false;
  if (typeof data.size === 'number' && data.size > 0 && data.offset >= data.size) return false;
  if (backend === 'opfs') {
    if (!data.opfsFileName) return false;
    if (expectedOpfsFileName && data.opfsFileName !== expectedOpfsFileName) return false;
  }
  return true;
}

function hasValidResumeCheckpoint() {
  return (
    hasValidResumeForBackend('fsa') ||
    hasValidResumeForBackend('opfs') ||
    hasValidResumeForBackend('idb') ||
    hasValidResumeForBackend('ram')
  );
}

function getPreservedOpfsFileName() {
  const data = readResumeRecord();
  const effectiveBackend = data ? (data.backend || (data.opfsFileName ? 'opfs' : null)) : null;
  if (
    data &&
    effectiveBackend === 'opfs' &&
    typeof data.offset === 'number' &&
    data.offset > 0 &&
    (typeof data.size !== 'number' || data.size <= 0 || data.offset < data.size) &&
    typeof data.opfsFileName === 'string' &&
    data.opfsFileName.length > 0
  ) {
    return data.opfsFileName;
  }
  return null;
}

function isQuotaError(err) {
  if (!err) return false;
  const msg = err.message ? String(err.message) : String(err);
  return (
    err.name === 'QuotaExceededError' ||
    err.code === 22 ||
    msg.includes('Quota') ||
    msg.includes('disk is full')
  );
}

function sumChunkBytes(chunks) {
  if (!Array.isArray(chunks)) return 0;
  let total = 0;
  for (const c of chunks) {
    if (!c) continue;
    total += c.byteLength || c.size || c.length || 0;
  }
  return total;
}

function trimRamChunksToOffset(chunks, targetOffset) {
  if (!Array.isArray(chunks) || targetOffset <= 0) return [];
  const trimmed = [];
  let remaining = targetOffset;
  for (const raw of chunks) {
    if (remaining <= 0) break;
    const bytes = raw instanceof Uint8Array
      ? raw
      : (raw instanceof ArrayBuffer ? new Uint8Array(raw) : (ArrayBuffer.isView(raw) ? new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength) : new Uint8Array(raw)));
    if (bytes.byteLength <= remaining) {
      trimmed.push(bytes);
      remaining -= bytes.byteLength;
    } else {
      trimmed.push(bytes.slice(0, remaining));
      remaining = 0;
      break;
    }
  }
  return trimmed;
}

function getNav() {
  if (typeof window !== 'undefined' && window.navigator) return window.navigator;
  if (typeof navigator !== 'undefined') return navigator;
  return null;
}

async function cleanupOPFSFiles(explicitFileName = null, excludeFileName = null) {
  const nav = getNav();
  if (!nav || !nav.storage || typeof nav.storage.getDirectory !== 'function') {
    return;
  }
  const preservedName = getPreservedOpfsFileName();
  const isProtected = (name) => {
    if (!name) return true;
    if (preservedName && (name === preservedName || name.startsWith(preservedName + '.'))) return true;
    if (excludeFileName && (name === excludeFileName || name.startsWith(excludeFileName + '.'))) return true;
    return false;
  };
  try {
    const root = await nav.storage.getDirectory();
    if (!root) return;

    const toDelete = new Set();
    if (explicitFileName && !isProtected(explicitFileName)) {
      toDelete.add(explicitFileName);
    }
    if (activeOpfsFileName && !isProtected(activeOpfsFileName)) {
      toDelete.add(activeOpfsFileName);
    }
    if (useOPFS && diskFileHandle && diskFileHandle.name && !isProtected(diskFileHandle.name)) {
      toDelete.add(diskFileHandle.name);
    }

    if (typeof root.keys === 'function') {
      try {
        for await (const name of root.keys()) {
          if (typeof name === 'string' && name.startsWith('beam_temp') && !isProtected(name)) {
            toDelete.add(name);
          }
        }
      } catch (_) {}
    } else if (typeof root.entries === 'function') {
      try {
        for await (const entry of root.entries()) {
          const name = Array.isArray(entry) ? entry[0] : (entry && entry.name);
          if (typeof name === 'string' && name.startsWith('beam_temp') && !isProtected(name)) {
            toDelete.add(name);
          }
        }
      } catch (_) {}
    }

    if (typeof root.removeEntry === 'function') {
      for (const name of toDelete) {
        try {
          await root.removeEntry(name);
        } catch (_) {}
      }
    }

    if (!preservedName && !excludeFileName) {
      activeOpfsFileName = null;
    }
  } catch (_) {}
}

function checkResumeState() {
  const prevRecord = readResumeRecord();
  try {
    const effectiveBackend = prevRecord
      ? (prevRecord.backend || (prevRecord.opfsFileName ? 'opfs' : null))
      : null;
    // A partial download of the same file continues where it stopped, without
    // asking (a blocking dialog on a phone is easy to miss or dismiss).
    if (
      prevRecord &&
      currentFile &&
      prevRecord.name === currentFile.name &&
      prevRecord.size === currentFile.size &&
      effectiveBackend !== 'sw' &&
      typeof prevRecord.offset === 'number' &&
      prevRecord.offset > 0 &&
      (currentFile.size <= 0 || prevRecord.offset < currentFile.size)
    ) {
      initialOffset = prevRecord.offset;
      receivedBytes = initialOffset;
      lastSavedOffset = initialOffset;
      resumeMetadata = {
        name: prevRecord.name,
        size: prevRecord.size,
        offset: prevRecord.offset,
        backend: effectiveBackend,
        opfsFileName: prevRecord.opfsFileName || null
      };
      if (effectiveBackend === 'opfs' && prevRecord.opfsFileName) {
        activeOpfsFileName = prevRecord.opfsFileName;
      }
      return;
    }
  } catch (_) {}

  clearResumeCheckpoint();
  initialOffset = 0;
  receivedBytes = 0;
  lastSavedOffset = 0;
  receivedChunks = [];

  if (prevRecord) {
    if (prevRecord.opfsFileName) {
      cleanupOPFSFiles(prevRecord.opfsFileName).catch(() => {});
    } else {
      cleanupOPFSFiles().catch(() => {});
    }
    if (prevRecord.backend === 'fsa') {
      clearFSAHandleIDB().catch(() => {});
    }
    if (prevRecord.backend === 'idb') {
      clearIDB().catch(() => {});
    }
  }
}

function writeResumeCheckpoint(offset, backendOverride = null, opfsNameOverride = null) {
  if (!currentFile || currentFile.size === -1 || currentFile.size <= 0) return;
  const backend = backendOverride || (activeStorageSink ? activeStorageSink.backend : (useOPFS ? 'opfs' : (diskWritableStream ? 'fsa' : (useIndexedDB ? 'idb' : 'ram'))));
  if (!backend || backend === 'sw') return;
  if (!(offset > 0) || offset >= currentFile.size) return;

  const opfsName = backend === 'opfs'
    ? (opfsNameOverride || (activeStorageSink && activeStorageSink.opfsFileName) || (diskFileHandle && diskFileHandle.name) || activeOpfsFileName || null)
    : null;

  const record = {
    name: currentFile.name,
    size: currentFile.size,
    offset,
    backend,
    opfsFileName: opfsName
  };
  resumeMetadata = record;
  if (typeof localStorage !== 'undefined' && localStorage && typeof localStorage.setItem === 'function') {
    try {
      localStorage.setItem('beam_resume', JSON.stringify(record));
      lastSavedOffset = offset;
    } catch (_) {}
  }
}

function saveProgressNow() {
  maybeSaveProgress(true);
}

function maybeSaveProgress(force = false) {
  if (!currentFile || currentFile.size === -1 || currentFile.size <= 0) return;
  const backend = activeStorageSink ? activeStorageSink.backend : (useOPFS ? 'opfs' : (diskWritableStream ? 'fsa' : (useIndexedDB ? 'idb' : 'ram')));
  if (backend === 'sw') return;
  if (receivedBytes <= 0 || receivedBytes >= currentFile.size) return;

  if (
    force ||
    (lastSavedOffset === 0 && activeStorageSink) ||
    (receivedBytes - lastSavedOffset >= 1024 * 1024)
  ) {
    writeResumeCheckpoint(receivedBytes, backend);
  }
}

// Direct-to-disk states
let diskWritableStream = null;
let diskFileHandle     = null;
let webrtcDataChannel  = null;
let currentShareURL    = "";
let useIndexedDB       = false;
let useOPFS            = false;

// ── OPFS Stream Writer (Safari / Firefox Fallback) ───────────────────────────
class OPFSStreamWriter {
  constructor(fileHandle, initialOffset = 0) {
    this.fileHandle = fileHandle;
    this.fileName = (fileHandle && fileHandle.name) ? fileHandle.name : 'beam_temp';
    this.initialOffset = initialOffset;
    this.worker = null;
    this.offset = initialOffset;
    this.effectiveOffset = initialOffset;
  }

  async init() {
    if (typeof Worker === 'function') {
      const workerCode = `
        let fileHandle = null;
        let accessHandle = null;

        self.onmessage = async (e) => {
          const { type, chunk, initialOffset, handle, fileName, offset: msgOffset } = e.data;
          try {
            if (type === 'INIT') {
              fileHandle = handle;
              if (fileHandle && typeof fileHandle.createSyncAccessHandle === 'function') {
                accessHandle = await fileHandle.createSyncAccessHandle();
              } else {
                const root = await navigator.storage.getDirectory();
                const targetName = fileName || (fileHandle && fileHandle.name) || 'beam_temp';
                const fh = await root.getFileHandle(targetName, { create: true });
                accessHandle = await fh.createSyncAccessHandle();
              }
              let startOffset = initialOffset || 0;
              if (accessHandle && typeof accessHandle.getSize === 'function') {
                const currentSize = accessHandle.getSize();
                if (currentSize < startOffset) {
                  startOffset = 0;
                  if (typeof accessHandle.truncate === 'function') accessHandle.truncate(0);
                } else if (currentSize > startOffset && typeof accessHandle.truncate === 'function') {
                  accessHandle.truncate(startOffset);
                } else if (startOffset === 0 && typeof accessHandle.truncate === 'function') {
                  accessHandle.truncate(0);
                }
              } else if (startOffset === 0 && accessHandle && typeof accessHandle.truncate === 'function') {
                accessHandle.truncate(0);
              }
              self.postMessage({ type: 'INIT_OK', offset: startOffset });
            } else if (type === 'WRITE') {
              if (!accessHandle) throw new Error("SyncAccessHandle not initialized");
              const view = new Uint8Array(chunk);
              let written = 0;
              if (typeof accessHandle.write === 'function') {
                written = accessHandle.write(view, { at: msgOffset });
              }
              self.postMessage({ type: 'WRITE_OK', written });
            } else if (type === 'CLOSE') {
              if (accessHandle) {
                if (typeof accessHandle.flush === 'function') accessHandle.flush();
                if (typeof accessHandle.close === 'function') accessHandle.close();
                accessHandle = null;
              }
              self.postMessage({ type: 'CLOSE_OK' });
            }
          } catch (err) {
            self.postMessage({ type: 'ERROR', error: err.message || String(err) });
          }
        };
      `;
      const blob = new Blob([workerCode], { type: 'application/javascript' });
      const url = URL.createObjectURL(blob);
      this.worker = new Worker(url);
      const revokeTimer = setTimeout(() => {
        try { URL.revokeObjectURL(url); } catch (_) {}
      }, 5000);
      if (revokeTimer && typeof revokeTimer.unref === 'function') revokeTimer.unref();

      return new Promise((resolve, reject) => {
        const handleMsg = (e) => {
          if (e.data && e.data.type === 'INIT_OK') {
            this.worker.removeEventListener('message', handleMsg);
            if (typeof e.data.offset === 'number') {
              this.initialOffset = e.data.offset;
              this.offset = e.data.offset;
              this.effectiveOffset = e.data.offset;
            }
            resolve();
          } else if (e.data && e.data.type === 'ERROR') {
            this.worker.removeEventListener('message', handleMsg);
            this.worker.terminate();
            this.worker = null;
            reject(new Error(e.data.error));
          }
        };
        this.worker.addEventListener('message', handleMsg);
        try {
          this.worker.postMessage({ type: 'INIT', initialOffset: this.initialOffset, handle: this.fileHandle, fileName: this.fileName });
        } catch (_) {
          this.worker.postMessage({ type: 'INIT', initialOffset: this.initialOffset, fileName: this.fileName });
        }
      });
    } else {
      throw new Error("Web Worker API not available for OPFS SyncAccessHandle");
    }
  }

  async write(chunk) {
    if (!this.worker) throw new Error("OPFSStreamWriter not initialized");
    const bytes = chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk);
    const buffer = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
    const currOffset = this.offset;
    this.offset += bytes.byteLength;

    return new Promise((resolve, reject) => {
      const handleMsg = (e) => {
        if (e.data && e.data.type === 'WRITE_OK') {
          this.worker.removeEventListener('message', handleMsg);
          resolve();
        } else if (e.data && e.data.type === 'ERROR') {
          this.worker.removeEventListener('message', handleMsg);
          reject(new Error(e.data.error));
        }
      };
      this.worker.addEventListener('message', handleMsg);
      try {
        this.worker.postMessage({ type: 'WRITE', chunk: buffer, offset: currOffset }, [buffer]);
      } catch (_) {
        this.worker.postMessage({ type: 'WRITE', chunk: buffer, offset: currOffset });
      }
    });
  }

  async close() {
    if (!this.worker) return;
    return new Promise((resolve) => {
      const handleMsg = (e) => {
        if (e.data && e.data.type === 'CLOSE_OK') {
          if (this.worker) {
            this.worker.removeEventListener('message', handleMsg);
            this.worker.terminate();
            this.worker = null;
          }
          resolve();
        }
      };
      this.worker.addEventListener('message', handleMsg);
      this.worker.postMessage({ type: 'CLOSE' });
    });
  }
}

async function createOPFSWriter(fileHandle, requestedOffset = 0) {
  let effectiveOffset = requestedOffset > 0 ? requestedOffset : 0;
  let existingSize = null;

  if (fileHandle && typeof fileHandle.getFile === 'function') {
    try {
      const existingFile = await fileHandle.getFile();
      if (existingFile && typeof existingFile.size === 'number') {
        existingSize = existingFile.size;
        if (existingSize < effectiveOffset) {
          effectiveOffset = 0;
        }
      }
    } catch (_) {
      effectiveOffset = 0;
    }
  }

  if (effectiveOffset === 0 && requestedOffset > 0) {
    initialOffset = 0;
    receivedBytes = 0;
    lastSavedOffset = 0;
  }

  if (fileHandle && typeof fileHandle.createWritable === 'function') {
    try {
      const writable = await fileHandle.createWritable({ keepExistingData: effectiveOffset > 0 });
      if (effectiveOffset > 0) {
        if (existingSize !== null && existingSize > effectiveOffset && typeof writable.truncate === 'function') {
          await writable.truncate(effectiveOffset);
        }
        if (typeof writable.seek === 'function') {
          await writable.seek(effectiveOffset);
        }
      } else if (typeof writable.truncate === 'function') {
        await writable.truncate(0);
      }
      try { writable.effectiveOffset = effectiveOffset; } catch (_) {}
      return writable;
    } catch (e) {
      console.warn("createWritable failed on OPFS handle, trying worker fallback:", e);
    }
  }

  // Fallback: OPFSStreamWriter using Web Worker + createSyncAccessHandle
  const opfsWriter = new OPFSStreamWriter(fileHandle, effectiveOffset);
  await opfsWriter.init();
  if (opfsWriter.effectiveOffset === 0 && requestedOffset > 0) {
    initialOffset = 0;
    receivedBytes = 0;
    lastSavedOffset = 0;
  }
  return opfsWriter;
}

// ── Sequential Chunk Queue & Flow Control ─────────────────────────────────────
class SequentialChunkQueue {
  constructor({
    highWatermark = 16 * 1024 * 1024, // 16 MB
    lowWatermark = 4 * 1024 * 1024,   // 4 MB
    writeHandler,
    dataChannel = null,
    onError = null,
  } = {}) {
    this.queue = [];
    this.totalBytes = 0;
    this.highWatermark = highWatermark;
    this.lowWatermark = lowWatermark;
    this.writeHandler = writeHandler;
    this.dataChannel = dataChannel;
    this.onError = onError;

    this.isProcessing = false;
    this.isPaused = false;
    this.isEOF = false;
    this.isDrained = false;
    this.error = null;

    this.drainPromise = new Promise((resolve, reject) => {
      this._resolveDrain = resolve;
      this._rejectDrain = reject;
    });
    this.drainPromise.catch(() => {});
  }

  enqueue(chunk) {
    if (this.error || this.isEOF) return;

    const len = chunk.byteLength || chunk.length || 0;
    this.queue.push(chunk);
    this.totalBytes += len;

    if (this.totalBytes >= this.highWatermark && !this.isPaused) {
      this.isPaused = true;
      if (this.dataChannel && this.dataChannel.readyState === 'open') {
        try {
          this.dataChannel.send('PAUSE');
        } catch (e) {
          console.warn('Failed to send PAUSE signal:', e);
        }
      }
    }

    this._startProcessing();
  }

  enqueueEOF() {
    if (this.error) return;
    this.isEOF = true;
    this._startProcessing();
  }

  // abandon drops what is still queued and waits for the write in flight, so
  // the storage can be handed to another transport.
  async abandon() {
    if (!this.error) this.error = new Error('queue abandoned');
    this.queue.length = 0;
    this.totalBytes = 0;
    while (this.isProcessing) await new Promise(r => setTimeout(r, 10));
  }

  drain() {
    if (this.queue.length === 0 && this.isEOF && !this.isProcessing && !this.isDrained && !this.error) {
      this.isDrained = true;
      this._resolveDrain();
    }
    return this.drainPromise;
  }

  _startProcessing() {
    if (this.isProcessing) return;
    this.isProcessing = true;
    this._processLoop();
  }

  async _processLoop() {
    while (this.queue.length > 0) {
      if (this.error) break;

      const chunk = this.queue.shift();
      const len = chunk.byteLength || chunk.length || 0;

      try {
        await this.writeHandler(chunk);
        this.totalBytes -= len;

        if (this.isPaused && this.totalBytes <= this.lowWatermark) {
          this.isPaused = false;
          if (this.dataChannel && this.dataChannel.readyState === 'open') {
            try {
              this.dataChannel.send('RESUME');
            } catch (e) {
              console.warn('Failed to send RESUME signal:', e);
            }
          }
        }
      } catch (err) {
        this.error = err;
        this._rejectDrain(err);
        if (this.onError) this.onError(err);
        this.isProcessing = false;
        return;
      }
    }

    this.isProcessing = false;

    if (this.queue.length > 0 && !this.error) {
      this._startProcessing();
    } else if (this.queue.length === 0 && this.isEOF && !this.isDrained && !this.error) {
      this.isDrained = true;
      this._resolveDrain();
    }
  }
}

// ── AES-GCM frame parser ───────────────────────────────────────────────────────
// Both HTTP and WebRTC encrypted transfers use the same length-prefixed frame
// format: [4-byte big-endian payload length][12-byte nonce][ciphertext+tag].
// ── SHA-256 (incremental) ────────────────────────────────────────────────────
// WebCrypto can only hash a whole buffer at once; a download is hashed as it
// is written, so this keeps a running state instead.
const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

class Sha256 {
  constructor() {
    this.h = new Uint32Array([
      0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
    ]);
    this.w = new Uint32Array(64);
    this.block = new Uint8Array(64);
    this.blockLen = 0;
    this.length = 0; // bytes hashed so far
    this.finished = false;
  }

  _compress(buf, off) {
    const w = this.w;
    const h = this.h;
    for (let i = 0; i < 16; i++) {
      const j = off + i * 4;
      w[i] = (buf[j] << 24) | (buf[j + 1] << 16) | (buf[j + 2] << 8) | buf[j + 3];
    }
    for (let i = 16; i < 64; i++) {
      const a = w[i - 15];
      const b = w[i - 2];
      const s0 = ((a >>> 7) | (a << 25)) ^ ((a >>> 18) | (a << 14)) ^ (a >>> 3);
      const s1 = ((b >>> 17) | (b << 15)) ^ ((b >>> 19) | (b << 13)) ^ (b >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) | 0;
    }
    let a = h[0], b = h[1], c = h[2], d = h[3], e = h[4], f = h[5], g = h[6], k = h[7];
    for (let i = 0; i < 64; i++) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ (~e & g);
      const t1 = (k + S1 + ch + SHA256_K[i] + w[i]) | 0;
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const t2 = (S0 + maj) | 0;
      k = g; g = f; f = e; e = (d + t1) | 0;
      d = c; c = b; b = a; a = (t1 + t2) | 0;
    }
    h[0] = (h[0] + a) | 0; h[1] = (h[1] + b) | 0; h[2] = (h[2] + c) | 0; h[3] = (h[3] + d) | 0;
    h[4] = (h[4] + e) | 0; h[5] = (h[5] + f) | 0; h[6] = (h[6] + g) | 0; h[7] = (h[7] + k) | 0;
  }

  update(data) {
    if (this.finished) throw new Error('Sha256: update after digest');
    const bytes = data instanceof Uint8Array ? data : new Uint8Array(data.buffer ? data.buffer : data, data.byteOffset || 0, data.byteLength);
    let i = 0;
    this.length += bytes.length;
    if (this.blockLen > 0) {
      const take = Math.min(64 - this.blockLen, bytes.length);
      this.block.set(bytes.subarray(0, take), this.blockLen);
      this.blockLen += take;
      i = take;
      if (this.blockLen < 64) return this;
      this._compress(this.block, 0);
      this.blockLen = 0;
    }
    for (; i + 64 <= bytes.length; i += 64) this._compress(bytes, i);
    if (i < bytes.length) {
      this.block.set(bytes.subarray(i), 0);
      this.blockLen = bytes.length - i;
    }
    return this;
  }

  digest() {
    if (!this.finished) {
      this.finished = true;
      const bitsHi = Math.floor(this.length / 0x20000000);
      const bitsLo = (this.length * 8) >>> 0;
      this.block[this.blockLen++] = 0x80;
      if (this.blockLen > 56) {
        this.block.fill(0, this.blockLen);
        this._compress(this.block, 0);
        this.blockLen = 0;
      }
      this.block.fill(0, this.blockLen);
      const dv = new DataView(this.block.buffer);
      dv.setUint32(56, bitsHi, false);
      dv.setUint32(60, bitsLo, false);
      this._compress(this.block, 0);
      const out = new Uint8Array(32);
      const odv = new DataView(out.buffer);
      for (let j = 0; j < 8; j++) odv.setUint32(j * 4, this.h[j], false);
      this.result = out;
    }
    return this.result;
  }

  hexDigest() {
    return bytesToHex(this.digest());
  }
}

function bytesToHex(bytes) {
  let out = '';
  for (let i = 0; i < bytes.length; i++) out += bytes[i].toString(16).padStart(2, '0');
  return out;
}

// Hashes a Blob or File (a finished OPFS file, say) in slices.
async function sha256OfBlob(blob, sliceBytes = 4 * 1024 * 1024) {
  const hasher = new Sha256();
  for (let off = 0; off < blob.size; off += sliceBytes) {
    const buf = await blob.slice(off, off + sliceBytes).arrayBuffer();
    hasher.update(new Uint8Array(buf));
  }
  return hasher.hexDigest();
}

// Additional data of a position-bound frame (frame format 2, see the relay's
// crypto.go): a label and the 8-byte big-endian plaintext offset.
const FRAME_FORMAT_BOUND = 2;
const FRAME_AAD_DATA = 'beam-v2';
const FRAME_AAD_END = 'beam-v2-end';

function frameAAD(label, offset) {
  const out = new Uint8Array(label.length + 8);
  for (let i = 0; i < label.length; i++) out[i] = label.charCodeAt(i);
  const dv = new DataView(out.buffer);
  dv.setUint32(label.length, Math.floor(offset / 0x100000000), false);
  dv.setUint32(label.length + 4, offset >>> 0, false);
  return out;
}

class AESGCMFrameParser {
  constructor(keyOrOptions, onChunk, onError) {
    if (keyOrOptions && typeof keyOrOptions === 'object' && !('algorithm' in keyOrOptions)) {
      this.key = keyOrOptions.key || null;
      this.onChunk = keyOrOptions.onChunk || null;
      this.onError = keyOrOptions.onError || null;
      // Position-bound frames: each frame is tied to its plaintext offset and
      // the stream ends with a frame holding the file's SHA-256.
      this.bound = !!keyOrOptions.bound;
      this.position = keyOrOptions.offset || 0;
    } else {
      this.key = keyOrOptions || null;
      this.onChunk = onChunk || null;
      this.onError = onError || null;
    }

    if (this.bound === undefined) {
      this.bound = false;
      this.position = 0;
    }
    this.digest = null; // the sender's SHA-256, from the closing frame
    this.buffer = new Uint8Array(0);
    this.isProcessing = false;
    this.hasError = false;
    this.error = null;
    this.processingPromise = null;
  }

  async write(chunk) {
    if (this.hasError) throw this.error;
    if (!chunk) return;

    let data;
    if (chunk instanceof Uint8Array) {
      data = chunk;
    } else if (chunk instanceof ArrayBuffer) {
      data = new Uint8Array(chunk);
    } else if (ArrayBuffer.isView(chunk)) {
      data = new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength);
    } else {
      data = new Uint8Array(chunk);
    }

    if (!this.key) {
      if (this.onChunk) {
        await this.onChunk(data);
      }
      return;
    }

    const newBuf = new Uint8Array(this.buffer.length + data.length);
    newBuf.set(this.buffer, 0);
    newBuf.set(data, this.buffer.length);
    this.buffer = newBuf;

    await this._startProcessing();
  }

  push(chunk) { return this.write(chunk); }
  processChunk(chunk) { return this.write(chunk); }
  enqueue(chunk) { return this.write(chunk); }

  async finish() {
    if (this.hasError) throw this.error;
    await this._startProcessing();
    if (this.buffer.length > 0) {
      throw this._fail(new Error('Incomplete encrypted frame remaining at EOF'));
    }
    if (this.key && this.bound && !this.digest) {
      throw this._fail(new Error('The encrypted stream ended before its closing frame'));
    }
  }

  _startProcessing() {
    if (this.hasError) return Promise.reject(this.error);
    if (this.isProcessing) return this.processingPromise;
    this.isProcessing = true;
    this.processingPromise = this._processLoop().finally(() => {
      this.isProcessing = false;
      this.processingPromise = null;
    });
    return this.processingPromise;
  }

  async _processLoop() {
    while (this.buffer.length >= 4) {
      if (this.hasError) throw this.error;

      const dv = new DataView(this.buffer.buffer, this.buffer.byteOffset, this.buffer.byteLength);
      const frameLen = dv.getUint32(0, false);

      const maxFrameSize = 1024 * 1024;
      if (frameLen < 28 || frameLen > maxFrameSize) {
        throw this._fail(new Error(`Invalid AES-GCM frame length header: ${frameLen} bytes`));
      }

      if (this.buffer.length < 4 + frameLen) {
        // Incomplete frame, wait for more data
        break;
      }

      const frame = this.buffer.subarray(4, 4 + frameLen);
      this.buffer = this.buffer.slice(4 + frameLen);

      if (this.bound && this.digest) {
        throw this._fail(new Error('Encrypted data after the closing frame'));
      }

      const nonce = new Uint8Array(frame.subarray(0, 12));
      const ciphertext = new Uint8Array(frame.subarray(12));

      let decryptedBuffer;
      try {
        const params = { name: "AES-GCM", iv: nonce };
        if (this.bound) params.additionalData = frameAAD(FRAME_AAD_DATA, this.position);
        decryptedBuffer = await crypto.subtle.decrypt(params, this.key, ciphertext);
      } catch (err) {
        if (!this.bound) throw this._fail(err);
        // Not a data frame at this position: it may be the closing frame.
        let sum = null;
        try {
          sum = new Uint8Array(await crypto.subtle.decrypt(
            { name: "AES-GCM", iv: nonce, additionalData: frameAAD(FRAME_AAD_END, this.position) },
            this.key,
            ciphertext
          ));
        } catch (_) {
          sum = null;
        }
        if (!sum || sum.length !== 32) throw this._fail(err);
        this.digest = sum;
        continue;
      }

      const plaintext = new Uint8Array(decryptedBuffer);
      if (this.bound) {
        if (plaintext.length === 0) throw this._fail(new Error('Empty encrypted frame'));
        this.position += plaintext.length;
      }
      if (this.onChunk) {
        try {
          await this.onChunk(plaintext);
        } catch (err) {
          throw this._fail(err);
        }
      }
    }
  }

  _fail(err) {
    this.hasError = true;
    this.error = err;
    this.buffer = new Uint8Array(0);
    if (this.onError) {
      try { this.onError(err); } catch (_) { /* preserve the original failure */ }
    }
    return err;
  }
}

// Keep the old export name for callers that used the WebRTC-specific class.
const WebRTCStreamDecrypter = AESGCMFrameParser;

// ── IndexedDB Buffering & Handle Persistence ──────────────────────────────────
const IDB_NAME = 'GazeTransferDB';
const IDB_VERSION = 2;
const IDB_STORE = 'chunks';
const IDB_HANDLES_STORE = 'handles';
const FSA_HANDLE_KEY = 'active_fsa_handle';
let idb = null;
let idbChunkIndex = 0;

function initIDB() {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined' || !indexedDB || typeof indexedDB.open !== 'function') {
      reject(new Error('IndexedDB is not supported'));
      return;
    }
    let req;
    try {
      req = indexedDB.open(IDB_NAME, IDB_VERSION);
    } catch (err) {
      reject(err);
      return;
    }
    req.onupgradeneeded = (e) => {
      const db = e.target.result;
      if (db && db.objectStoreNames) {
        if (!db.objectStoreNames.contains(IDB_STORE)) {
          db.createObjectStore(IDB_STORE);
        }
        if (!db.objectStoreNames.contains(IDB_HANDLES_STORE)) {
          db.createObjectStore(IDB_HANDLES_STORE);
        }
      }
    };
    req.onsuccess = (e) => {
      idb = e.target.result;
      try {
        const tx = idb.transaction(IDB_STORE, 'readonly');
        const store = tx.objectStore(IDB_STORE);
        if (typeof store.openCursor === 'function') {
          let maxKey = -1;
          const cursorReq = store.openCursor();
          cursorReq.onsuccess = (ce) => {
            const cursor = ce.target ? ce.target.result : null;
            if (cursor) {
              if (typeof cursor.key === 'number' && cursor.key > maxKey) {
                maxKey = cursor.key;
              }
              cursor.continue();
            } else {
              idbChunkIndex = maxKey >= 0 ? maxKey + 1 : 0;
              resolve();
            }
          };
          cursorReq.onerror = () => resolve();
        } else if (typeof store.count === 'function') {
          const countReq = store.count();
          countReq.onsuccess = (e2) => {
            idbChunkIndex = (e2.target && typeof e2.target.result === 'number') ? e2.target.result : 0;
            resolve();
          };
          countReq.onerror = () => resolve();
        } else {
          resolve();
        }
      } catch (_) {
        resolve();
      }
    };
    req.onerror = (e) => reject(e.target ? e.target.error : new Error('IndexedDB open error'));
  });
}

async function clearIDB() {
  clearResumeCheckpoint();
  if (!idb) await initIDB();
  return new Promise((resolve, reject) => {
    try {
      const tx = idb.transaction(IDB_STORE, 'readwrite');
      tx.objectStore(IDB_STORE).clear();
      tx.oncomplete = () => {
        idbChunkIndex = 0;
        resolve();
      };
      tx.onerror = (e) => reject(e.target ? e.target.error : e);
    } catch (err) {
      idb = null;
      initIDB()
        .then(() => {
          const tx = idb.transaction(IDB_STORE, 'readwrite');
          tx.objectStore(IDB_STORE).clear();
          tx.oncomplete = () => {
            idbChunkIndex = 0;
            resolve();
          };
          tx.onerror = (e) => reject(e.target ? e.target.error : e);
        })
        .catch(reject);
    }
  });
}

async function storeChunkIDB(chunk) {
  if (!idb) await initIDB();
  return new Promise((resolve, reject) => {
    const attemptStore = () => {
      const tx = idb.transaction(IDB_STORE, 'readwrite');
      const index = idbChunkIndex++;
      tx.objectStore(IDB_STORE).put(chunk, index);
      tx.oncomplete = () => resolve();
      tx.onerror = (e) => reject(e.target ? e.target.error : e);
    };
    try {
      attemptStore();
    } catch (err) {
      idb = null;
      initIDB()
        .then(() => attemptStore())
        .catch(reject);
    }
  });
}

async function getAllChunksIDB(mimeType = 'application/octet-stream') {
  if (!idb) await initIDB();
  return new Promise((resolve, reject) => {
    const runRead = () => {
      const tx = idb.transaction(IDB_STORE, 'readonly');
      const req = tx.objectStore(IDB_STORE).openCursor();
      const blobs = [];
      let currentBatch = [];
      let currentBatchSize = 0;
      const BATCH_LIMIT = 10 * 1024 * 1024; // 10 MB

      req.onsuccess = (e) => {
        const cursor = e.target.result;
        if (cursor) {
          currentBatch.push(cursor.value);
          currentBatchSize += cursor.value.byteLength || cursor.value.size || cursor.value.length || 0;

          if (currentBatchSize >= BATCH_LIMIT) {
            blobs.push(new Blob(currentBatch));
            currentBatch = [];
            currentBatchSize = 0;
          }
          cursor.continue();
        } else {
          if (currentBatch.length > 0) {
            blobs.push(new Blob(currentBatch));
          }
          resolve(new Blob(blobs, { type: mimeType }));
        }
      };
      req.onerror = (e) => reject(e.target ? e.target.error : e);
    };

    try {
      runRead();
    } catch (err) {
      idb = null;
      initIDB()
        .then(() => runRead())
        .catch(reject);
    }
  });
}

async function verifyAndPrepareIDB(targetOffset) {
  if (!idb) await initIDB();
  const entries = await new Promise((resolve, reject) => {
    try {
      const tx = idb.transaction(IDB_STORE, 'readonly');
      const store = tx.objectStore(IDB_STORE);
      if (typeof store.openCursor !== 'function') {
        resolve(null);
        return;
      }
      const list = [];
      const req = store.openCursor();
      req.onsuccess = (e) => {
        const cursor = e.target ? e.target.result : null;
        if (cursor) {
          const val = cursor.value;
          const len = val ? (val.byteLength || val.size || val.length || 0) : 0;
          list.push({ key: cursor.key, len, value: val });
          cursor.continue();
        } else {
          resolve(list);
        }
      };
      req.onerror = (e) => reject(e.target ? e.target.error : e);
    } catch (err) {
      reject(err);
    }
  });

  if (!entries) {
    await clearIDB();
    return 0;
  }

  let totalStored = 0;
  for (const item of entries) {
    totalStored += item.len;
  }

  if (targetOffset <= 0 || totalStored < targetOffset) {
    await clearIDB();
    return 0;
  }

  if (totalStored > targetOffset) {
    await new Promise((resolve, reject) => {
      try {
        const tx = idb.transaction(IDB_STORE, 'readwrite');
        const store = tx.objectStore(IDB_STORE);
        let acc = 0;
        let maxRemainingKey = -1;

        for (const item of entries) {
          if (acc >= targetOffset) {
            if (typeof store.delete === 'function') {
              store.delete(item.key);
            }
          } else if (acc + item.len > targetOffset) {
            const needed = targetOffset - acc;
            const raw = item.value;
            let sliced;
            if (raw instanceof Uint8Array) {
              sliced = raw.slice(0, needed);
            } else if (raw instanceof ArrayBuffer) {
              sliced = new Uint8Array(raw, 0, needed);
            } else if (ArrayBuffer.isView(raw)) {
              sliced = new Uint8Array(raw.buffer, raw.byteOffset, needed);
            } else if (raw && typeof raw.slice === 'function') {
              sliced = raw.slice(0, needed);
            } else {
              sliced = raw;
            }
            if (typeof store.put === 'function') {
              store.put(sliced, item.key);
            }
            if (typeof item.key === 'number' && item.key > maxRemainingKey) {
              maxRemainingKey = item.key;
            }
            acc = targetOffset;
          } else {
            acc += item.len;
            if (typeof item.key === 'number' && item.key > maxRemainingKey) {
              maxRemainingKey = item.key;
            }
          }
        }

        tx.oncomplete = () => {
          idbChunkIndex = maxRemainingKey >= 0 ? maxRemainingKey + 1 : 0;
          resolve();
        };
        tx.onerror = (e) => reject(e.target ? e.target.error : e);
      } catch (err) {
        reject(err);
      }
    });
  } else {
    let maxKey = -1;
    for (const item of entries) {
      if (typeof item.key === 'number' && item.key > maxKey) {
        maxKey = item.key;
      }
    }
    idbChunkIndex = maxKey >= 0 ? maxKey + 1 : entries.length;
  }

  return targetOffset;
}

async function saveFSAHandleIDB(handle) {
  if (!handle || typeof indexedDB === 'undefined' || !indexedDB) return;
  try {
    if (!idb) await initIDB();
    await new Promise((resolve) => {
      try {
        const tx = idb.transaction(IDB_HANDLES_STORE, 'readwrite');
        const store = tx.objectStore(IDB_HANDLES_STORE);
        if (typeof store.put !== 'function') {
          resolve();
          return;
        }
        store.put(handle, FSA_HANDLE_KEY);
        tx.oncomplete = () => resolve();
        tx.onerror = () => resolve();
      } catch (_) {
        resolve();
      }
    });
  } catch (_) {}
}

async function loadFSAHandleIDB() {
  if (typeof indexedDB === 'undefined' || !indexedDB) return null;
  try {
    if (!idb) await initIDB();
    return await new Promise((resolve) => {
      try {
        const tx = idb.transaction(IDB_HANDLES_STORE, 'readonly');
        const store = tx.objectStore(IDB_HANDLES_STORE);
        if (typeof store.get !== 'function') {
          resolve(null);
          return;
        }
        const req = store.get(FSA_HANDLE_KEY);
        req.onsuccess = (e) => resolve(e.target ? e.target.result || null : null);
        req.onerror = () => resolve(null);
      } catch (_) {
        resolve(null);
      }
    });
  } catch (_) {
    return null;
  }
}

async function clearFSAHandleIDB() {
  if (typeof indexedDB === 'undefined' || !indexedDB) return;
  try {
    if (!idb) await initIDB();
    await new Promise((resolve) => {
      try {
        const tx = idb.transaction(IDB_HANDLES_STORE, 'readwrite');
        const store = tx.objectStore(IDB_HANDLES_STORE);
        if (typeof store.delete === 'function') {
          store.delete(FSA_HANDLE_KEY);
        } else if (typeof store.clear === 'function') {
          store.clear();
        } else {
          resolve();
          return;
        }
        tx.oncomplete = () => resolve();
        tx.onerror = () => resolve();
      } catch (_) {
        resolve();
      }
    });
  } catch (_) {}
}

function canUseSaveFilePicker() {
  if (typeof window === 'undefined' || typeof window.showSaveFilePicker !== 'function') {
    return false;
  }
  const nav = getNav();
  const isWebdriver = !!(nav && nav.webdriver);
  if (!isWebdriver) return true;
  // Allow explicitly mocked/instrumented showSaveFilePicker in automated tests while skipping native OS dialog under webdriver
  try {
    const fnStr = Function.prototype.toString.call(window.showSaveFilePicker);
    return !fnStr.includes('[native code]');
  } catch (_) {
    return false;
  }
}

// ── Unified Storage Sink Controller ───────────────────────────────────────────
class TransferStorageSink {
  constructor(fileMeta, transport = 'http') {
    this.fileMeta = fileMeta;
    this.transport = transport; // 'http' | 'webrtc'
    this.backend = null;        // 'fsa' | 'opfs' | 'sw' | 'idb' | 'ram'
    this.opfsFileName = null;
    this.diskFileHandle = null;
    this.diskWritableStream = null;
    this.swPipePort = null;
    this.initialOffset = 0;
    this.persistedBytes = 0;
    this.completed = false;
    this.aborted = false;
    this.cancelled = false;
    this.cancelHandler = null;
    this._portMessageHandler = null;
  }

  setCancelHandler(fn) {
    this.cancelHandler = typeof fn === 'function' ? fn : null;
  }

  _syncGlobals() {
    diskFileHandle = this.diskFileHandle;
    diskWritableStream = this.diskWritableStream;
    useOPFS = this.backend === 'opfs';
    useIndexedDB = this.backend === 'idb';
    initialOffset = this.initialOffset;
    receivedBytes = this.persistedBytes;
    lastSavedOffset = this.initialOffset;
    if (this.backend === 'opfs' && this.opfsFileName) {
      activeOpfsFileName = this.opfsFileName;
    }
  }

  _resetOffsetState() {
    this.initialOffset = 0;
    this.persistedBytes = 0;
    initialOffset = 0;
    receivedBytes = 0;
    lastSavedOffset = 0;
    clearResumeCheckpoint();
  }

  async _tryInitFSA(requestedOffset, preferStoredHandle) {
    if (isPhotoBundle(this.fileMeta)) return false;
    let handle = null;
    let fromStored = false;

    if (requestedOffset > 0 && preferStoredHandle) {
      const stored = await loadFSAHandleIDB();
      if (stored && typeof stored.createWritable === 'function') {
        let granted = true;
        try {
          if (typeof stored.queryPermission === 'function') {
            let perm = await stored.queryPermission({ mode: 'readwrite' });
            if (perm !== 'granted' && typeof stored.requestPermission === 'function') {
              perm = await stored.requestPermission({ mode: 'readwrite' });
            }
            granted = perm === 'granted';
          }
        } catch (_) {
          granted = false;
        }
        if (granted) {
          handle = stored;
          fromStored = true;
        } else {
          await clearFSAHandleIDB();
        }
      }
    }

    if (!handle) {
      if (!canUseSaveFilePicker()) return false;
      try {
        handle = await window.showSaveFilePicker({
          suggestedName: this.fileMeta.name,
        });
      } catch (pickerErr) {
        console.warn("Direct-to-disk picker cancelled/failed, falling back to OPFS, SW, IndexedDB, or RAM:", pickerErr);
        return false;
      }
    }

    if (!handle || typeof handle.createWritable !== 'function') {
      return false;
    }

    try {
      let effectiveOffset = requestedOffset > 0 ? requestedOffset : 0;
      let existingSize = null;

      if (typeof handle.getFile === 'function') {
        try {
          const existingFile = await handle.getFile();
          if (existingFile && typeof existingFile.size === 'number') {
            existingSize = existingFile.size;
          }
        } catch (_) {
          existingSize = null;
        }
      }

      if (effectiveOffset > 0) {
        if (existingSize !== null) {
          if (existingSize < effectiveOffset) {
            effectiveOffset = 0;
          }
        } else if (!fromStored) {
          effectiveOffset = 0;
        }
      }

      let writable;
      if (effectiveOffset > 0) {
        writable = await handle.createWritable({ keepExistingData: true });
        if (existingSize !== null && existingSize > effectiveOffset && typeof writable.truncate === 'function') {
          await writable.truncate(effectiveOffset);
        }
        if (typeof writable.seek === 'function') {
          await writable.seek(effectiveOffset);
        }
      } else {
        if (requestedOffset > 0) {
          clearResumeCheckpoint();
        }
        writable = await handle.createWritable({ keepExistingData: false });
        if (typeof writable.truncate === 'function') {
          await writable.truncate(0);
        }
      }

      await saveFSAHandleIDB(handle);
      this.backend = 'fsa';
      this.diskFileHandle = handle;
      this.diskWritableStream = writable;
      this.initialOffset = effectiveOffset;
      this.persistedBytes = effectiveOffset;
      return true;
    } catch (err) {
      console.warn("FSA writable initialization failed:", err);
      await clearFSAHandleIDB();
      return false;
    }
  }

  async _tryInitOPFS(requestedOffset, resumeOpfsName) {
    const nav = getNav();
    const opfsSupported = !!(nav && nav.storage && typeof nav.storage.getDirectory === 'function');
    if (!opfsSupported) return false;

    try {
      const root = await nav.storage.getDirectory();
      if (!root || typeof root.getFileHandle !== 'function') return false;

      let effectiveOffset = requestedOffset > 0 ? requestedOffset : 0;

      if (typeof nav.storage.estimate === 'function') {
        const estimate = await nav.storage.estimate();
        const remainingNeeded = Math.max(0, (this.fileMeta.size || 0) - effectiveOffset);
        if (estimate && estimate.quota && remainingNeeded > (estimate.quota - (estimate.usage || 0))) {
          throw new Error("Device disk is full");
        }
      }

      let handle = null;
      let opfsName = null;

      if (effectiveOffset > 0 && resumeOpfsName) {
        try {
          handle = await root.getFileHandle(resumeOpfsName, { create: false });
          opfsName = handle.name || resumeOpfsName;
          if (typeof handle.getFile === 'function') {
            const existingFile = await handle.getFile();
            if (!existingFile || typeof existingFile.size !== 'number' || existingFile.size < effectiveOffset) {
              effectiveOffset = 0;
            }
          }
        } catch (_) {
          // Missing OPFS resume file — clean stale state and create fresh temp file at offset 0
          effectiveOffset = 0;
          handle = null;
        }
      } else if (effectiveOffset > 0 && !resumeOpfsName) {
        effectiveOffset = 0;
      }

      if (!handle) {
        if (requestedOffset > 0) {
          clearResumeCheckpoint();
        }
        opfsName = `beam_temp_${Date.now()}_${Math.random().toString(36).substring(2)}`;
        handle = await root.getFileHandle(opfsName, { create: true });
        opfsName = handle.name || opfsName;
      } else if (effectiveOffset === 0 && requestedOffset > 0) {
        clearResumeCheckpoint();
      }

      const writer = await createOPFSWriter(handle, effectiveOffset);
      if (writer && typeof writer.effectiveOffset === 'number') {
        effectiveOffset = writer.effectiveOffset;
      }

      this.backend = 'opfs';
      this.opfsFileName = handle.name || opfsName;
      this.diskFileHandle = handle;
      this.diskWritableStream = writer;
      this.initialOffset = effectiveOffset;
      this.persistedBytes = effectiveOffset;
      activeOpfsFileName = this.opfsFileName;
      return true;
    } catch (err) {
      if (err && err.message === "Device disk is full") {
        throw err;
      }
      console.error("OPFS init failed:", err);
      return false;
    }
  }

  async _tryInitSW() {
    if (isPhotoBundle(this.fileMeta)) return false;
    const nav = getNav();
    const swSupported = !!(nav && ('serviceWorker' in nav) && nav.serviceWorker);
    if (!swSupported) return false;

    const port = await getSWPipe(this.fileMeta);
    if (!port) return false;

    this._resetOffsetState();
    this.backend = 'sw';
    this.swPipePort = port;
    this._attachSWCancelListener(port);
    return true;
  }

  _attachSWCancelListener(port) {
    if (!port) return;
    const onMessage = (e) => {
      if (e && e.data && e.data.type === 'CANCEL') {
        if (this.cancelled) return;
        this.cancelled = true;
        this.aborted = true;
        if (this.cancelHandler) {
          try { this.cancelHandler(new Error('Download cancelled by user')); } catch (_) {}
        }
      }
    };
    this._portMessageHandler = onMessage;
    if (typeof port.addEventListener === 'function') {
      port.addEventListener('message', onMessage);
      if (typeof port.start === 'function') {
        try { port.start(); } catch (_) {}
      }
    } else {
      port.onmessage = onMessage;
    }
  }

  _detachSWCancelListener() {
    if (!this.swPipePort || !this._portMessageHandler) return;
    try {
      if (typeof this.swPipePort.removeEventListener === 'function') {
        this.swPipePort.removeEventListener('message', this._portMessageHandler);
      } else if (this.swPipePort.onmessage === this._portMessageHandler) {
        this.swPipePort.onmessage = null;
      }
    } catch (_) {}
    this._portMessageHandler = null;
  }

  async _tryInitIDB(requestedOffset) {
    if (typeof indexedDB === 'undefined' || !indexedDB || typeof indexedDB.open !== 'function') {
      return false;
    }
    try {
      await initIDB();
      let effectiveOffset = 0;
      if (requestedOffset > 0) {
        effectiveOffset = await verifyAndPrepareIDB(requestedOffset);
      } else {
        await clearIDB();
      }
      receivedChunks = [];
      this.backend = 'idb';
      this.initialOffset = effectiveOffset;
      this.persistedBytes = effectiveOffset;
      return true;
    } catch (err) {
      console.warn("IndexedDB initialization failed, falling back to RAM:", err);
      idb = null;
      return false;
    }
  }

  _initRAM(requestedOffset) {
    let effectiveOffset = 0;
    const totalRamBytes = sumChunkBytes(receivedChunks);
    if (requestedOffset > 0 && totalRamBytes >= requestedOffset) {
      receivedChunks = trimRamChunksToOffset(receivedChunks, requestedOffset);
      effectiveOffset = requestedOffset;
    } else {
      receivedChunks = [];
      clearResumeCheckpoint();
      effectiveOffset = 0;
    }
    this.backend = 'ram';
    this.initialOffset = effectiveOffset;
    this.persistedBytes = effectiveOffset;
    return true;
  }

  async init() {
    const resumeRec = readResumeRecord();
    const matchesCurrentFile = !!(
      resumeRec &&
      this.fileMeta &&
      resumeRec.name === this.fileMeta.name &&
      resumeRec.size === this.fileMeta.size
    );
    const resumeBackend = matchesCurrentFile ? (resumeRec.backend || (resumeRec.opfsFileName ? 'opfs' : null)) : null;
    const resumeOpfsName = matchesCurrentFile ? (resumeRec.opfsFileName || null) : null;
    let requestedOffset = initialOffset > 0 ? initialOffset : 0;

    let triedFSA = false;
    let triedOPFS = false;
    let triedIDB = false;

    // 1. Attempt to resume the exact backend recorded in beam_resume first so valid persisted bytes are reused
    if (requestedOffset > 0 && resumeBackend) {
      if (resumeBackend === 'fsa') {
        triedFSA = true;
        const ok = await this._tryInitFSA(requestedOffset, true);
        if (!ok) {
          await clearFSAHandleIDB();
          requestedOffset = 0;
          clearResumeCheckpoint();
        }
      } else if (resumeBackend === 'opfs') {
        triedOPFS = true;
        const ok = await this._tryInitOPFS(requestedOffset, resumeOpfsName);
        if (!ok) {
          await cleanupOPFSFiles(resumeOpfsName);
          requestedOffset = 0;
          clearResumeCheckpoint();
        }
      } else if (resumeBackend === 'idb') {
        triedIDB = true;
        const ok = await this._tryInitIDB(requestedOffset);
        if (!ok) {
          requestedOffset = 0;
          clearResumeCheckpoint();
        }
      } else if (resumeBackend === 'ram') {
        if (sumChunkBytes(receivedChunks) >= requestedOffset) {
          this._initRAM(requestedOffset);
        } else {
          receivedChunks = [];
          requestedOffset = 0;
          clearResumeCheckpoint();
        }
      } else {
        requestedOffset = 0;
        clearResumeCheckpoint();
      }
    }

    // 2. Standard backend cascade if not yet initialized
    if (!this.backend && !triedFSA) {
      await this._tryInitFSA(requestedOffset, requestedOffset > 0 && !resumeBackend);
    }
    if (!this.backend && !triedOPFS) {
      await this._tryInitOPFS(requestedOffset, !resumeBackend ? resumeOpfsName : null);
    }
    if (!this.backend) {
      await this._tryInitSW();
    }
    if (!this.backend && !triedIDB) {
      await this._tryInitIDB(!resumeBackend ? requestedOffset : 0);
    }
    if (!this.backend) {
      this._initRAM(!resumeBackend ? requestedOffset : 0);
    }

    if (this.backend === 'ram') {
      showStorageWarning("This browser cannot stream to disk here. Large files may fail because they are kept in memory.");
    }

    activeStorageSink = this;
    this._syncGlobals();
    return this;
  }

  async write(chunk) {
    if (this.cancelled) {
      throw new Error('Download cancelled by user');
    }
    const bytes = chunk instanceof Uint8Array
      ? chunk
      : (chunk instanceof ArrayBuffer ? new Uint8Array(chunk) : (ArrayBuffer.isView(chunk) ? new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength) : new Uint8Array(chunk)));

    if (this.backend === 'fsa' || this.backend === 'opfs') {
      await this.diskWritableStream.write(bytes);
    } else if (this.backend === 'sw') {
      this.swPipePort.postMessage(bytes);
    } else if (this.backend === 'idb') {
      await storeChunkIDB(bytes);
    } else {
      receivedChunks.push(bytes);
    }

    this.persistedBytes += bytes.byteLength;
    receivedBytes = this.persistedBytes;
    maybeSaveProgress();
  }

  getModeDescription() {
    let storage;
    switch (this.backend) {
      case 'fsa':  storage = 'Direct Disk'; break;
      case 'opfs': storage = 'OPFS'; break;
      case 'sw':   storage = 'SW Pipe'; break;
      case 'idb':  storage = 'IndexedDB'; break;
      default:     storage = 'RAM Blob'; break;
    }
    if (this.transport === 'webrtc') {
      return `Direct WebRTC (${storage})`;
    }
    return httpModeDesc(storage);
  }

  abort(reason = 'Transfer aborted') {
    if (this.backend === 'sw' && this.swPipePort && !this.aborted && !this.completed) {
      this.aborted = true;
      this._detachSWCancelListener();
      try {
        this.swPipePort.postMessage({ type: 'ABORT', reason: String(reason) });
      } catch (_) {}
      try {
        if (typeof this.swPipePort.close === 'function') {
          this.swPipePort.close();
        }
      } catch (_) {}
    }
  }

  async cleanupAbortedInit() {
    this.abort('Transfer aborted by user');
    clearResumeCheckpoint();
    if (this.diskWritableStream) {
      try { await this.diskWritableStream.close(); } catch (_) {}
      this.diskWritableStream = null;
      diskWritableStream = null;
    }
    if (this.backend === 'fsa') {
      await clearFSAHandleIDB();
    } else if (this.backend === 'opfs') {
      await cleanupOPFSFiles(this.opfsFileName || (this.diskFileHandle && this.diskFileHandle.name));
    } else if (this.backend === 'idb') {
      await clearIDB().catch(() => {});
    } else if (this.backend === 'ram') {
      receivedChunks = [];
    }
    this.diskFileHandle = null;
    diskFileHandle = null;
    if (activeStorageSink === this) {
      activeStorageSink = null;
    }
    this._resetOffsetState();
  }

  async _computeDigest(hasher, fallbackBlob = null) {
    if (hasher) return hasher.hexDigest();
    if (fallbackBlob) {
      try {
        return await sha256OfBlob(fallbackBlob);
      } catch (err) {
        console.warn('Could not hash the finished file to check it:', err);
        return null;
      }
    }
    if ((this.backend === 'opfs' || this.backend === 'fsa') && this.diskFileHandle && typeof this.diskFileHandle.getFile === 'function') {
      try {
        return await sha256OfBlob(await this.diskFileHandle.getFile());
      } catch (err) {
        console.warn('Could not re-read the finished file to check it:', err);
      }
    }
    return null;
  }

  async complete({ hasher = null, senderDigest = null } = {}) {
    let integrity = 'unchecked';

    if (this.backend === 'fsa') {
      if (this.diskWritableStream) {
        await this.diskWritableStream.close();
        this.diskWritableStream = null;
        diskWritableStream = null;
      }
      integrity = compareDigests(senderDigest, await this._computeDigest(hasher));
      this.completed = true;
      clearResumeCheckpoint();
      await clearFSAHandleIDB();
      this.diskFileHandle = null;
      diskFileHandle = null;
    } else if (this.backend === 'opfs') {
      if (this.diskWritableStream) {
        await this.diskWritableStream.close();
        this.diskWritableStream = null;
        diskWritableStream = null;
      }
      const targetName = this.opfsFileName || (this.diskFileHandle && this.diskFileHandle.name);
      const file = await this.diskFileHandle.getFile();
      integrity = compareDigests(senderDigest, await this._computeDigest(hasher, file));
      this.completed = true;
      clearResumeCheckpoint();
      if (isPhotoBundle(this.fileMeta)) {
        // The photos are slices of this file: keep it while the page is open.
        await showPhotoBundle(file);
        this.diskFileHandle = null;
        diskFileHandle = null;
        this.opfsFileName = null;
        useOPFS = false;
        activeOpfsFileName = targetName;
        await cleanupOPFSFiles(null, targetName);
        scheduleOPFSTempCleanup(targetName, this.fileMeta.size, { onlyWhenLeaving: true });
      } else {
        triggerSave(file, this.fileMeta.name);
        this.diskFileHandle = null;
        diskFileHandle = null;
        this.opfsFileName = null;
        useOPFS = false;

        if (typeof window !== 'undefined' && window.__BEAM_TEST_ENV__) {
          await cleanupOPFSFiles(targetName);
        } else {
          // Keep activeOpfsFileName tracked until scheduled post-save cleanup runs (or pagehide/resetState cleans it)
          activeOpfsFileName = targetName;
          // Clean any other orphaned beam_temp* entries immediately without deleting targetName mid-download
          await cleanupOPFSFiles(null, targetName);
          scheduleOPFSTempCleanup(targetName, this.fileMeta.size);
        }
      }
    } else if (this.backend === 'sw') {
      try {
        integrity = compareDigests(senderDigest, await this._computeDigest(hasher));
      } catch (err) {
        this.abort(err.message);
        throw err;
      }
      this.completed = true;
      clearResumeCheckpoint();
      this._detachSWCancelListener();
      if (this.swPipePort) {
        this.swPipePort.postMessage('EOF');
        if (typeof this.swPipePort.unref === 'function') {
          try { this.swPipePort.unref(); } catch (_) {}
        }
      }
    } else if (this.backend === 'idb') {
      const finalBlob = await getAllChunksIDB(this.fileMeta.mime);
      await clearIDB();
      integrity = compareDigests(senderDigest, await this._computeDigest(hasher, finalBlob));
      this.completed = true;
      clearResumeCheckpoint();
      if (isPhotoBundle(this.fileMeta)) {
        await showPhotoBundle(finalBlob);
      } else {
        triggerSave(finalBlob, this.fileMeta.name);
      }
    } else {
      const finalBlob = new Blob(receivedChunks, { type: this.fileMeta.mime });
      receivedChunks = [];
      integrity = compareDigests(senderDigest, await this._computeDigest(hasher, finalBlob));
      this.completed = true;
      clearResumeCheckpoint();
      if (isPhotoBundle(this.fileMeta)) {
        await showPhotoBundle(finalBlob);
      } else {
        triggerSave(finalBlob, this.fileMeta.name);
      }
    }

    initialOffset = 0;
    lastSavedOffset = 0;
    if (activeStorageSink === this) {
      activeStorageSink = null;
    }
    return integrity;
  }

  async handleError(err) {
    const reason = (err && err.message) ? err.message : String(err || 'Transfer failed');
    const isClientRefusal = !!(err && typeof err.httpStatus === 'number' && err.httpStatus >= 400 && err.httpStatus < 500 && err.httpStatus !== 408 && err.httpStatus !== 429);
    const isDecryptionOrIntegrity = (typeof IntegrityError === 'function' && err instanceof IntegrityError) ||
      (err && (err.name === 'OperationError' || /decrypt/i.test(reason)));
    const unrecoverable = isQuotaError(err) || this.cancelled || isClientRefusal || isDecryptionOrIntegrity;

    if (this.backend === 'sw') {
      if (this.cancelled) {
        this._detachSWCancelListener();
        try {
          if (this.swPipePort && typeof this.swPipePort.close === 'function') {
            this.swPipePort.close();
          }
        } catch (_) {}
      } else {
        this.abort(reason);
      }
      this._resetOffsetState();
      if (activeStorageSink === this) activeStorageSink = null;
      return;
    }

    if (this.diskWritableStream) {
      try {
        await this.diskWritableStream.close();
      } catch (_) {}
      this.diskWritableStream = null;
      diskWritableStream = null;
    }

    if (unrecoverable) {
      clearResumeCheckpoint();
      initialOffset = 0;
      lastSavedOffset = 0;
      if (this.backend === 'fsa') {
        await clearFSAHandleIDB();
      } else if (this.backend === 'opfs') {
        await cleanupOPFSFiles(this.opfsFileName || (this.diskFileHandle && this.diskFileHandle.name));
      } else if (this.backend === 'idb') {
        await clearIDB().catch(() => {});
      } else if (this.backend === 'ram') {
        receivedChunks = [];
      }
      this.diskFileHandle = null;
      diskFileHandle = null;
      if (activeStorageSink === this) activeStorageSink = null;
      return;
    }

    // Recoverable error: verify & checkpoint persisted bytes so Retry / reload resumes cleanly
    let verifiedOffset = this.persistedBytes;
    if ((this.backend === 'opfs' || this.backend === 'fsa') && this.diskFileHandle && typeof this.diskFileHandle.getFile === 'function') {
      try {
        const f = await this.diskFileHandle.getFile();
        if (f && typeof f.size === 'number') {
          verifiedOffset = Math.min(verifiedOffset, f.size);
        }
      } catch (_) {}
    }

    if (verifiedOffset > 0 && this.fileMeta && this.fileMeta.size > 0 && verifiedOffset < this.fileMeta.size) {
      writeResumeCheckpoint(
        verifiedOffset,
        this.backend,
        this.backend === 'opfs' ? (this.opfsFileName || (this.diskFileHandle && this.diskFileHandle.name)) : null
      );
    } else if (verifiedOffset === 0) {
      clearResumeCheckpoint();
      if (this.backend === 'opfs') {
        await cleanupOPFSFiles(this.opfsFileName || (this.diskFileHandle && this.diskFileHandle.name));
      }
    }

    if (activeStorageSink === this) {
      activeStorageSink = null;
    }
  }
}

// ── State machine ─────────────────────────────────────────────────────────────
const STATES = ['receive-home', 'loading', 'ready', 'webrtc', 'downloading', 'livepipe', 'done', 'error', 'send-home', 'send-ready', 'send-sharing'];

function setState(name) {
  if (name === 'downloading') {
    acquireTransferWakeLock();
  } else {
    releaseTransferWakeLock();
  }
  STATES.forEach((s) => {
    const el = document.getElementById(`state-${s}`);
    if (el) el.classList.toggle('hidden', s !== name);
  });
  // Re-trigger entry animation
  const el = document.getElementById(`state-${name}`);
  if (el) { el.style.animation = 'none'; void el.offsetWidth; el.style.animation = ''; }
}

// ── Keeping a transfer alive on phones ─────────────────────────────────────
// A phone that locks its screen pauses the page, and with it any download the
// page runs itself. While a transfer runs, ask the browser to keep the screen
// on (released when the transfer ends), and when the page comes back to the
// front, retry a dropped connection at once instead of waiting out the backoff.
const DOWNLOAD_MAX_ATTEMPTS = 6;
const DOWNLOAD_STALL_MS = 20000;
let transferWakeLock = null;
let wakeLockWanted = false;
let retryWaiters = [];

class DownloadInterruptedError extends Error {}

// WebRTCFailoverError: the direct channel died or stalled after the transfer
// had started; the caller carries on over HTTP/relay from the bytes saved.
class WebRTCFailoverError extends Error {}

// RelayReceiverReconnectedError: the relay answered 409 because the receiver
// asked for the file again. The sender polls for that request and starts over
// from the offset it names.
class RelayReceiverReconnectedError extends Error {}
const SENDER_MAX_RESTARTS = 10;
// No data on an open channel for this long (page visible) means it is stuck.
const WEBRTC_STALL_MS = 8000;

// responseContinuesAt tells whether a response to a ranged request starts at
// offset: 206 for a plain range, or 200 with X-Beam-Range-Start for an
// encrypted relay stream (whose frames are longer than the plaintext range).
function responseContinuesAt(res, offset) {
  if (res.status === 206) return true;
  const start = res.headers && typeof res.headers.get === 'function' ? res.headers.get('X-Beam-Range-Start') : null;
  return res.status === 200 && start !== null && Number(start) === offset;
}

function downloadHTTPError(status) {
  const err = new Error(`HTTP ${status}`);
  err.httpStatus = status;
  return err;
}

// isResumableDownloadError tells a dropped or stalled connection, which a
// ranged request can continue, from errors that a retry cannot fix.
function isResumableDownloadError(err) {
  if (!err) return false;
  if (err instanceof DownloadInterruptedError) return true;
  if (err.httpStatus) return [408, 429, 500, 502, 503, 504].includes(err.httpStatus);
  if (err.name === 'AbortError') return true;
  if (err.name === 'TypeError') return true; // fetch network failure
  const msg = String(err.message || '');
  return /network|Failed to fetch|Load failed|ERR_|connection/i.test(msg) && !/Quota|disk is full|decrypt/i.test(msg);
}

async function acquireTransferWakeLock() {
  wakeLockWanted = true;
  if (transferWakeLock || typeof navigator === 'undefined' || !navigator.wakeLock || typeof navigator.wakeLock.request !== 'function') return;
  if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
  try {
    const lock = await navigator.wakeLock.request('screen');
    if (!wakeLockWanted) {
      lock.release().catch(() => {});
      return;
    }
    transferWakeLock = lock;
    if (typeof lock.addEventListener === 'function') {
      lock.addEventListener('release', () => {
        if (transferWakeLock === lock) transferWakeLock = null;
      });
    }
  } catch (_) {
    // Not allowed here (battery saver, no user gesture yet): the hint on screen still applies.
  }
}

function releaseTransferWakeLock() {
  wakeLockWanted = false;
  const lock = transferWakeLock;
  transferWakeLock = null;
  if (lock) Promise.resolve(lock.release()).catch(() => {});
}

function wakeRetryWaiters() {
  const waiters = retryWaiters;
  retryWaiters = [];
  waiters.forEach((resolve) => resolve());
}

function waitBeforeRetry(ms) {
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      retryWaiters = retryWaiters.filter((r) => r !== done);
      resolve();
    }, ms);
    const done = () => {
      clearTimeout(timer);
      resolve();
    };
    retryWaiters.push(done);
  });
}

function setDownloadNotice(text) {
  const el = typeof document !== 'undefined' ? document.getElementById('download-notice') : null;
  if (!el) return;
  el.textContent = text;
  el.classList.toggle('hidden', !text);
}

if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') {
      if (wakeLockWanted) acquireTransferWakeLock();
      wakeRetryWaiters();
    }
  });
}
if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
  window.addEventListener('online', wakeRetryWaiters);
}

function setLoadingSub(text) {
  const el = document.getElementById('loading-sub');
  if (el) el.textContent = text;
}

function setWebRTCSub(text) {
  const el = document.getElementById('webrtc-sub');
  if (el) el.textContent = text;
}

function markStep(id, done = true) {
  const el = document.getElementById(id);
  if (!el) return;
  el.classList.toggle('step-done', done);
  el.classList.toggle('step-active', !done);
}

function setMode(mode, label) {
  transferMode = mode;
  const dot   = document.getElementById('mode-dot');
  const lbl   = document.getElementById('mode-label');
  const foot  = document.getElementById('transfer-mode-footer');
  if (dot)  dot.className  = `mode-dot mode-${mode}`;
  if (lbl)  lbl.textContent = label;
  if (foot) foot.textContent = label;
}

// ── Service Worker Pipe ───────────────────────────────────────────────────────
async function getSWPipe(fileMeta) {
  const nav = getNav();
  if (!nav) return null;

  // Service Worker pipe synthetic iframe downloads do not trigger browser downloads in Firefox
  const isFirefox = !!(nav.userAgent && nav.userAgent.includes('Firefox'));
  if (isFirefox) return null;

  if (!('serviceWorker' in nav) || !nav.serviceWorker) return null;

  // WebKit (Safari / Mobile Safari) does not reliably route iframe navigations through SW fetch handlers
  const isWebKit = !!(nav.userAgent && /AppleWebKit/i.test(nav.userAgent) && !/Chrome|Chromium|Edg|Firefox|jsdom/i.test(nav.userAgent));
  if (isWebKit) {
    console.warn("Service Worker iframe pipe not supported in WebKit; bypassing SW pipe.");
    return null;
  }

  try {
    const swReady = nav.serviceWorker.ready;
    const timeout = new Promise((_, reject) => {
      const t = setTimeout(() => reject(new Error('SW ready timeout')), 10000);
      if (t && typeof t.unref === 'function') t.unref();
    });
    const reg = await Promise.race([swReady, timeout]);
    if (!reg || !reg.active) return null;

    if (!nav.serviceWorker.controller) {
      await new Promise((resolve) => {
        if (nav.serviceWorker.controller) {
          resolve();
          return;
        }
        let timer;
        const onControllerChange = () => {
          clearTimeout(timer);
          nav.serviceWorker.removeEventListener('controllerchange', onControllerChange);
          resolve();
        };
        nav.serviceWorker.addEventListener('controllerchange', onControllerChange);
        timer = setTimeout(() => {
          nav.serviceWorker.removeEventListener('controllerchange', onControllerChange);
          resolve();
        }, 1500);
        if (timer && typeof timer.unref === 'function') timer.unref();
      });
    }

    const sw = nav.serviceWorker.controller;
    if (!sw) {
      console.warn("Page is not controlled by a Service Worker, falling back to storage/RAM");
      return null;
    }

    // Stateless SW pipe always streams full 0..size to match Content-Length
    initialOffset = 0;
    receivedBytes = 0;
    lastSavedOffset = 0;
    clearResumeCheckpoint();

    const swUrl = `/sw-download-pipe/${Math.random().toString(36).substring(2)}`;
    const channel = new MessageChannel();
    const port = channel.port1;

    const readyPromise = new Promise((resolve, reject) => {
      const readyTimeout = setTimeout(() => {
        cleanup();
        reject(new Error('SW confirmation timeout'));
      }, 10000);
      if (readyTimeout && typeof readyTimeout.unref === 'function') readyTimeout.unref();

      function onMessage(e) {
        if (e.data && (e.data.type === 'READY' || e.data.type === 'PORT_READY' || e.data.type === 'INIT_PORT_ACK')) {
          cleanup();
          resolve();
        }
      }

      function cleanup() {
        clearTimeout(readyTimeout);
        port.removeEventListener('message', onMessage);
      }

      port.addEventListener('message', onMessage);
      port.start();
    });

    sw.postMessage({
      type: 'INIT_PORT',
      url: swUrl,
      filename: fileMeta.name,
      size: fileMeta.size,
      mime: fileMeta.mime
    }, [channel.port2]);

    await readyPromise;

    const iframe = document.createElement('iframe');
    iframe.hidden = true;
    document.body.appendChild(iframe);
    iframe.src = apiPath(swUrl, '');

    const iframeTimer = setTimeout(() => {
      try { iframe.remove(); } catch (_) {}
    }, 10000);
    if (iframeTimer && typeof iframeTimer.unref === 'function') iframeTimer.unref();

    return port;
  } catch (err) {
    console.warn("Failed to get SW pipe, falling back to storage/RAM:", err);
    return null;
  }
}

const RAM_WARNING_THRESHOLD = 500 * 1024 * 1024; // 500 MB

function checkRamWarning(size, sinkType) {
  return new Promise((resolve) => {
    if (!size || size <= RAM_WARNING_THRESHOLD || size === -1) {
      resolve(true);
      return;
    }

    let effectiveSink = sinkType;
    if (effectiveSink && typeof effectiveSink === 'object') {
      effectiveSink = effectiveSink.backend || effectiveSink.type;
    }
    if (effectiveSink === undefined && activeStorageSink) {
      effectiveSink = activeStorageSink.backend;
    }

    if (effectiveSink && effectiveSink !== 'ram') {
      resolve(true);
      return;
    }
    
    const modal = document.getElementById('ram-warning-modal');
    if (!modal) {
      resolve(true);
      return;
    }
    
    modal.classList.remove('hidden');
    
    const abortBtn = document.getElementById('btn-ram-abort');
    const proceedBtn = document.getElementById('btn-ram-proceed');
    if (!abortBtn || !proceedBtn) {
      modal.classList.add('hidden');
      resolve(true);
      return;
    }
    
    const cleanup = () => {
      modal.classList.add('hidden');
      abortBtn.removeEventListener('click', onAbort);
      proceedBtn.removeEventListener('click', onProceed);
    };
    
    const onAbort = () => { cleanup(); resolve(false); };
    const onProceed = () => { cleanup(); resolve(true); };
    
    abortBtn.addEventListener('click', onAbort);
    proceedBtn.addEventListener('click', onProceed);
  });
}

// ── QR Scanning ───────────────────────────────────────────────────────────────
let qrStream = null;
let qrScanFrame = null;
let barcodeDetector = null;

async function startQRScanner() {
  const modal = document.getElementById('qr-scan-modal');
  const video = document.getElementById('qr-video');
  const errorDiv = document.getElementById('qr-scan-error');

  if (!modal || !video || !errorDiv) return;

  modal.classList.remove('hidden');
  errorDiv.classList.add('hidden');

  if (!('BarcodeDetector' in window)) {
    errorDiv.textContent = "QR scanning is not supported by your browser.";
    errorDiv.classList.remove('hidden');
    return;
  }

  if (!barcodeDetector) {
    try {
        barcodeDetector = new window.BarcodeDetector({ formats: ['qr_code'] });
    } catch(err) {
        errorDiv.textContent = "QR scanning is not supported by your browser.";
        errorDiv.classList.remove('hidden');
        return;
    }
  }

  try {
    qrStream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' } });
    video.srcObject = qrStream;

    video.onloadedmetadata = () => {
      video.play();
      scanQRCode();
    };
  } catch (err) {
    console.error("Camera error:", err);
    errorDiv.textContent = "Camera access denied or unavailable.";
    errorDiv.classList.remove('hidden');
  }
}

function stopQRScanner() {
  const modal = document.getElementById('qr-scan-modal');
  if (modal) modal.classList.add('hidden');

  if (qrScanFrame) {
    cancelAnimationFrame(qrScanFrame);
    qrScanFrame = null;
  }

  if (qrStream) {
    qrStream.getTracks().forEach(track => track.stop());
    qrStream = null;
  }

  const video = document.getElementById('qr-video');
  if (video) video.srcObject = null;
}

async function scanQRCode() {
  const video = document.getElementById('qr-video');
  if (!video || !qrStream) return;

  try {
    const barcodes = await barcodeDetector.detect(video);
    if (barcodes.length > 0) {
      const url = barcodes[0].rawValue;
      stopQRScanner();
      window.location.href = url;
      return;
    }
  } catch (err) {
    // Ignore frame errors, continue scanning
  }

  qrScanFrame = requestAnimationFrame(scanQRCode);
}

function parseSessionInput(input) {
  if (!input) return null;
  input = input.trim();
  if (!input) return null;

  if (input.startsWith('http://') || input.startsWith('https://')) {
    try {
      return new URL(input).href;
    } catch (e) {
      return null;
    }
  }

  const baseOrigin = (typeof window !== 'undefined' && window.location && window.location.origin) 
    ? window.location.origin 
    : 'https://beamshare.app';

  if (input.startsWith('/') || input.startsWith('?') || input.startsWith('#')) {
    return baseOrigin + (input.startsWith('/') ? input : '/' + input);
  }

  const url = new URL(baseOrigin);
  url.searchParams.set('s', input);
  return url.href;
}

function handleJoinSession(e) {
  if (e && e.preventDefault) e.preventDefault();
  const inputEl = document.getElementById('input-session-code');
  if (!inputEl) return;
  const targetUrl = parseSessionInput(inputEl.value);
  if (targetUrl) {
    window.location.href = targetUrl;
  } else {
    showError("Please enter a valid session ID, transfer link, or passphrase.");
  }
}

function safeFetch(...args) {
  const f = (typeof window !== 'undefined' && window.fetch) ? window.fetch : fetch;
  return f(...args);
}

// ── Bootstrap ─────────────────────────────────────────────────────────────────
function init() {
  const swNav = (typeof window !== 'undefined' && window.navigator) ? window.navigator : (typeof navigator !== 'undefined' ? navigator : null);
  if (swNav && 'serviceWorker' in swNav && swNav.serviceWorker && typeof swNav.serviceWorker.register === 'function') {
    swNav.serviceWorker.register('/sw.js', { scope: '/' }).catch(err => {
      console.warn('Service Worker registration failed:', err);
    });
    const markSwReady = () => {
      document.documentElement.setAttribute('data-sw-ready', 'true');
      if (document.body) {
        document.body.setAttribute('data-sw-ready', 'true');
      }
    };

    if (swNav.serviceWorker.controller) {
      markSwReady();
    } else if (typeof swNav.serviceWorker.addEventListener === 'function') {
      swNav.serviceWorker.addEventListener('controllerchange', markSwReady, { once: true });
    }

    if (swNav.serviceWorker.ready && typeof swNav.serviceWorker.ready.then === 'function') {
      swNav.serviceWorker.ready.then(() => {
        markSwReady();
      }).catch(() => {});
    }
  }

  setState('loading');
  setMode('connecting', 'Connecting…');

  document.getElementById('btn-download')?.addEventListener('click', startHTTPDownload);
  document.getElementById('btn-verify-file')?.addEventListener('click', () => {
    document.getElementById('verify-file-input')?.click();
  });
  document.getElementById('verify-file-input')?.addEventListener('change', (e) => {
    const file = e.target.files && e.target.files[0];
    if (file) verifyPickedFile(file);
    e.target.value = '';
  });
  document.getElementById('btn-upload-trigger')?.addEventListener('click', () => {
    document.getElementById('file-upload-input')?.click();
  });
  document.getElementById('file-upload-input')?.addEventListener('change', handleUploadFile);
  document.getElementById('btn-retry')?.addEventListener('click', () => {
    resetState();
    if (typeof window === 'undefined' || !window.__BEAM_TEST_ENV__) {
      setTimeout(bootstrap, 400);
    }
  });
  document.getElementById('btn-again')?.addEventListener('click', () => {
    window.location.href = window.location.pathname; // strip query params to go to receive-home
  });

  document.getElementById('btn-scan-qr')?.addEventListener('click', startQRScanner);
  document.getElementById('btn-qr-cancel')?.addEventListener('click', stopQRScanner);
  document.getElementById('form-join-session')?.addEventListener('submit', handleJoinSession);

  document.getElementById('btn-copy-share-url')?.addEventListener('click', () => {
    if (currentShareURL) {
      navigator.clipboard.writeText(currentShareURL);
      const btn = document.getElementById('btn-copy-share-url');
      const old = btn.textContent;
      btn.textContent = "Copied URL!";
      setTimeout(() => btn.textContent = old, 1500);
    }
  });

  document.getElementById('btn-terminal-copy')?.addEventListener('click', () => {
    if (virtualViewer) {
      navigator.clipboard.writeText(virtualViewer.getText());
      const btn = document.getElementById('btn-terminal-copy');
      const old = btn.textContent;
      btn.textContent = "Copied!";
      setTimeout(() => btn.textContent = old, 1500);
    }
  });

  document.getElementById('terminal-search')?.addEventListener('input', (e) => {
    if (virtualViewer) {
      virtualViewer.setFilter(e.target.value);
    }
  });

  document.getElementById('btn-terminal-autoscroll')?.addEventListener('click', () => {
    if (virtualViewer) {
      virtualViewer.toggleAutoScroll();
    }
  });

  document.getElementById('btn-terminal-download')?.addEventListener('click', async () => {
    if (useIndexedDB) {
      const blob = await getAllChunksIDB('text/plain;charset=utf-8');
      triggerSave(blob, currentFile ? currentFile.name : 'stream.log');
    } else {
      if (virtualViewer) {
        const blob = new Blob([virtualViewer.getText()], { type: 'text/plain;charset=utf-8' });
        triggerSave(blob, currentFile ? currentFile.name : 'stream.log');
      }
    }
  });

  // Tab Switching Click Listeners
  const receiveBtn = document.getElementById('tab-receive');
  const sendBtn = document.getElementById('tab-send');
  
  receiveBtn?.addEventListener('click', () => switchTab('receive'));
  sendBtn?.addEventListener('click', () => switchTab('send'));

  // Sender File drop/select UI handlers
  const sendDropZone = document.getElementById('send-drop-zone');
  const senderFileInput = document.getElementById('sender-file-input');

  sendDropZone?.addEventListener('click', () => senderFileInput?.click());
  senderFileInput?.addEventListener('change', (e) => {
    handleSenderFiles(e.target.files);
  });

  sendDropZone?.addEventListener('dragover', (e) => {
    e.preventDefault();
    sendDropZone.classList.add('dragover');
  });
  sendDropZone?.addEventListener('dragleave', () => {
    sendDropZone.classList.remove('dragover');
  });
  sendDropZone?.addEventListener('drop', (e) => {
    e.preventDefault();
    sendDropZone.classList.remove('dragover');
    handleSenderFiles(e.dataTransfer.files);
  });

  // Sender button actions
  document.getElementById('btn-start-share')?.addEventListener('click', startSenderSharing);
  document.getElementById('btn-cancel-share')?.addEventListener('click', () => {
    senderFile = null;
    setState('send-home');
  });
  document.getElementById('btn-stop-share')?.addEventListener('click', stopSenderSharing);

  document.getElementById('btn-copy-send-url')?.addEventListener('click', () => {
    const input = document.getElementById('send-url-input');
    if (input) {
      input.select();
      navigator.clipboard.writeText(input.value);
      const btn = document.getElementById('btn-copy-send-url');
      const old = btn.textContent;
      btn.textContent = "Copied!";
      setTimeout(() => btn.textContent = old, 1500);
    }
  });

  initSpotlight();
  if (typeof window !== 'undefined' && !window.__BEAM_TEST_ENV__) {
    sweepStaleOPFSTempFiles();
    bootstrap();
  }
}

function resetState() {
  if (activeStorageSink) {
    activeStorageSink.abort('Transfer reset');
    if (activeStorageSink.diskWritableStream) {
      try { activeStorageSink.diskWritableStream.close().catch(() => {}); } catch (_) {}
    }
    activeStorageSink = null;
  }
  const prevOpfsName = (useOPFS && diskFileHandle && diskFileHandle.name) ? diskFileHandle.name : activeOpfsFileName;

  currentFile = null;
  if (!hasValidResumeForBackend('ram')) {
    receivedChunks = [];
  }
  receivedBytes = 0;
  diskWritableStream = null;
  diskFileHandle = null;
  webrtcDataChannel = null;
  currentShareURL = "";

  cleanupOPFSFiles(prevOpfsName).catch(() => {});

  if (idb && !hasValidResumeForBackend('idb')) {
    clearIDB().catch(console.error);
  }
  if (!hasValidResumeForBackend('fsa')) {
    clearFSAHandleIDB().catch(() => {});
  }
  useIndexedDB = false;
  useOPFS = false;
  idb = null;
  document.getElementById('done-share-container')?.classList.add('hidden');
  
  if (!virtualViewer) {
    virtualViewer = new VirtualLogViewer('.terminal-body', 100000);
  }
  if (virtualViewer) {
    virtualViewer.clear();
    virtualViewer.append("\x1b[90m// Waiting for stream input...\x1b[0m\n");
  }
}

async function bootstrap() {
  if (typeof window !== 'undefined' && window.__BEAM_TEST_ENV__) {
    return;
  }

  const params = new URLSearchParams(window.location.search);
  const isWebRTCMode = params.get('mode') === 'webrtc' || params.get('sdp') || params.get('offer') || window.location.search.includes('mode=webrtc');
  let localURL = params.get('local');
  const backendParam = params.get('backend') || params.get('b');
  const sessionID = params.get('s') || getSessionToken();

  if (!localURL && !sessionID && !backendParam) {
    if (window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1' || /^(\d{1,3}\.){3}\d{1,3}$/.test(window.location.hostname)) {
      localURL = window.location.origin;
    }
  }

  // Reset error UI states in case they were previously set
  const errorLabel = document.querySelector('#state-error .state-label');
  if (errorLabel) errorLabel.textContent = "Connection error";
  const retryBtn = document.getElementById('btn-retry');
  if (retryBtn) retryBtn.classList.remove('hidden');

  const tabHeader = document.getElementById('tab-header');
  if (localURL || sessionID || backendParam) {
    if (tabHeader) tabHeader.classList.add('hidden');
  } else {
    if (tabHeader) tabHeader.classList.remove('hidden');
  }

  if (!localURL && !sessionID && !backendParam) {
    setState('receive-home');
    setMode('ready', 'Gaze is ready');
    return;
  }

  // Short relay links leave the sender's LAN address out; the relay keeps it
  // with the session.
  if (!localURL && params.get('s')) {
    localURL = await adoptLocalURLFromRelay();
  }

  if (localURL) {
    try {
      setLoadingSub('Attempting direct local connection…');
      const controller = new AbortController();
      // Fast mode does not wait long for the LAN before going to the relay.
      const timeoutMs = (typeof window !== 'undefined' && window.__BEAM_TEST_ENV__) ? 10 : (isFastLink() ? 800 : 1500);
      const timeoutId = setTimeout(() => controller.abort(), timeoutMs);
      
      const res = await authFetch(apiPath('/api/meta', localURL), { signal: controller.signal }, localURL);
      clearTimeout(timeoutId);
      
      if (res.ok) {
        console.log("Local connection successful, using as backend...");
        window.GAZE_BACKEND_URL = localURL;
        // Do not return, continue to bootstrap flow using localURL as backend
      }
    } catch (e) {
      console.warn("Direct local connection failed, falling back to relay:", e);
    }
  }

  // On a plain-HTTP LAN page the sender's HTTP download is already direct, and
  // only a native browser download can stream it to disk there.
  // Fast mode skips WebRTC altogether.
  const skipWebRTC = (isInsecureContext() && !isRelayPage()) || isFastLink();
  if (isWebRTCMode && typeof RTCPeerConnection !== 'undefined' && !skipWebRTC) {
    setLoadingSub('Connecting WebRTC signaling tunnel…');
    try {
      await startWebRTC();
      return;
    } catch (err) {
      console.warn('WebRTC failed, falling back to HTTP:', err);
      if (err instanceof WebRTCFailoverError && currentFile) {
        // The transfer was under way: carry on over HTTP/relay, from the
        // bytes already saved when the file target allows it.
        setDownloadNotice('Direct connection lost. Continuing through the relay…');
        await startHTTPDownload();
        return;
      }
    }
  }

  // Fallback: regular HTTP mode
  setLoadingSub('Fetching file metadata…');
  await fetchMetaAndShowReady();
}

// Reads the sender's LAN address from the relay session and puts it in the
// page URL as local=, where the rest of the page looks for it.
async function adoptLocalURLFromRelay() {
  try {
    setLoadingSub('Asking the relay for the sender…');
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    const timer = controller ? setTimeout(() => controller.abort(), 8000) : null;
    const res = await authFetch(apiPath('/api/meta'), controller ? { signal: controller.signal } : {});
    if (timer) clearTimeout(timer);
    if (!res.ok) return null;
    const meta = await res.json();
    const local = meta && typeof meta.local === 'string' ? meta.local : '';
    if (!/^https?:\/\//i.test(local)) return null;
    const u = new URL(window.location.href);
    u.searchParams.set('local', local);
    window.history.replaceState(window.history.state, '', u.toString());
    return local;
  } catch (err) {
    console.warn('Could not read the sender address from the relay:', err);
    return null;
  }
}

// ── HTTP mode ─────────────────────────────────────────────────────────────────
async function fetchMetaAndShowReady() {
  try {
    let res = null;
    let lastFetchErr = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        res = await authFetch(apiPath('/api/meta'));
        lastFetchErr = null;
        break;
      } catch (fetchErr) {
        lastFetchErr = fetchErr;
        if (attempt < 2) {
          await new Promise((r) => setTimeout(r, 200));
        }
      }
    }
    if (lastFetchErr) throw lastFetchErr;
    if (!res.ok) {
      const qs = new URLSearchParams(window.location.search);
      const hasSessionOrBackend = !!(qs.get('s') || qs.get('session') || qs.get('b') || qs.get('backend'));
      if (res.status === 404 && !hasSessionOrBackend) {
        const tabHeader = document.getElementById('tab-header');
        if (tabHeader) tabHeader.classList.remove('hidden');
        setState('receive-home');
        setMode('ready', 'Gaze is ready');
        return;
      }
      throw new Error(`HTTP ${res.status}`);
    }
    currentFile = await res.json();

    if (currentFile.size === -1) {
      // Live Pipe mode
      setMode('http', 'Live Log (HTTP SSE)');
      startHTTPSSE();
    } else {
      checkResumeState();
      renderFileCard(currentFile);
      setMode('http', transportLabel('http'));
      setState('ready');
    }
  } catch (err) {
    if (typeof window !== 'undefined' && window.__BEAM_TEST_ENV__) return;
    showError(`Could not reach the sender: ${err.message}`);
  }
}

function extractKeyFragment(hash) {
  if (!hash) return null;
  let rawHash = hash.startsWith('#') ? hash.slice(1) : hash;
  
  let decoded = rawHash;
  for (let i = 0; i < 3; i++) {
    try {
      const next = decodeURIComponent(decoded);
      if (next === decoded) break;
      decoded = next;
    } catch (e) {
      break;
    }
  }

  let match = decoded.match(/(?:^|[&?#;])k=([^&;#\s]+)/i);
  if (!match) {
    match = rawHash.match(/(?:^|[&?#;])k(?:=|%3d|%3D)([^&;#\s]+)/i);
  }
  if (!match) return null;

  let keyStr = match[1];
  try {
    keyStr = decodeURIComponent(keyStr);
  } catch (e) {}

  keyStr = keyStr.replace(/-/g, '+').replace(/_/g, '/').replace(/\s/g, '');
  while (keyStr.length % 4 !== 0) {
    keyStr += '=';
  }
  return keyStr;
}

async function parseDecryptionKeyFromHash(hash) {
  const b64 = extractKeyFragment(hash);
  if (!b64) return null;
  const raw = Uint8Array.from(atob(b64), c => c.charCodeAt(0));
  if (raw.length !== 32) {
    throw new Error(`Invalid decryption key length: expected 32 bytes, got ${raw.length}`);
  }
  return await crypto.subtle.importKey(
    "raw", raw, { name: "AES-GCM" }, false, ["decrypt"]
  );
}

function getTransportEncryptionMode() {
  const params = new URLSearchParams((typeof window !== 'undefined' && window.location && window.location.search) || '');
  const mode = (params.get('enc') || '').toLowerCase();
  if (mode === 'relay' || mode === 'webrtc' || mode === 'all') return mode;
  const hash = (typeof window !== 'undefined' && window.location) ? window.location.hash : '';
  return extractKeyFragment(hash) ? 'legacy' : 'none';
}

function isDirectLocalBackendActive() {
  if (typeof window === 'undefined' || !window.location) return false;
  const params = new URLSearchParams(window.location.search || '');
  const local = params.get('local');
  const active = window.GAZE_BACKEND_URL;
  if (!local || !active) return false;
  try {
    return new URL(active, window.location.origin).href === new URL(local, window.location.origin).href;
  } catch (_) {
    return active === local;
  }
}

function isRelayReverseUploadDisabled() {
  return getTransportEncryptionMode() === 'relay' && !isDirectLocalBackendActive();
}

// A plain-HTTP LAN page (http://192.168.x.x) is not a secure context, so the
// save picker, OPFS and service workers are unavailable and large files would
// end up in RAM. There the browser downloads the file itself instead.
function isInsecureContext() {
  return typeof window !== 'undefined' && window.isSecureContext === false;
}

function isRelayPage() {
  const params = new URLSearchParams((typeof window !== 'undefined' && window.location && window.location.search) || '');
  return !!params.get('s');
}

function canUseNativeLANDownload() {
  return isInsecureContext() && !isRelayPage() && !shouldDecryptTransport('http') &&
    !!currentFile && currentFile.size !== -1 && !isPhotoBundle(currentFile);
}

// A Fast mode link (fast=1, no key) asks for speed over privacy: no WebRTC,
// and the file goes straight to the browser's own download manager, which
// keeps going when the phone locks.
function isFastLink() {
  const params = new URLSearchParams((typeof window !== 'undefined' && window.location && window.location.search) || '');
  return params.get('fast') === '1' && !extractKeyFragment((typeof window !== 'undefined' && window.location) ? window.location.hash : '');
}

function canUseNativeDownload() {
  if (isPhotoBundle(currentFile)) return false; // the page splits the photos
  if (canUseNativeLANDownload()) return true;
  return isFastLink() && !shouldDecryptTransport('http') && !!currentFile && currentFile.size !== -1;
}

function nativeDownloadURL() {
  const href = apiPath('/api/download');
  if (!isRelayPage() || isDirectLocalBackendActive()) return href;
  try {
    const u = new URL(href, window.location.href);
    u.searchParams.set('dl', '1');
    return u.toString();
  } catch (_) {
    return href + (href.includes('?') ? '&' : '?') + 'dl=1';
  }
}

// transportLabel names the path a transfer uses, for the status line.
// The labels say plainly what protects the bytes on that path.
function transportLabel(transport) {
  if (transport === 'webrtc') return 'Direct · encrypted';
  if (isRelayPage() && !isDirectLocalBackendActive()) {
    return shouldDecryptTransport('http') ? 'Via relay · end-to-end encrypted' : 'Via relay · not private';
  }
  return 'Same Wi-Fi · not encrypted';
}

function isRelayTransport() {
  return isRelayPage() && !isDirectLocalBackendActive();
}

// httpModeDesc describes a finished HTTP transfer and its storage target.
function httpModeDesc(storage) {
  return isRelayTransport() ? `Via relay (${storage})` : `LAN HTTP (${storage})`;
}

function showStorageWarning(text) {
  console.warn(text);
  const el = typeof document !== 'undefined' ? document.getElementById('storage-warning') : null;
  if (el) {
    el.textContent = text;
    el.classList.remove('hidden');
  }
}

const OPFS_CLEANUP_MIN_DELAY_MS = 5000;

// opfsCleanupDelay gives the browser time to copy the finished OPFS file to
// Downloads before the temp entry is removed (about 50 MB/s, at most 10 min).
function opfsCleanupDelay(size) {
  const extra = Math.ceil(Math.max(0, size || 0) / (50 * 1024 * 1024)) * 1000;
  return Math.min(10 * 60 * 1000, OPFS_CLEANUP_MIN_DELAY_MS + extra);
}

// scheduleOPFSTempCleanup removes the beam_temp_* file after a successful
// download, once the browser has had time to save it, or when the page goes away.
function scheduleOPFSTempCleanup(fileName, size, { onlyWhenLeaving = false } = {}) {
  if (!fileName) return;
  let done = false;
  const remove = () => {
    if (done) return;
    done = true;
    cleanupOPFSFiles(fileName).catch(() => {});
    if (activeOpfsFileName === fileName) activeOpfsFileName = null;
    if (typeof window !== 'undefined' && window.removeEventListener) window.removeEventListener('pagehide', remove);
  };
  if (!onlyWhenLeaving) {
    const timer = setTimeout(remove, opfsCleanupDelay(size));
    if (timer && typeof timer.unref === 'function') {
      timer.unref();
    }
  }
  if (typeof window !== 'undefined' && window.addEventListener) window.addEventListener('pagehide', remove);
}

const OPFS_STALE_AGE_MS = 60 * 60 * 1000;

// sweepStaleOPFSTempFiles removes beam_temp_* files left by earlier visits.
// It keeps the file named in the resume record and anything written in the
// last hour, which another open tab may still be using.
async function sweepStaleOPFSTempFiles(now = Date.now()) {
  if (typeof navigator === 'undefined' || !navigator.storage?.getDirectory) return [];
  const removed = [];
  try {
    const keep = readResumeRecord()?.opfsFileName || "";
    const root = await navigator.storage.getDirectory();
    for await (const [name, handle] of root.entries()) {
      if (!name.startsWith('beam_temp') || name === keep || name === activeOpfsFileName) continue;
      try {
        const file = await handle.getFile();
        if (now - file.lastModified < OPFS_STALE_AGE_MS) continue;
      } catch (_) {}
      await root.removeEntry(name).catch(() => {});
      removed.push(name);
    }
  } catch (_) {}
  return removed;
}

function startNativeLANDownload() {
  clearResumeCheckpoint();
  startTime = Date.now();
  const viaRelay = isRelayPage() && !isDirectLocalBackendActive();
  const label = viaRelay ? 'Via relay, not encrypted (browser download)' : 'LAN HTTP (browser download)';
  const a = Object.assign(document.createElement('a'), { href: nativeDownloadURL(), download: currentFile.name, rel: 'noopener' });
  document.body.appendChild(a);
  a.click();
  setTimeout(() => { if (a.parentNode) a.parentNode.removeChild(a); }, 5000);
  setMode('http', transportLabel('http'));
  showDone(currentFile.name, currentFile.size, label, 'unchecked');
  const doneTitle = document.getElementById('done-title');
  if (doneTitle) doneTitle.textContent = 'Download started';
  const doneKicker = document.querySelector('#state-done .kicker');
  if (doneKicker) doneKicker.textContent = 'In progress';
  const doneMeta = document.getElementById('done-meta');
  if (doneMeta) {
    doneMeta.innerHTML = '';
    for (const text of [label, 'Your browser is saving the file. Watch its download notification for progress.']) {
      const span = document.createElement('span');
      span.textContent = text;
      doneMeta.appendChild(span);
    }
  }
  const verifyBox = document.getElementById('verify-box');
  if (verifyBox) verifyBox.classList.remove('hidden');
  setVerifyResult('');
}

function setVerifyResult(text, state) {
  const el = document.getElementById('verify-result');
  if (!el) return;
  el.textContent = text;
  if (state) el.dataset.result = state;
  else delete el.dataset.result;
}

// After a browser-managed download the page cannot read the file itself, so
// the user can pick it to compare its SHA-256 with the sender's.
async function verifyPickedFile(file) {
  if (!file) return null;
  setVerifyResult('Checking…');
  try {
    if (currentFile) currentFile.sha256 = null; // ask the sender again
    const [actual, expected] = await Promise.all([sha256OfBlob(file), fetchSenderDigest()]);
    if (!expected) {
      setVerifyResult('The sender has not shared a SHA-256 for this file, so it cannot be checked.', 'unchecked');
      return 'unchecked';
    }
    if (compareDigestsSafe(expected, actual)) {
      setVerifyResult('SHA-256 matches the sender\'s file.', 'match');
      return 'match';
    }
    setVerifyResult('SHA-256 does not match: this is a different file, or it arrived damaged.', 'mismatch');
    return 'mismatch';
  } catch (err) {
    setVerifyResult(`Could not check the file: ${err.message}`, 'error');
    return 'error';
  }
}

function compareDigestsSafe(expectedHex, actualHex) {
  try {
    return compareDigests(expectedHex, actualHex) === 'match';
  } catch (_) {
    return false;
  }
}

function shouldDecryptTransport(transport) {
  const mode = getTransportEncryptionMode();
  if (mode === 'legacy' || mode === 'all') return true;
  if (mode === 'webrtc') return transport === 'webrtc';
  if (mode === 'relay') return transport === 'http' && !isDirectLocalBackendActive();
  return false;
}

// ── Photo bundles ────────────────────────────────────────────────────────────
// Several photos arrive as one stream (see internal/bundle/bundle.go): the
// magic "BEAMPHOTOS\0\1", a 4-byte manifest length, the JSON manifest, then
// the photos one after another. Every transport and resume path treats it as
// one file; the page splits it once it has been checked.
const PHOTO_BUNDLE_MAGIC = 'BEAMPHOTOS\u0000\u0001';
const PHOTO_BUNDLE_KIND = 'photos';
const PHOTO_BUNDLE_MIME = 'application/x-beam-photos';
const PHOTO_MAX_COUNT = 200;
const PHOTO_MAX_BYTES = 50 * 1024 * 1024;
const PHOTO_MAX_TOTAL = 2 * 1024 * 1024 * 1024;
const PHOTO_TYPES = {
  jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif',
  webp: 'image/webp', heic: 'image/heic', heif: 'image/heif',
};

function isPhotoBundle(meta) {
  return !!meta && meta.kind === PHOTO_BUNDLE_KIND;
}

function photoBundleHeader(photos) {
  const manifest = new TextEncoder().encode(JSON.stringify({
    version: 1,
    photos: photos.map((p) => ({ name: p.name, size: p.size, mime: p.mime })),
  }));
  const header = new Uint8Array(PHOTO_BUNDLE_MAGIC.length + 4 + manifest.length);
  for (let i = 0; i < PHOTO_BUNDLE_MAGIC.length; i++) header[i] = PHOTO_BUNDLE_MAGIC.charCodeAt(i);
  new DataView(header.buffer).setUint32(PHOTO_BUNDLE_MAGIC.length, manifest.length, false);
  header.set(manifest, PHOTO_BUNDLE_MAGIC.length + 4);
  return header;
}

// Parses the header at the start of bytes. Returns null while more bytes are
// needed, or { manifest, headerLength }. Throws on a stream that is not a bundle.
function parsePhotoBundleHeader(bytes) {
  const fixed = PHOTO_BUNDLE_MAGIC.length + 4;
  if (bytes.length < fixed) return null;
  for (let i = 0; i < PHOTO_BUNDLE_MAGIC.length; i++) {
    if (bytes[i] !== PHOTO_BUNDLE_MAGIC.charCodeAt(i)) throw new Error('The received data is not a photo bundle');
  }
  const len = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(PHOTO_BUNDLE_MAGIC.length, false);
  if (len === 0 || len > 1024 * 1024) throw new Error('The photo list in the received data is not valid');
  if (bytes.length < fixed + len) return null;
  const manifest = JSON.parse(new TextDecoder().decode(bytes.subarray(fixed, fixed + len)));
  if (!manifest || manifest.version !== 1 || !Array.isArray(manifest.photos) || manifest.photos.length === 0 || manifest.photos.length > PHOTO_MAX_COUNT) {
    throw new Error('The photo list in the received data is not valid');
  }
  for (const p of manifest.photos) {
    if (typeof p.name !== 'string' || !Number.isSafeInteger(p.size) || p.size < 0 || p.size > PHOTO_MAX_BYTES) {
      throw new Error('The photo list in the received data is not valid');
    }
  }
  return { manifest, headerLength: fixed + len };
}

function safePhotoName(name, index) {
  const clean = sanitizeReverseFilename(name);
  return clean === 'upload.bin' ? `photo-${index + 1}` : clean;
}

// Splits a received bundle (a Blob or OPFS File) into one Blob per photo.
// Slicing does not copy the bytes.
async function splitPhotoBundle(blob) {
  const headBytes = new Uint8Array(await blob.slice(0, Math.min(blob.size, PHOTO_BUNDLE_MAGIC.length + 4 + 1024 * 1024)).arrayBuffer());
  const parsed = parsePhotoBundleHeader(headBytes);
  if (!parsed) throw new Error('The photo bundle ended before its photo list');
  let offset = parsed.headerLength;
  const photos = parsed.manifest.photos.map((p, i) => {
    const mime = typeof p.mime === 'string' && p.mime.startsWith('image/') ? p.mime : 'application/octet-stream';
    const photo = { name: safePhotoName(p.name, i), size: p.size, mime, blob: blob.slice(offset, offset + p.size, mime) };
    offset += p.size;
    return photo;
  });
  if (offset !== blob.size) throw new Error('The photo bundle does not match its photo list');
  return photos;
}

// Tracks which photo a download is on, from the stream's first bytes.
function createPhotoProgress(onPhoto) {
  let head = new Uint8Array(0);
  let parsed = null;
  let failed = false;
  let lastIndex = -1;
  return {
    feed(value, received) {
      if (failed) return;
      if (!parsed) {
        const next = new Uint8Array(head.length + value.length);
        next.set(head);
        next.set(value, head.length);
        head = next;
        try {
          parsed = parsePhotoBundleHeader(head);
        } catch (_) {
          failed = true;
          return;
        }
        if (!parsed) return;
        head = null;
      }
      let end = parsed.headerLength;
      let index = parsed.manifest.photos.length - 1;
      for (let i = 0; i < parsed.manifest.photos.length; i++) {
        end += parsed.manifest.photos[i].size;
        if (received < end) { index = i; break; }
      }
      if (index !== lastIndex) {
        lastIndex = index;
        onPhoto(index, parsed.manifest.photos.length);
      }
    },
  };
}

let photoObjectURLs = [];

function releasePhotoURLs() {
  for (const u of photoObjectURLs) {
    try { URL.revokeObjectURL(u); } catch (_) {}
  }
  photoObjectURLs = [];
}

function downloadBlob(blob, name) {
  const url = URL.createObjectURL(blob);
  const a = Object.assign(document.createElement('a'), { href: url, download: name, rel: 'noopener' });
  document.body.appendChild(a);
  a.click();
  const revokeTimer = setTimeout(() => {
    URL.revokeObjectURL(url);
    if (a.parentNode) a.parentNode.removeChild(a);
  }, 60000);
  if (revokeTimer && typeof revokeTimer.unref === 'function') revokeTimer.unref();
}

function canSharePhotoFiles(files) {
  try {
    return typeof navigator !== 'undefined' && typeof navigator.share === 'function' &&
      typeof navigator.canShare === 'function' && navigator.canShare({ files });
  } catch (_) {
    return false;
  }
}

// Shows the received photos as a grid with ways to save them: the share
// sheet ("Save to Photos" on phones), a folder (desktop Chromium), or one
// download per photo.
async function showPhotoBundle(blob) {
  const photos = await splitPhotoBundle(blob);
  const box = document.getElementById('photo-results');
  const grid = document.getElementById('photo-grid');
  if (!box || !grid) return photos;
  releasePhotoURLs();
  grid.innerHTML = '';
  for (const photo of photos) {
    const item = document.createElement('button');
    item.type = 'button';
    item.className = 'photo-item';
    item.title = `Save ${photo.name}`;
    const url = URL.createObjectURL(photo.blob);
    photoObjectURLs.push(url);
    const img = document.createElement('img');
    img.alt = photo.name;
    img.loading = 'lazy';
    img.src = url;
    img.addEventListener('error', () => { img.classList.add('hidden'); item.classList.add('no-preview'); });
    const label = document.createElement('span');
    label.className = 'photo-name';
    label.textContent = photo.name;
    item.append(img, label);
    item.addEventListener('click', () => downloadBlob(photo.blob, photo.name));
    grid.appendChild(item);
  }
  const count = document.getElementById('photo-count');
  if (count) count.textContent = photos.length === 1 ? '1 photo' : `${photos.length} photos`;

  const files = typeof File === 'function' ? photos.map((p) => new File([p.blob], p.name, { type: p.mime })) : [];
  const shareBtn = document.getElementById('btn-photos-share');
  if (shareBtn) {
    shareBtn.classList.toggle('hidden', !(files.length && canSharePhotoFiles(files)));
    shareBtn.onclick = async () => {
      try {
        await navigator.share({ files });
        setPhotoStatus('Shared. Pick "Save" in the share sheet to keep them in your photos.');
      } catch (err) {
        if (err && err.name !== 'AbortError') setPhotoStatus(`Could not open the share sheet: ${err.message}. Use "Download all" instead.`);
      }
    };
  }
  const folderBtn = document.getElementById('btn-photos-folder');
  if (folderBtn) {
    folderBtn.classList.toggle('hidden', typeof window.showDirectoryPicker !== 'function');
    folderBtn.onclick = async () => {
      try {
        const dir = await window.showDirectoryPicker({ mode: 'readwrite' });
        let saved = 0;
        for (const photo of photos) {
          const handle = await dir.getFileHandle(photo.name, { create: true });
          const w = await handle.createWritable();
          await w.write(photo.blob);
          await w.close();
          saved++;
          setPhotoStatus(`Saved ${saved} of ${photos.length}…`);
        }
        setPhotoStatus(`Saved ${saved} photos to the folder.`);
      } catch (err) {
        if (err && err.name !== 'AbortError') setPhotoStatus(`Could not save to the folder: ${err.message}`);
      }
    };
  }
  const allBtn = document.getElementById('btn-photos-download');
  if (allBtn) {
    allBtn.onclick = async () => {
      for (const photo of photos) {
        downloadBlob(photo.blob, photo.name);
        await new Promise((r) => setTimeout(r, 350));
      }
      setPhotoStatus('Your browser may ask once to allow several downloads.');
    };
  }
  setPhotoStatus('');
  box.classList.remove('hidden');
  return photos;
}

function setPhotoStatus(text) {
  const el = document.getElementById('photo-status');
  if (el) el.textContent = text;
}

// Builds one File that carries several photos as a bundle, after checking
// they are all photos within the limits. Throws with a message for the user.
async function buildPhotoBundleFile(fileList) {
  const files = Array.from(fileList || []);
  if (files.length > PHOTO_MAX_COUNT) throw new Error(`${files.length} files is more than the ${PHOTO_MAX_COUNT} photos one send can carry.`);
  let total = 0;
  const used = new Map();
  const photos = [];
  for (const f of files) {
    const ext = (String(f.name).split('.').pop() || '').toLowerCase();
    const mime = PHOTO_TYPES[ext];
    if (!mime || !(await looksLikePhoto(f))) {
      throw new Error(`"${f.name}" is not a photo. Several files can be sent at once only when they are all photos (jpg, png, heic, webp, gif).`);
    }
    if (f.size > PHOTO_MAX_BYTES) throw new Error(`"${f.name}" is larger than 50 MB, the most for one photo.`);
    total += f.size;
    if (total > PHOTO_MAX_TOTAL) throw new Error('The photos add up to more than 2 GB, the most one send can carry.');
    let name = f.name;
    const key = name.toLowerCase();
    const n = (used.get(key) || 0) + 1;
    used.set(key, n);
    if (n > 1) {
      const dot = name.lastIndexOf('.');
      name = dot > 0 ? `${name.slice(0, dot)} (${n})${name.slice(dot)}` : `${name} (${n})`;
    }
    photos.push({ name, size: f.size, mime, file: f });
  }
  const header = photoBundleHeader(photos);
  const label = photos.length === 1 ? '1 photo' : `${photos.length} photos`;
  const parts = [header, ...photos.map((p) => p.file)];
  const bundleFile = typeof File === 'function'
    ? new File(parts, label, { type: PHOTO_BUNDLE_MIME })
    : Object.assign(new Blob(parts, { type: PHOTO_BUNDLE_MIME }), { name: label });
  bundleFile.photoCount = photos.length;
  return bundleFile;
}

async function looksLikePhoto(file) {
  const b = new Uint8Array(await file.slice(0, 16).arrayBuffer());
  const str = (from, to) => String.fromCharCode(...b.subarray(from, to));
  if (b[0] === 0xFF && b[1] === 0xD8 && b[2] === 0xFF) return true;
  if (b[0] === 0x89 && str(1, 4) === 'PNG') return true;
  if (str(0, 6) === 'GIF87a' || str(0, 6) === 'GIF89a') return true;
  if (str(0, 4) === 'RIFF' && str(8, 12) === 'WEBP') return true;
  if (str(4, 8) === 'ftyp' && ['heic', 'heix', 'hevc', 'hevx', 'heim', 'heis', 'mif1', 'msf1', 'avif'].includes(str(8, 12))) return true;
  return false;
}

// ── End-to-end SHA-256 check ────────────────────────────────────────────────
class IntegrityError extends Error {
  constructor(message) {
    super(message);
    this.name = 'IntegrityError';
  }
}

// Compares the sender's digest with the received file's. Returns 'match', or
// 'unchecked' when either side is unknown (an older sender, or a resumed
// download written where it cannot be read back). A mismatch throws.
function compareDigests(expectedHex, actualHex) {
  if (!expectedHex || !actualHex) return 'unchecked';
  if (String(expectedHex).toLowerCase() === String(actualHex).toLowerCase()) return 'match';
  throw new IntegrityError('The file arrived damaged: its SHA-256 does not match the sender\'s file. Delete it and send it again.');
}

// The LAN server reports the digest in /api/meta once its background hash is
// done, so ask again if the first answer had none.
async function fetchSenderDigest() {
  if (currentFile && currentFile.sha256) return currentFile.sha256;
  try {
    const res = await authFetch(apiPath('/api/meta'), { cache: 'no-store' });
    if (!res.ok) return null;
    const meta = await res.json();
    return (meta && typeof meta.sha256 === 'string' && meta.sha256) || null;
  } catch (_) {
    return null;
  }
}
async function startHTTPDownload() {
  if (!currentFile) return;

  if (canUseNativeDownload()) {
    startNativeLANDownload();
    return;
  }
  let decryptionKey = null;
  try {
    const hash = (typeof window !== 'undefined' && window.location) ? window.location.hash : '';
    if (shouldDecryptTransport('http')) {
      decryptionKey = await parseDecryptionKeyFromHash(hash);
    }
  } catch (err) {
    console.error("Failed to import decryption key", err);
    showError("Decryption key error: " + err.message);
    return;
  }

  startTime  = Date.now();
  totalBytes = currentFile.size;

  const sink = new TransferStorageSink(currentFile, 'http');
  try {
    await sink.init();
  } catch (initErr) {
    if (initErr && initErr.message === "Device disk is full") {
      showError("Not enough disk space for transfer.");
      return;
    }
    showError(`Download failed: ${initErr.message}`);
    return;
  }

  const proceed = await checkRamWarning(currentFile.size, sink.backend);
  if (!proceed) {
    await sink.cleanupAbortedInit();
    return;
  }

  setState('downloading');
  updateProgress(sink.initialOffset / totalBytes || 0);
  if (totalBytes > 0) updateDLStats(sink.initialOffset, totalBytes);

  let activeController = null;
  let activeReader = null;
  sink.setCancelHandler(() => {
    if (activeController) {
      try { activeController.abort(new Error('Download cancelled by user')); } catch (_) {}
    }
    if (activeReader && typeof activeReader.cancel === 'function') {
      try { activeReader.cancel('Download cancelled by user').catch(() => {}); } catch (_) {}
    }
    wakeRetryWaiters();
  });

  try {
    const baseHeaders = {};
    const token = new URLSearchParams(window.location.search).get('token') || new URLSearchParams(window.location.search).get('t');
    if (token) {
      baseHeaders['Authorization'] = 'Bearer ' + token;
    }

    // Hash what is written, in order, so the file can be checked at the end.
    const hasher = sink.initialOffset === 0 ? new Sha256() : null;
    const photoProgress = isPhotoBundle(currentFile) && sink.initialOffset === 0
      ? createPhotoProgress((i, n) => setDownloadNotice(`Photo ${i + 1} of ${n}`))
      : null;
    const boundFrames = !!decryptionKey && currentFile && currentFile.frames === FRAME_FORMAT_BOUND;
    let senderDigest = null;
    const writePlain = async (value) => {
      if (hasher) hasher.update(value);
      if (photoProgress) photoProgress.feed(value, sink.persistedBytes + value.length);
      await sink.write(value);
    };

    // A dropped connection (a locked phone, a network switch, a stalled
    // relay) is resumed from the bytes already saved, a few times, before the
    // download is reported as failed.
    for (let attempt = 0; ; attempt++) {
      const controller = typeof AbortController === 'function' ? new AbortController() : null;
      activeController = controller;
      let stallTimer = null;
      try {
        const headers = { ...baseHeaders };
        if (sink.persistedBytes > 0) {
          headers['Range'] = `bytes=${sink.persistedBytes}-`;
        }
        const fetchOpts = controller ? { headers, signal: controller.signal } : { headers };
        const res = await authFetch(apiPath('/api/download'), fetchOpts);
        if (!res.ok) throw downloadHTTPError(res.status);
        if (sink.persistedBytes > 0 && !responseContinuesAt(res, sink.persistedBytes)) {
          throw new Error('The sender cannot continue this download from where it stopped.');
        }
        if (attempt > 0) setDownloadNotice('');

        activeReader = res.body.getReader();
        // Each response starts a fresh run of encrypted frames.
        const frameParser = decryptionKey
          ? new AESGCMFrameParser({ key: decryptionKey, onChunk: writePlain, bound: boundFrames, offset: sink.persistedBytes })
          : null;
        let lastDataAt = Date.now();
        if (controller) {
          stallTimer = setInterval(() => {
            const visible = typeof document === 'undefined' || document.visibilityState !== 'hidden';
            if (visible && Date.now() - lastDataAt > DOWNLOAD_STALL_MS) controller.abort();
          }, 1000);
          if (stallTimer && typeof stallTimer.unref === 'function') stallTimer.unref();
        }

        while (true) {
          const { done, value } = await activeReader.read();
          if (sink.cancelled) {
            throw new Error('Download cancelled by user');
          }

          if (value && value.length > 0) {
            lastDataAt = Date.now();
            if (frameParser) {
              await frameParser.push(value);
            } else {
              await writePlain(value);
            }

            if (totalBytes > 0) {
              updateProgress(receivedBytes / totalBytes);
              updateDLStats(receivedBytes, totalBytes);
              updateSpeed(receivedBytes);
            }
          }

          if (done) break;
        }

        if (sink.cancelled) {
          throw new Error('Download cancelled by user');
        }

        // A cut connection can also end inside an encrypted frame: the next
        // request continues from the last whole frame written.
        if (totalBytes > 0 && receivedBytes < totalBytes) {
          throw new DownloadInterruptedError(`Connection closed prematurely. Received ${formatBytes(receivedBytes)} of ${formatBytes(totalBytes)}.`);
        }
        if (frameParser) {
          await frameParser.finish();
          if (frameParser.digest) senderDigest = bytesToHex(frameParser.digest);
        }
        break;
      } catch (err) {
        if (sink.cancelled) {
          throw new Error('Download cancelled by user');
        }
        if (!isResumableDownloadError(err) || attempt + 1 >= DOWNLOAD_MAX_ATTEMPTS) {
          if (isResumableDownloadError(err)) err.keepPartial = true;
          throw err;
        }
        setDownloadNotice(`Connection lost. Reconnecting… (attempt ${attempt + 2} of ${DOWNLOAD_MAX_ATTEMPTS})`);
        await waitBeforeRetry(Math.min(16000, 1000 * 2 ** attempt));
        if (sink.cancelled) {
          throw new Error('Download cancelled by user');
        }
      } finally {
        if (stallTimer) clearInterval(stallTimer);
        activeController = null;
        activeReader = null;
      }
    }

    if (sink.cancelled) {
      throw new Error('Download cancelled by user');
    }

    if (!decryptionKey) senderDigest = await fetchSenderDigest();
    const modeDesc = sink.getModeDescription();
    const integrity = await sink.complete({ hasher, senderDigest });
    showDone(currentFile.name, currentFile.size, modeDesc, integrity);

  } catch (err) {
    console.error("HTTP Download failed error:", err);
    await sink.handleError(err);
    const keepPartial = hasValidResumeCheckpoint();
    if (isQuotaError(err)) {
      showError("Transfer failed: Device disk is full.");
    } else if (err.keepPartial && keepPartial) {
      showError(`Download stopped: ${err.message} Tap Retry to continue from ${formatBytes(receivedBytes)}.`, { keepPartial: true });
    } else if (keepPartial) {
      showError(`Download failed: ${err.message}`, { keepPartial: true });
    } else {
      showError(`Download failed: ${err.message}`);
    }
  }
}

// ── HTTP SSE (Server-Sent Events) live log streamer ─────────────────────────
async function startHTTPSSE() {
  setState('livepipe');
  const source = new EventSource(apiPath('/api/live/stream'));
  if (virtualViewer) virtualViewer.clear();

  const useDiskStream = typeof window.showSaveFilePicker === 'function';
  useIndexedDB = !useDiskStream;
  if (useIndexedDB) {
    try {
      await clearIDB();
    } catch (e) {
      console.warn('clearIDB failed:', e);
    }
    setState('livepipe');
  }

  source.onmessage = (event) => {
    try {
      const msg = JSON.parse(event.data);
      if (msg.type === "backlog" || msg.type === "data") {
        appendTerminalText(msg.payload);
        if (useIndexedDB) {
          storeChunkIDB(msg.payload);
        }
      } else if (msg.type === "eof") {
        source.close();
        // Change pulsing dot status
        const dot = document.querySelector('.live-pulse-dot');
        if (dot) {
          dot.style.background = 'var(--zinc-600)';
          dot.style.boxShadow = 'none';
          dot.style.animation = 'none';
        }
        showDone('Stream Log', receivedBytes, 'HTTP SSE Stream');
      }
    } catch (err) {
      console.error("SSE parse error:", err);
    }
  };

  source.onerror = () => {
    source.close();
    showError('SSE stream connection terminated.');
  };
}

// ── Decompression helper ──────────────────────────────────────────────────────
async function decompressOffer(base64Str) {
  // Decode URL-safe base64
  let b64 = base64Str.replace(/-/g, '+').replace(/_/g, '/');
  // Pad with '=' if necessary
  while (b64.length % 4 !== 0) {
    b64 += '=';
  }
  const binStr = atob(b64);
  const len = binStr.length;
  const bytes = new Uint8Array(len);
  for (let i = 0; i < len; i++) {
    bytes[i] = binStr.charCodeAt(i);
  }
  
  const decompressed = pako.inflate(bytes);
  return new TextDecoder().decode(decompressed);
}

function captureIncomingDataChannel(peerConnection) {
  let capturedChannel = null;
  let resolveCaptured;
  const captured = new Promise((resolve) => {
    resolveCaptured = resolve;
  });

  peerConnection.ondatachannel = (event) => {
    if (capturedChannel) return;
    capturedChannel = event.channel;
    resolveCaptured(capturedChannel);
  };

  return {
    wait(timeoutMs = WEBRTC_CONNECT_TIMEOUT_MS, pc = null) {
      if (capturedChannel) return Promise.resolve(capturedChannel);

      return new Promise((resolve, reject) => {
        let settled = false;
        const cleanup = () => {
          settled = true;
          clearTimeout(timer);
          if (pc && typeof pc.removeEventListener === 'function') {
            pc.removeEventListener('iceconnectionstatechange', onState);
            pc.removeEventListener('connectionstatechange', onState);
          }
        };
        const onState = () => {
          if (settled) return;
          if (pc.iceConnectionState === 'failed' || pc.connectionState === 'failed') {
            cleanup();
            reject(new Error('WebRTC connection failed'));
          }
        };
        const timer = setTimeout(() => {
          if (settled) return;
          cleanup();
          reject(new Error('data channel timeout'));
        }, timeoutMs);
        if (pc && typeof pc.addEventListener === 'function') {
          pc.addEventListener('iceconnectionstatechange', onState);
          pc.addEventListener('connectionstatechange', onState);
        }
        captured.then((channel) => {
          if (settled) return;
          cleanup();
          resolve(channel);
        });
      });
    }
  };
}

// ── WebRTC P2P mode ───────────────────────────────────────────────────────────
// releaseStorageForFailover frees the download target so the HTTP path can
// open it again. An OPFS partial file is kept (HTTP resumes from it); every
// other target cannot be appended to, so it is discarded and HTTP starts over.
async function releaseStorageForFailover(sink = activeStorageSink) {
  if (sink && typeof sink.handleError === 'function') {
    await sink.handleError(new WebRTCFailoverError('switching transport'));
    if (sink.backend !== 'ram') {
      receivedChunks = [];
    }
    diskWritableStream = null;
    diskFileHandle = null;
    useIndexedDB = false;
    useOPFS = false;
    return;
  }
  if (useOPFS && receivedBytes > 0) {
    saveProgressNow();
    if (diskWritableStream && typeof diskWritableStream.close === 'function') {
      try { await diskWritableStream.close(); } catch (_) {}
    }
  } else {
    clearResumeCheckpoint();
    if (diskWritableStream && typeof diskWritableStream.abort === 'function') {
      try { await diskWritableStream.abort(); } catch (_) {}
    }
    if (useIndexedDB) { try { await clearIDB(); } catch (_) {} }
    if (useOPFS) await cleanupOPFSFiles(activeOpfsFileName || (diskFileHandle && diskFileHandle.name));
    activeOpfsFileName = null;
  }
  diskWritableStream = null;
  diskFileHandle = null;
  useIndexedDB = false;
  useOPFS = false;
  receivedChunks = [];
}

// Race WebRTC against the HTTP path: once /api/meta has answered, the file can
// already be fetched over HTTP, so WebRTC only gets a short budget from then on.
async function raceWebRTCAgainstHTTP(channelPromise, httpReadyPromise, budgetMs = WEBRTC_RACE_BUDGET_MS, isProgressing = () => false) {
  let timer = null;
  const gaveUp = new Promise((_, reject) => {
    httpReadyPromise.then(() => {
      timer = setTimeout(() => {
        // A direct connection that is still negotiating (ICE checking) keeps
        // its full timeout: it is private and usually quicker than the relay.
        if (!isProgressing()) reject(new Error('WebRTC slower than the HTTP path'));
      }, budgetMs);
    }, () => {});
  });
  gaveUp.catch(() => {});
  channelPromise.catch(() => {});
  try {
    return await Promise.race([channelPromise, gaveUp]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function startWebRTC() {
  setState('webrtc');
  setMode('webrtc', transportLabel('webrtc'));

  let decryptionKey = null;
  try {
    if (shouldDecryptTransport('webrtc')) {
      decryptionKey = await parseDecryptionKeyFromHash(window.location.hash);
    }
  } catch (err) {
    console.error("Failed to import decryption key", err);
    showError("Decryption key error: " + err.message);
    return;
  }

  // 1. Fetch the full SDP offer from the server.
  let offer;
  const params = new URLSearchParams(window.location.search);
  const embeddedOffer = params.get('sdp') || params.get('offer');

  if (embeddedOffer) {
    setWebRTCSub('Decoding embedded SDP offer…');
    try {
      const decompressedSDP = await decompressOffer(embeddedOffer);
      offer = {
        type: 'offer',
        sdp: decompressedSDP,
        iceServers: STUN_SERVERS
      };
    } catch (err) {
      console.warn("Failed to decompress embedded offer, falling back to HTTP fetch", err);
    }
  }

  if (!offer) {
    setWebRTCSub('Fetching SDP offer…');
    const offerRes = await authFetch(apiPath('/api/signal/offer'));
    if (!offerRes.ok) throw new Error(`offer fetch: HTTP ${offerRes.status}`);
    offer = await offerRes.json();
  }
  markStep('step-offer');

  // 2. Create peer connection and set remote description.
  const iceServers = params.get('no_stun') ? [] : getIceServers(offer);
  const pc = new RTCPeerConnection({ iceServers });
  // Register before applying the remote description. Fast implementations can
  // emit `datachannel` while answer/candidate requests are still in flight.
  const incomingDataChannel = captureIncomingDataChannel(pc);

  // Also fetch file meta in parallel.
  const metaPromise = authFetch(apiPath('/api/meta')).then(r => r.json());

  await pc.setRemoteDescription(new RTCSessionDescription(offer));

  // 3. Create answer.
  setWebRTCSub('Creating answer…');
  const answer = await pc.createAnswer();
  await pc.setLocalDescription(answer);

  setWebRTCSub('Gathering network candidates…');
  // Do not block the answer on the sender's full discovery timeout. A first
  // candidate is enough to start negotiation on normal LAN/mobile paths, and
  // the existing HTTP fallback remains available if a late NAT/TURN candidate
  // is needed. Full receiver-side trickle ICE can be added later without
  // making the common path wait ten seconds.
  const configuredTimeout = Number.parseInt(params.get('timeout') || offer.timeout, 10);
  const maxInitialICEWait = Number.isFinite(configuredTimeout) && configuredTimeout > 0
    ? Math.min(configuredTimeout, 1500)
    : 1500;
  await waitForInitialICECandidate(pc, [], maxInitialICEWait, { preferPublic: true });

  // 4. POST answer to sender.
  setWebRTCSub('Sending answer to sender…');
  const answerRes = await authFetch(apiPath('/api/signal/answer'), {
    method: 'POST',
    headers: getAuthHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify(pc.localDescription),
  });
  if (!answerRes.ok) throw new Error(`answer POST: HTTP ${answerRes.status}`);
  markStep('step-answer');

  // 5. Fetch and add ICE candidates from sender.
  // The sender keeps publishing candidates after its offer (its STUN address
  // often arrives later), so keep fetching them until the channel opens.
  setWebRTCSub('Exchanging ICE candidates…');
  const seenCandidates = new Set();
  const addSenderCandidates = async () => {
    const candRes = await authFetch(apiPath('/api/signal/candidates'));
    const cands = await candRes.json();
    for (const c of Array.isArray(cands) ? cands : []) {
      const key = c && (c.candidate || JSON.stringify(c));
      if (!key || seenCandidates.has(key)) continue;
      seenCandidates.add(key);
      try { await pc.addIceCandidate(new RTCIceCandidate(c)); } catch (_) { /* skip a bad candidate */ }
    }
  };
  try { await addSenderCandidates(); } catch { /* non-fatal: retried below */ }
  markStep('step-ice');

  // 6. Wait for data channel from sender. Give up early when ICE fails, and
  // after WEBRTC_CONNECT_TIMEOUT_MS at most, so the relay fallback starts fast.
  setWebRTCSub('Waiting for data channel…');
  const candidatePoll = setInterval(() => { addSenderCandidates().catch(() => {}); }, 1000);
  let dc;
  try {
    dc = await raceWebRTCAgainstHTTP(
      incomingDataChannel.wait(WEBRTC_CONNECT_TIMEOUT_MS, pc),
      metaPromise,
      WEBRTC_RACE_BUDGET_MS,
      () => ['checking', 'connected', 'completed'].includes(pc.iceConnectionState)
    );
  } catch (err) {
    try { pc.close(); } catch (_) {}
    throw err;
  } finally {
    clearInterval(candidatePoll);
  }
  markStep('step-open');
  webrtcDataChannel = dc;

  // 7. Resolve file metadata.
  currentFile = await metaPromise;
  totalBytes  = currentFile.size;

  if (currentFile.size === -1) {
    // ── Live log stream over WebRTC data channel ─────────────────────────────
    setState('livepipe');
    setMode('webrtc', 'WebRTC Live Log');
    if (virtualViewer) virtualViewer.clear();

    const useDiskStream = typeof window.showSaveFilePicker === 'function';
    useIndexedDB = !useDiskStream;
    if (useIndexedDB) {
      try {
        await clearIDB();
      } catch (_) {}
    }

    dc.onmessage = (e) => {
      if (typeof e.data === 'string') {
        if (e.data === "EOF") {
          // Finished
          const dot = document.querySelector('.live-pulse-dot');
          if (dot) {
            dot.style.background = 'var(--zinc-600)';
            dot.style.boxShadow = 'none';
            dot.style.animation = 'none';
          }
          showDone('Stream Log', receivedBytes, 'WebRTC Stream');
          pc.close();
        } else {
          appendTerminalText(e.data);
          if (useIndexedDB) {
            storeChunkIDB(e.data).catch(() => {});
          }
        }
      }
    };
  } else {
    // ── Direct-to-Disk File transfer over WebRTC data channel ──────────────────
    checkResumeState();

    const sink = new TransferStorageSink(currentFile, 'webrtc');
    try {
      await sink.init();
    } catch (initErr) {
      if (initErr && initErr.message === "Device disk is full") {
        showError("Not enough disk space for transfer.");
        try { if (webrtcDataChannel) webrtcDataChannel.close(); } catch (_) {}
        try { pc.close(); } catch (_) {}
        return;
      }
      showError(`Transfer failed: ${initErr.message}`);
      try { if (webrtcDataChannel) webrtcDataChannel.close(); } catch (_) {}
      try { pc.close(); } catch (_) {}
      return;
    }

    const proceed = await checkRamWarning(currentFile.size, sink.backend);
    if (!proceed) {
      await sink.cleanupAbortedInit();
      if (webrtcDataChannel) {
        try { webrtcDataChannel.close(); } catch (_) {}
      }
      try { pc.close(); } catch (_) {}
      showError('Transfer aborted by user. File too large for memory.');
      return;
    }

    setState('downloading');
    startTime = Date.now();
    updateProgress(sink.initialOffset / totalBytes || 0);
    if (totalBytes > 0) updateDLStats(sink.initialOffset, totalBytes);

    const webrtcHasher = initialOffset === 0 ? new Sha256() : null;
    let webrtcIntegrity;
    let webrtcQueue = null;
    let stallWatch = null;
    try {
    await new Promise((resolve, reject) => {
      dc.binaryType = 'arraybuffer';
      let transferFailed = false;
      let lastDataAt = Date.now();
      let failedOver = false;
      const failOver = (reason) => {
        if (failedOver || transferFailed) return;
        failedOver = true;
        transferFailed = true;
        reject(new WebRTCFailoverError(reason));
      };
      stallWatch = setInterval(() => {
        const visible = typeof document === 'undefined' || document.visibilityState !== 'hidden';
        if (visible && Date.now() - lastDataAt > WEBRTC_STALL_MS) failOver('direct channel stalled');
      }, 1000);
      let offsetSent = false;
      let msgChain = Promise.resolve();
      let eofReceived = false;

      const failTransfer = (rawErr) => {
        if (transferFailed) return;
        transferFailed = true;
        const err = rawErr instanceof Error ? rawErr : new Error(String(rawErr || 'Transfer failed'));
        sink.handleError(err)
          .catch(() => {})
          .finally(() => {
            const keepPartial = hasValidResumeCheckpoint();
            if (isQuotaError(err)) {
              showError("Transfer failed: Device disk is full.");
            } else {
              showError(`Transfer failed: ${err.message}`, { keepPartial });
            }
            try { dc.close(); } catch (_) {}
            if (pc) {
              try { pc.close(); } catch (_) {}
            }
            reject(err);
          });
      };

      sink.setCancelHandler((cancelErr) => {
        failTransfer(cancelErr || new Error('Download cancelled by user'));
      });

      const sendOffset = () => {
        if (offsetSent) return;
        offsetSent = true;
        try {
          dc.send(`OFFSET:${sink.initialOffset}`);
        } catch (err) {
          console.error('Error sending OFFSET:', err);
        }
      };

      if (dc.readyState === 'open') {
        sendOffset();
      } else {
        if (typeof dc.addEventListener === 'function') {
          dc.addEventListener('open', sendOffset, { once: true });
        }
        if (dc.readyState === 'open') {
          sendOffset();
        }
      }

      const chunkQueue = new SequentialChunkQueue({
        highWatermark: 16 * 1024 * 1024,
        lowWatermark: 4 * 1024 * 1024,
        dataChannel: dc,
        onError: (err) => {
          failTransfer(err);
        },
        writeHandler: async (chunk) => {
          if (webrtcHasher) webrtcHasher.update(chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk));
          await sink.write(chunk);
          if (totalBytes > 0) {
            updateProgress(receivedBytes / totalBytes);
            updateDLStats(receivedBytes, totalBytes);
            updateSpeed(receivedBytes);
          }
        }
      });
      webrtcQueue = chunkQueue;
      const frameParser = decryptionKey ? new AESGCMFrameParser(decryptionKey, (decValue) => {
        chunkQueue.enqueue(decValue);
      }) : null;
      // The sender sends "SHA256:<hex>" of the whole file just before "EOF".
      let senderDigest = null;

      dc.onmessage = (e) => {
        lastDataAt = Date.now();
        if (typeof e.data === 'string' && e.data === 'EOF') {
          eofReceived = true;
        }
        msgChain = msgChain.then(async () => {
          if (transferFailed) {
            return;
          }
          if (typeof e.data === 'string') {
            if (e.data.startsWith('SHA256:')) {
              const hex = e.data.slice(7).trim();
              if (/^[0-9a-fA-F]{64}$/.test(hex)) senderDigest = hex;
              return;
            }
            if (e.data === "EOF") {
              if (frameParser) await frameParser.finish();
              chunkQueue.enqueueEOF();
              try {
                await chunkQueue.drain();
              } catch (drainErr) {
                // Handled in chunkQueue onError callback
                return;
              }
              if (totalBytes > 0 && receivedBytes < totalBytes) {
                throw new Error(`Connection closed prematurely. Received ${formatBytes(receivedBytes)} of ${formatBytes(totalBytes)}.`);
              }
              webrtcIntegrity = await sink.complete({ hasher: webrtcHasher, senderDigest });
              resolve();
            }
            return;
          }

          const value = new Uint8Array(e.data);

          if (decryptionKey) {
            await frameParser.push(value);
          } else {
            chunkQueue.enqueue(value);
          }
        }).catch((err) => {
          failTransfer(err);
        });
      };

      dc.onerror = () => failOver('direct channel error');
      dc.onclose = () => {
        if (!eofReceived && !sink.completed) {
          failOver('direct channel closed early');
        }
      };
    });
    } catch (err) {
      if (err instanceof WebRTCFailoverError) {
        try { dc.close(); } catch (_) {}
        try { pc.close(); } catch (_) {}
        if (webrtcQueue) await webrtcQueue.abandon();
        await releaseStorageForFailover(sink);
        checkResumeState();
        err.resumeFrom = initialOffset;
      }
      throw err;
    } finally {
      if (stallWatch) clearInterval(stallWatch);
    }

    const modeDesc = sink.getModeDescription();
    showDone(currentFile.name, currentFile.size, modeDesc, webrtcIntegrity);
    pc.close();
  }
}

// ── WebRTC Buffer Backpressure Helper ─────────────────────────────────────────
/**
 * Helper function to wait for WebRTC DataChannel bufferedAmount to drop <= targetThreshold.
 * Attaches the 'bufferedamountlow' listener and immediately re-evaluates bufferedAmount before awaiting,
 * supplemented by a polling fallback to prevent race conditions during buffer drains.
 */
function waitForDataChannelBuffer(dc, targetThreshold = 1024 * 1024, lowThreshold = 512 * 1024, pollMs = 250) {
  if (!dc || dc.readyState === 'closed' || dc.readyState === 'closing') {
    return Promise.reject(new Error("Data channel is closed or closing"));
  }
  if (dc.readyState !== undefined && dc.readyState !== 'open') {
    return Promise.reject(new Error("Data channel is no longer open"));
  }

  const threshold = lowThreshold !== undefined && lowThreshold !== null ? lowThreshold : targetThreshold;
  try {
    dc.bufferedAmountLowThreshold = threshold;
  } catch (e) {}

  if (dc.bufferedAmount <= targetThreshold) {
    return Promise.resolve();
  }

  return new Promise((resolve, reject) => {
    let timer = null;
    let settled = false;

    const cleanup = () => {
      if (timer !== null) {
        clearInterval(timer);
        timer = null;
      }
      try {
        if (dc && typeof dc.removeEventListener === 'function') {
          try { dc.removeEventListener('bufferedamountlow', onBufferedAmountLow); } catch (e) {}
          try { dc.removeEventListener('close', onClose); } catch (e) {}
          try { dc.removeEventListener('error', onClose); } catch (e) {}
        }
      } catch (e) {}
    };

    const onBufferedAmountLow = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve();
    };

    const onClose = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new Error("Data channel is closed or closing"));
    };

    try {
      if (dc && typeof dc.addEventListener === 'function') {
        dc.addEventListener('bufferedamountlow', onBufferedAmountLow);
        dc.addEventListener('close', onClose);
        dc.addEventListener('error', onClose);
      }
    } catch (e) {}

    // Immediately re-evaluate bufferedAmount after attaching listener
    if (dc.bufferedAmount <= threshold) {
      if (!settled) {
        settled = true;
        cleanup();
        return resolve();
      }
      return;
    }

    // Polling fallback to check for buffer drain or closed channel
    timer = setInterval(() => {
      if (settled) return;
      if (!dc || dc.readyState === 'closed' || dc.readyState === 'closing') {
        onClose();
        return;
      }
      if (dc.readyState !== undefined && dc.readyState !== 'open') {
        settled = true;
        cleanup();
        reject(new Error("Data channel is no longer open"));
        return;
      }
      if (dc.bufferedAmount <= threshold) {
        settled = true;
        cleanup();
        resolve();
      }
    }, pollMs);
  });
}

function waitForBufferedAmountLow(dc, targetThreshold = 0, lowWatermark = 0, pollMs = 250) {
  let threshold = targetThreshold;
  let effectivePollMs = 250;

  if (typeof lowWatermark === 'number' && lowWatermark > 1000 && lowWatermark < targetThreshold) {
    threshold = lowWatermark;
    if (typeof pollMs === 'number' && pollMs > 0 && pollMs <= 1000) {
      effectivePollMs = pollMs;
    }
  } else if (typeof lowWatermark === 'number' && lowWatermark > 0 && lowWatermark <= 1000) {
    effectivePollMs = lowWatermark;
  }

  return waitForDataChannelBuffer(dc, threshold, threshold, effectivePollMs);
}

// ── Phone-to-Laptop Upload Handler ───────────────────────────────────────────
async function uploadFileP2P(file, dc = webrtcDataChannel) {
  if (!dc || dc.readyState !== 'open') {
    throw new Error("Data channel is not open");
  }

  dc.send("UPLOAD_META:" + file.name + ":" + file.size);
  const dlLabelEl = document.getElementById('dl-label');
  if (dlLabelEl) dlLabelEl.textContent = "Uploading to Laptop…";
  setState('downloading');
  startTime = Date.now();
  receivedBytes = 0;
  updateProgress(0);

  const chunkSize = 65536;
  let offset = 0;
  const total = file.size;

  while (offset < total) {
    const chunkBlob = file.slice(offset, offset + chunkSize);
    const chunkBuffer = await new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result);
      reader.onerror = reject;
      reader.readAsArrayBuffer(chunkBlob);
    });

    await waitForDataChannelBuffer(dc, 1024 * 1024, 512 * 1024);
    dc.send(chunkBuffer);
    offset += chunkBuffer.byteLength;

    updateProgress(offset / total);
    updateDLStats(offset, total);
    updateSpeed(offset);
  }

  await waitForDataChannelBuffer(dc, 0, 0);
  dc.send("UPLOAD_EOF");
  showDone(file.name, file.size, "WebRTC P2P Upload");
}

async function handleUploadFile(e) {
  const file = e.target.files[0];
  if (!file) return;

  if (transferMode === 'webrtc' && webrtcDataChannel && webrtcDataChannel.readyState === 'open') {
    try {
      await uploadFileP2P(file, webrtcDataChannel);
    } catch (err) {
      showError(`WebRTC upload failed: ${err.message || String(err)}`);
    }
  } else {
    if (isRelayReverseUploadDisabled()) {
      showError("Relay reverse upload is disabled until end-to-end encryption is available. Use direct WebRTC or LAN HTTP.");
      return;
    }

    const xhr = new XMLHttpRequest();
    const formData = new FormData();
    formData.append('file', file);

    document.getElementById('dl-label').textContent = "Uploading to Laptop…";
    setState('downloading');
    startTime = Date.now();
    updateProgress(0);

    xhr.upload.onprogress = (event) => {
      if (event.lengthComputable) {
        updateProgress(event.loaded / event.total);
        updateDLStats(event.loaded, event.total);
        updateSpeed(event.loaded);
      }
    };

    xhr.onload = () => {
      if (xhr.status === 200) {
        showDone(file.name, file.size, "HTTP Upload");
      } else {
        showError("Upload failed with status: " + xhr.status);
      }
    };

    xhr.onerror = () => {
      showError("Upload failed due to network error.");
    };

    xhr.open('POST', apiPath('/api/upload'), true);
    const uploadToken = getSessionToken();
    if (uploadToken) {
      xhr.setRequestHeader('X-Beam-Token', uploadToken);
      xhr.setRequestHeader('Authorization', 'Bearer ' + uploadToken);
    }
    xhr.send(formData);
  }
}

// ── Helpers ───────────────────────────────────────────────────────────────────
function renderFileCard(meta) {
  document.getElementById('file-name').textContent = meta.name;
  document.getElementById('file-size').textContent = formatBytes(meta.size);
  document.getElementById('file-mime').textContent = mimeLabel(meta.mime);
  document.getElementById('file-icon-wrap').innerHTML = mimeIcon(meta.mime);
  const fastWarning = document.getElementById('fast-warning');
  if (fastWarning) fastWarning.classList.toggle('hidden', !isFastLink());
}

function triggerSave(blob, name) {
  const urlApi = (typeof window !== 'undefined' && window.URL && typeof window.URL.createObjectURL === 'function')
    ? window.URL
    : URL;
  let url;
  try {
    url = urlApi.createObjectURL(blob);
  } catch (err) {
    if (blob && !(blob instanceof Blob)) {
      url = 'blob:mock-' + encodeURIComponent(name || 'download');
    } else {
      throw err;
    }
  }
  triggerSaveURL(url, name);
  const revokeTimer = setTimeout(() => {
    try { urlApi.revokeObjectURL(url); } catch (_) {}
  }, 60000);
  if (revokeTimer && typeof revokeTimer.unref === 'function') revokeTimer.unref();
}

function triggerSaveURL(url, name) {
  const a = Object.assign(document.createElement('a'), { href: url, download: name, target: '_blank', rel: 'noopener' });
  document.body.appendChild(a);
  a.click();
  const removeTimer = setTimeout(() => {
    if (a.parentNode) {
      a.parentNode.removeChild(a);
    }
  }, 5000);
  if (removeTimer && typeof removeTimer.unref === 'function') removeTimer.unref();
}

function appendTerminalText(text) {
  if (virtualViewer) virtualViewer.append(text);
  receivedBytes += text.length;
}

// integrity is 'match' (the SHA-256 of the saved file equals the sender's),
// 'unchecked', or undefined where a check does not apply (uploads, live logs).
function showDone(name, size, mode, integrity) {
  clearResumeCheckpoint();
  initialOffset = 0;
  lastSavedOffset = 0;
  const verifyBox = document.getElementById('verify-box');
  if (verifyBox) verifyBox.classList.add('hidden');
  const kicker = document.querySelector('#state-done .kicker');
  if (kicker) kicker.textContent = 'Finished';
  if (!isPhotoBundle(currentFile)) {
    document.getElementById('photo-results')?.classList.add('hidden');
  }
  const doneSub = document.getElementById('done-sub');
  if (doneSub) doneSub.textContent = `${name} · ${formatBytes(size)}`;
  const elapsed = ((Date.now() - startTime) / 1000).toFixed(1);
  const speed   = formatBytes(size / (elapsed || 1)) + '/s';
  const doneMeta = document.getElementById('done-meta');
  if (doneMeta) {
    doneMeta.innerHTML = `<span>${mode}</span><span>${elapsed}s · avg ${speed}</span>`;
    if (integrity === 'match' || integrity === 'unchecked') {
      const check = document.createElement('span');
      check.id = 'done-integrity';
      check.dataset.integrity = integrity;
      check.textContent = integrity === 'match'
        ? 'SHA-256 matches the sender\'s file'
        : 'SHA-256 not checked';
      doneMeta.appendChild(check);
    }
  }

  const doneTitle = document.getElementById('done-title');
  const doneShare = document.getElementById('done-share-container');

  if (mode.includes("Upload")) {
    if (doneTitle) doneTitle.textContent = "File Shared Successfully!";
    
    // Create sharing link pointing to the active server while preserving auth params
    const shareURLObj = new URL((window.location && window.location.origin && window.location.origin !== 'null') ? window.location.origin : 'http://localhost');
    const curParams = new URLSearchParams((window.location && window.location.search) || '');
    for (const key of ['token', 't', 's', 'local', 'backend']) {
      const val = curParams.get(key);
      if (val) shareURLObj.searchParams.set(key, val);
    }
    if (transferMode === 'webrtc') {
      shareURLObj.searchParams.set('mode', 'webrtc');
    }
    const shareLink = shareURLObj.search ? shareURLObj.toString() : shareURLObj.origin;
    currentShareURL = shareLink;

    // Render into the visible canvas, with the image as an automatic fallback.
    renderQRElements(shareLink, 'done-qr-canvas', 'done-qr-img');
    
    if (doneShare) doneShare.classList.remove('hidden');
  } else {
    if (doneTitle) doneTitle.textContent = "Transfer complete";
    if (doneShare) doneShare.classList.add('hidden');
  }

  setState('done');
}

function showError(msg, { keepPartial = false } = {}) {
  setDownloadNotice('');
  if (keepPartial && hasValidResumeCheckpoint()) {
    if (diskWritableStream && typeof diskWritableStream.close === 'function') {
      Promise.resolve(diskWritableStream.close()).catch(() => {});
    }
    diskWritableStream = null;
    diskFileHandle = null;
    const errEl = document.getElementById('error-msg');
    if (errEl) errEl.textContent = msg;
    setState('error');
    return;
  }
  clearResumeCheckpoint();
  if (activeStorageSink && activeStorageSink.backend === 'sw') {
    activeStorageSink.abort(msg || 'Transfer error');
  }
  if (diskWritableStream) {
    if (typeof diskWritableStream.abort === 'function') {
      Promise.resolve(diskWritableStream.abort()).catch(() => {});
    }
    diskWritableStream = null;
    diskFileHandle = null;
  }
  if (useIndexedDB) {
    clearIDB().catch(console.error);
  }
  const targetOpfsName = (useOPFS && diskFileHandle && diskFileHandle.name) ? diskFileHandle.name : activeOpfsFileName;
  cleanupOPFSFiles(targetOpfsName).catch(() => {});
  receivedChunks = [];
  const errEl = document.getElementById('error-msg');
  if (errEl) errEl.textContent = msg;
  setState('error');
}

// ── Progress ──────────────────────────────────────────────────────────────────
function updateProgress(fraction) {
  const pct    = Math.round(fraction * 100);
  const circle = document.getElementById('progress-circle');
  const label  = document.getElementById('progress-pct');
  const wrap   = document.getElementById('progress-wrap');
  if (circle) circle.style.strokeDashoffset = CIRCUMFERENCE * (1 - fraction);
  if (label)  label.textContent = `${pct}%`;
  if (wrap)   wrap.setAttribute('aria-valuenow', pct);
}

function updateDLStats(received, total) {
  const el = document.getElementById('dl-stats');
  if (el) el.textContent = `${formatBytes(received)} / ${formatBytes(total)}`;
}

let lastSpeedSample = { t: 0, b: 0 };
function updateSpeed(received) {
  const now   = Date.now();
  const dt    = (now - lastSpeedSample.t) / 1000;
  if (dt < 0.5) return;
  const speed = (received - lastSpeedSample.b) / dt;
  lastSpeedSample = { t: now, b: received };
  const el = document.getElementById('dl-speed');
  if (el) el.textContent = formatBytes(speed) + '/s';
}

// ── Spotlight card effect ─────────────────────────────────────────────────────
function initSpotlight() {
  const card = document.getElementById('file-card');
  if (!card) return;
  card.addEventListener('mousemove', (e) => {
    const r = card.getBoundingClientRect();
    card.style.setProperty('--mouse-x', `${((e.clientX - r.left) / r.width * 100)}%`);
    card.style.setProperty('--mouse-y', `${((e.clientY - r.top)  / r.height * 100)}%`);
  });
}


// ── Format helpers ────────────────────────────────────────────────────────────
function formatBytes(bytes) {
  if (!bytes || bytes === 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.floor(Math.log(bytes) / Math.log(1024));
  return `${(bytes / Math.pow(1024, i)).toFixed(1)} ${units[i]}`;
}

function mimeLabel(mime) {
  const labels = {
    'application/pdf':'PDF','application/zip':'ZIP','application/gzip':'GZ',
    'application/x-tar':'TAR','video/mp4':'MP4','video/x-matroska':'MKV',
    'audio/mpeg':'MP3','image/png':'PNG','image/jpeg':'JPEG','image/gif':'GIF',
    'image/webp':'WEBP','text/plain':'TXT','text/markdown':'MD',
    'text/html':'HTML','application/json':'JSON','text/csv':'CSV',
  };
  return labels[mime] || 'FILE';
}

function mimeIcon(mime) {
  const a = `fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"`;
  if (mime?.startsWith('image/'))
    return `<svg width="32" height="32" viewBox="0 0 24 24" ${a} aria-hidden="true"><rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="8.5" cy="8.5" r="1.5"/><polyline points="21 15 16 10 5 21"/></svg>`;
  if (mime?.startsWith('video/'))
    return `<svg width="32" height="32" viewBox="0 0 24 24" ${a} aria-hidden="true"><polygon points="23 7 16 12 23 17 23 7"/><rect x="1" y="5" width="15" height="14" rx="2"/></svg>`;
  if (mime?.startsWith('audio/'))
    return `<svg width="32" height="32" viewBox="0 0 24 24" ${a} aria-hidden="true"><path d="M9 18V5l12-2v13"/><circle cx="6" cy="18" r="3"/><circle cx="18" cy="16" r="3"/></svg>`;
  if (mime === 'application/pdf')
    return `<svg width="32" height="32" viewBox="0 0 24 24" ${a} aria-hidden="true"><path d="M14 2H6a2 2 0 00-2 2v16a2 2 0 002 2h12a2 2 0 002-2V8z"/><polyline points="14 2 14 8 20 8"/></svg>`;
  if (mime?.includes('zip')||mime?.includes('tar')||mime?.includes('gzip'))
    return `<svg width="32" height="32" viewBox="0 0 24 24" ${a} aria-hidden="true"><path d="M21 16V8a2 2 0 00-1-1.73l-7-4a2 2 0 00-2 0l-7 4A2 2 0 003 8v8a2 2 0 001 1.73l7 4a2 2 0 002 0l7-4A2 2 0 0021 16z"/><polyline points="3.27 6.96 12 12.01 20.73 6.96"/><line x1="12" y1="22.08" x2="12" y2="12"/></svg>`;
  return `<svg width="32" height="32" viewBox="0 0 24 24" ${a} aria-hidden="true"><path d="M14 2H6a2 2 0 00-2 2v16a2 2 0 002 2h12a2 2 0 002-2V8z"/><polyline points="14 2 14 8 20 8"/></svg>`;
}


// ── Client-side QR helpers ────────────────────────────────────────────────────
function generateClientQRCodeDataURL(text) {
  return text ? generateQRCodeDataURL(text) : '';
}

function renderClientQRCode(text, imgElement) {
  if (!imgElement) return;
  imgElement.src = generateClientQRCodeDataURL(text);
  imgElement.classList.remove('hidden');
}


// ── Web Sender States & Functions ──
let senderFile = null;
let senderPeerConnection = null;
let senderFastMode = false; // "Fast · not private": plain relay, no WebRTC
let senderFileDigest = null; // hex SHA-256 of senderFile, Fast mode only
let senderDataChannel = null;
let senderSessionID = null;
let senderControlToken = null;
let isSenderPolling = false;
let senderPollController = null;
let senderPollGeneration = 0;
let senderShareGeneration = 0;
let senderCandidatePublishTimer = null;
let senderAborted = false;
let senderEncryptionKey = null;
// Set when the relay accepts the file body in several short requests.
let senderRelayDataChunks = false;
// How many numbered chunks the relay lets the sender keep in flight (0: the
// relay does not number chunks, send one at a time).
let senderRelayPipeline = 0;

function senderRelayHeaders(extra = {}, token = senderControlToken) {
  const headers = { ...extra };
  if (token) headers['X-Relay-Sender-Token'] = token;
  return headers;
}

// One file is sent as is; several are sent as a photo bundle, so they must
// all be photos.
async function handleSenderFiles(fileList) {
  const files = Array.from(fileList || []);
  if (files.length === 0) return;
  if (files.length === 1) {
    handleSenderFileSelect(files[0]);
    return;
  }
  try {
    handleSenderFileSelect(await buildPhotoBundleFile(files));
  } catch (err) {
    showSenderPickError(err.message);
  }
}

function showSenderPickError(text) {
  const el = document.getElementById('send-pick-error');
  if (el) {
    el.textContent = text;
    el.classList.remove('hidden');
  }
  setState('send-home');
}

function handleSenderFileSelect(file) {
  if (!file) return;
  senderFile = file;
  document.getElementById('send-pick-error')?.classList.add('hidden');
  const nameEl = document.getElementById('sender-file-name');
  if (nameEl) nameEl.textContent = file.name;
  const sizeEl = document.getElementById('sender-file-size');
  if (sizeEl) sizeEl.textContent = formatBytes(file.size);
  const iconEl = document.getElementById('sender-file-icon-wrap');
  if (iconEl) iconEl.innerHTML = mimeIcon(file.type);
  setState('send-ready');
}

async function startSenderSharing() {
  const shareGeneration = ++senderShareGeneration;
  if (senderCandidatePublishTimer !== null) {
    clearTimeout(senderCandidatePublishTimer);
    senderCandidatePublishTimer = null;
  }
  senderAborted = false;
  senderControlToken = null;
  setState('loading');
  setLoadingSub('Registering session on relay server…');

  const backend = getBackendURL();

  try {
    const regRes = await safeFetch(`${backend}/relay/register`, { method: 'POST' });
    if (!regRes.ok) throw new Error(`Register failed: HTTP ${regRes.status}`);
    const regData = await regRes.json();
    senderSessionID = regData.session;
    senderControlToken = regData.sender_token || null;
    senderRelayDataChunks = regData.data_chunks === '1';
    senderRelayPipeline = Math.max(0, parseInt(regData.data_pipeline, 10) || 0);
    const sessionID = senderSessionID;
    const controlToken = senderControlToken;
    const fast = typeof document !== 'undefined' && !!document.getElementById('sender-fast-mode')?.checked;
    senderFastMode = fast;
    const senderMeta = () => {
      const meta = {
        name: senderFile ? senderFile.name : 'file.bin',
        size: senderFile ? senderFile.size : 0,
        mime: (senderFile && senderFile.type) ? senderFile.type : 'application/octet-stream',
        relay_encrypted: !fast
      };
      // Chunked relay uploads carry position-bound frames and the file's SHA-256.
      if (!fast && senderRelayDataChunks) meta.frames = FRAME_FORMAT_BOUND;
      if (senderFile && senderFile.type === PHOTO_BUNDLE_MIME && senderFile.photoCount) {
        meta.kind = PHOTO_BUNDLE_KIND;
        meta.count = senderFile.photoCount;
      }
      // A plain session shows the relay the file anyway, so the digest can
      // be listed for the receiver to check a browser-managed download.
      if (fast && senderFileDigest) meta.sha256 = senderFileDigest;
      return meta;
    };
    senderFileDigest = null;

    const localCandidates = [];
    let senderStatePublished = false;
    const publishCandidateUpdate = () => {
      if (typeof window !== 'undefined' && window.__BEAM_TEST_ENV__) return;
      if (shareGeneration !== senderShareGeneration || senderSessionID !== sessionID) return;
      if (!senderStatePublished || senderCandidatePublishTimer !== null) return;
      senderCandidatePublishTimer = setTimeout(async () => {
        senderCandidatePublishTimer = null;
        if (shareGeneration !== senderShareGeneration || senderSessionID !== sessionID) return;
        try {
          await safeFetch(`${backend}/relay/state?session=${sessionID}`, {
            method: 'POST',
            headers: senderRelayHeaders({ 'Content-Type': 'application/json' }, controlToken),
            body: JSON.stringify({ candidates: localCandidates })
          });
        } catch (error) {
          console.warn('Unable to publish updated ICE candidates:', error);
        }
      }, 50);
    };

    if (!fast) {
    setLoadingSub('Creating WebRTC peer connection…');
    senderPeerConnection = new RTCPeerConnection({ iceServers: getIceServers({}) });
    senderPeerConnection.onicecandidate = (e) => {
      if (e.candidate) {
        localCandidates.push(e.candidate.toJSON());
      }
      publishCandidateUpdate();
    };

    senderDataChannel = senderPeerConnection.createDataChannel("beamshare", { ordered: true });
    setupSenderDataChannel();

    const offer = await senderPeerConnection.createOffer();
    await senderPeerConnection.setLocalDescription(offer);

    // Publish as soon as the first usable route is available. Later candidates
    // are pushed to the relay instead of blocking QR display.
    await waitForInitialICECandidate(
      senderPeerConnection,
      localCandidates,
      (typeof window !== 'undefined' && window.__BEAM_TEST_ENV__) ? 10 : 750,
      { preferPublic: true }
    );
    } else {
      senderPeerConnection = null;
      senderDataChannel = null;
    }

    setLoadingSub(fast ? 'Publishing the file details to the relay…' : 'Publishing SDP offer to relay…');
    const stateRes = await safeFetch(`${backend}/relay/state?session=${sessionID}`, {
      method: 'POST',
      headers: senderRelayHeaders({ 'Content-Type': 'application/json' }, controlToken),
      body: JSON.stringify({
        offer: senderPeerConnection ? senderPeerConnection.localDescription.sdp : '',
        candidates: localCandidates,
        meta: senderMeta()
      })
    });
    if (!stateRes.ok) throw new Error(`Publish state failed: HTTP ${stateRes.status}`);
    senderStatePublished = true;
    publishCandidateUpdate();
    if (fast && senderFile && !(typeof window !== 'undefined' && window.__BEAM_TEST_ENV__)) {
      const fileForDigest = senderFile;
      sha256OfBlob(fileForDigest).then(async (hex) => {
        if (shareGeneration !== senderShareGeneration || senderFile !== fileForDigest) return;
        senderFileDigest = hex;
        await safeFetch(`${backend}/relay/state?session=${sessionID}`, {
          method: 'POST',
          headers: senderRelayHeaders({ 'Content-Type': 'application/json' }, controlToken),
          body: JSON.stringify({ meta: senderMeta() })
        });
      }).catch((err) => console.warn('Could not publish the file digest:', err));
    }

    const baseOrigin = (window.location.origin && window.location.origin !== 'null') ? window.location.origin : 'http://localhost';
    const shareURL = new URL(baseOrigin);
    shareURL.searchParams.set('s', senderSessionID);
    // The receiver page derives the default relay from its own origin; only
    // name the backend when it differs, to keep the QR code less dense.
    const derivedBackend = baseOrigin.includes('vercel.app') ? 'https://beamshare.onrender.com' : baseOrigin;
    if (backend !== derivedBackend) shareURL.searchParams.set('backend', backend);
    if (fast) {
      // No key and no WebRTC: the receiver downloads the plain relay stream.
      shareURL.searchParams.set('fast', '1');
      senderEncryptionKey = null;
    } else {
    shareURL.searchParams.set('mode', 'webrtc');
    shareURL.searchParams.set('enc', 'all');

    // Generate AES-GCM Key
    senderEncryptionKey = await crypto.subtle.generateKey(
      { name: "AES-GCM", length: 256 },
      true,
      ["encrypt", "decrypt"]
    );
    const rawKey = await crypto.subtle.exportKey("raw", senderEncryptionKey);
    const keyB64 = btoa(String.fromCharCode.apply(null, new Uint8Array(rawKey)))
      .replace(/\+/g, '-')
      .replace(/\//g, '_')
      .replace(/=+/g, '');
    shareURL.hash = `k=${keyB64}`;
    }
    const fastNote = document.getElementById('send-fast-warning');
    if (fastNote) fastNote.classList.toggle('hidden', !fast);

    const urlInput = document.getElementById('send-url-input');
    if (urlInput) urlInput.value = shareURL.href;
    if (!renderQRElements(shareURL.href, 'send-qr-canvas', 'send-qr-img')) {
      throw new Error('Could not generate the sharing QR code');
    }
    
    document.getElementById('send-link-section')?.classList.remove('hidden');
    document.getElementById('send-progress-section')?.classList.add('hidden');
    const statusLabel = document.getElementById('send-status-label');
    if (statusLabel) statusLabel.textContent = "Waiting for receiver…";

    setMode('sender', fast ? 'Fast · not private' : 'P2P Sender Mode');
    setState('send-sharing');

    if (!(typeof window !== 'undefined' && window.__BEAM_TEST_ENV__)) {
      startSenderPolling(backend);
    }

  } catch (err) {
    console.error("startSenderSharing error:", err);
    showError(`Sender setup failed: ${err.message}`);
  }
}

let senderPaused = false;
const MAX_REVERSE_BUFFER_BYTES = 64 * 1024 * 1024;

function sanitizeReverseFilename(name) {
  let clean = String(name ?? '')
    .replace(/\0/g, '')
    .replace(/[\\/]/g, '/')
    .split('/')
    .pop() || '';
  clean = clean
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/[<>:"|?*]/g, '_')
    .trim();
  if (!clean || /^\.+$/.test(clean)) return 'upload.bin';
  return clean.slice(0, 255);
}

function setupSenderDataChannel(dc = senderDataChannel) {
  if (dc) {
    senderDataChannel = dc;
  }
  if (!senderDataChannel) return;
  const channel = senderDataChannel;

  channel.onopen = () => {
    console.log("WebRTC data channel is open!");
    document.getElementById('send-link-section')?.classList.add('hidden');
    document.getElementById('send-progress-section')?.classList.remove('hidden');
    const statusLabel = document.getElementById('send-status-label');
    if (statusLabel) statusLabel.textContent = "Connecting to peer…";
  };

  let reverseStream = null;
  let reverseFileHandle = null;
  let reverseReceived = 0;
  let reverseTotal = 0;
  let reverseName = "";
  let reverseChunks = [];
  let reverseBufferedBytes = 0;
  let reverseFailed = false;
  let reverseMessageChain = Promise.resolve();

  const handleReverseMessage = async (e) => {
    if (typeof e.data === 'string' && e.data.startsWith('UPLOAD_META:')) {
      const match = /^UPLOAD_META:(.*):(\d+)$/.exec(e.data);
      if (!match) throw new Error('Invalid reverse upload metadata');

      const total = Number(match[2]);
      if (!Number.isSafeInteger(total) || total < 0) {
        throw new Error('Invalid reverse upload size');
      }

      reverseFailed = false;
      reverseName = sanitizeReverseFilename(match[1]);
      reverseTotal = total;
      reverseReceived = 0;
      reverseBufferedBytes = 0;
      reverseChunks = [];
      reverseStream = null;
      reverseFileHandle = null;

      document.getElementById('send-link-section')?.classList.add('hidden');
      document.getElementById('send-progress-section')?.classList.remove('hidden');
      document.getElementById('send-status-label').textContent = "Receiving P2P file…";

      if (typeof window.showSaveFilePicker === 'function') {
        try {
          reverseFileHandle = await window.showSaveFilePicker({ suggestedName: reverseName });
          reverseStream = await reverseFileHandle.createWritable();
        } catch (err) {
          console.warn("Save file picker cancelled or failed", err);
        }
      }
      if (!reverseStream && reverseTotal > MAX_REVERSE_BUFFER_BYTES) {
        throw new Error(`Reverse transfer is too large for browser memory (${formatBytes(MAX_REVERSE_BUFFER_BYTES)} limit)`);
      }
      return;
    }

    if (reverseFailed) return;

    if (e.data === 'UPLOAD_EOF') {
      if (reverseTotal !== reverseReceived) {
        throw new Error(`Reverse transfer ended at ${formatBytes(reverseReceived)} of ${formatBytes(reverseTotal)}`);
      }
      if (reverseStream) {
        await reverseStream.close();
      } else {
        const blob = new Blob(reverseChunks);
        triggerSave(blob, reverseName);
      }
      reverseChunks = [];
      reverseBufferedBytes = 0;
      reverseFileHandle = null;
      reverseStream = null;
      document.getElementById('send-status-label').textContent = "Reverse Transfer Complete!";
      return;
    }

    if (!(e.data instanceof ArrayBuffer) && !ArrayBuffer.isView(e.data)) {
      throw new Error('Invalid reverse upload chunk');
    }
    const chunk = new Uint8Array(e.data.buffer || e.data, e.data.byteOffset || 0, e.data.byteLength);
    if (!reverseName) throw new Error('Reverse upload metadata missing');
    if (reverseReceived + chunk.byteLength > reverseTotal) {
      throw new Error('Reverse upload exceeded declared size');
    }
    if (reverseStream) {
      await reverseStream.write(chunk);
    } else {
      reverseBufferedBytes += chunk.byteLength;
      if (reverseBufferedBytes > MAX_REVERSE_BUFFER_BYTES) {
        throw new Error(`Reverse transfer is too large for browser memory (${formatBytes(MAX_REVERSE_BUFFER_BYTES)} limit)`);
      }
      reverseChunks.push(chunk);
    }
    reverseReceived += chunk.byteLength;

    const progressCircle = document.getElementById('send-progress-circle');
    const progressPct = document.getElementById('send-progress-pct');
    const statsEl = document.getElementById('send-stats');

    if (reverseTotal > 0) {
      const progress = reverseReceived / reverseTotal;
      if (progressPct) progressPct.textContent = `${Math.round(progress * 100)}%`;
      if (progressCircle) {
        progressCircle.style.strokeDashoffset = 263.9 - (263.9 * progress);
      }
      if (statsEl) statsEl.textContent = `${formatBytes(reverseReceived)} / ${formatBytes(reverseTotal)}`;
    }
  };

  const queueReverseMessage = (e) => {
    reverseMessageChain = reverseMessageChain.then(() => handleReverseMessage(e)).catch(async (err) => {
      reverseFailed = true;
      reverseChunks = [];
      reverseBufferedBytes = 0;
      if (reverseStream && typeof reverseStream.abort === 'function') {
        try { await reverseStream.abort(); } catch (_) {}
      }
      reverseStream = null;
      reverseFileHandle = null;
      console.error("Reverse WebRTC upload failed:", err);
      try { channel.close(); } catch (_) {}
      showError(`Reverse transfer failed: ${err.message || String(err)}`);
    });
    return reverseMessageChain;
  };

  channel.onmessage = async (e) => {
    if (typeof e.data === 'string') {
      if (e.data.startsWith('OFFSET:')) {
        const rawOffset = e.data.slice('OFFSET:'.length).trim();
        const offset = /^\d+$/.test(rawOffset) ? Number(rawOffset) : NaN;
        try {
          if (!senderFile) {
            throw new Error('No file selected for transfer');
          }
          if (!Number.isSafeInteger(offset) || offset < 0 || offset > senderFile.size) {
            throw new Error(`Invalid transfer offset: ${rawOffset || e.data}`);
          }
          const statusLabel = document.getElementById('send-status-label');
          if (statusLabel) statusLabel.textContent = "Uploading file…";
          await sendWebRTCFile(offset, channel);
        } catch (err) {
          console.error("WebRTC streaming failed:", err);
          if (senderDataChannel) {
            try { senderDataChannel.close(); } catch (_) {}
          }
          if (channel && channel !== senderDataChannel) {
            try { channel.close(); } catch (_) {}
          }
          if (!senderAborted) {
            showError(`WebRTC transfer failed: ${err.message || String(err)}`);
          }
        }
      } else if (e.data === 'PAUSE') {
        senderPaused = true;
      } else if (e.data === 'RESUME') {
        senderPaused = false;
      } else if (e.data.startsWith('UPLOAD_META:')) {
        await queueReverseMessage(e);
      } else if (e.data === 'UPLOAD_EOF') {
        await queueReverseMessage(e);
      }
    } else {
      await queueReverseMessage(e);
    }
  };

  channel.onclose = () => {
    console.log("Data channel closed");
  };
}

async function sendWebRTCFile(initialOffset = 0, dc = senderDataChannel, pc = senderPeerConnection) {
  senderPaused = false;
  const WEBRTC_FRAME_OVERHEAD = 32;
  let chunkSize = 32768;
  const activePC = pc || senderPeerConnection;
  const maxMessageSize = activePC && activePC.sctp ? activePC.sctp.maxMessageSize : undefined;
  if (typeof maxMessageSize === 'number' && Number.isFinite(maxMessageSize) && maxMessageSize > 0) {
    if (maxMessageSize <= WEBRTC_FRAME_OVERHEAD) {
      throw new Error(`SCTP maxMessageSize (${maxMessageSize}) is too small for encrypted frames`);
    }
    chunkSize = Math.min(chunkSize, Math.floor(maxMessageSize) - WEBRTC_FRAME_OVERHEAD);
  }
  let offset = initialOffset;
  const total = senderFile.size;

  const progressCircle = document.getElementById('send-progress-circle');
  const progressPct = document.getElementById('send-progress-pct');
  const statsEl = document.getElementById('send-stats');

  while (offset < total && !senderAborted) {
    if (!dc || dc.readyState !== 'open') {
      throw new Error("Data channel is no longer open");
    }

    const chunkBlob = senderFile.slice(offset, offset + chunkSize);
    const chunkBuffer = await new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result);
      reader.onerror = reject;
      reader.readAsArrayBuffer(chunkBlob);
    });

    while ((dc && dc.bufferedAmount > 1024 * 1024) || senderPaused) {
      if (!dc || dc.readyState !== 'open') throw new Error("Data channel is no longer open");
      if (dc.bufferedAmount > 1024 * 1024) {
        await waitForDataChannelBuffer(dc, 1024 * 1024, 512 * 1024);
      } else if (senderPaused) {
        await new Promise(resolve => setTimeout(resolve, 10));
      }
    }

    let payload;
    if (senderEncryptionKey) {
      const nonce = crypto.getRandomValues(new Uint8Array(12));
      const ciphertext = await crypto.subtle.encrypt(
        { name: "AES-GCM", iv: nonce },
        senderEncryptionKey,
        chunkBuffer
      );
      const frameLen = 12 + ciphertext.byteLength;
      payload = new Uint8Array(4 + frameLen);
      const dv = new DataView(payload.buffer);
      dv.setUint32(0, frameLen, false); // Big endian
      payload.set(nonce, 4);
      payload.set(new Uint8Array(ciphertext), 4 + 12);
    } else {
      payload = chunkBuffer;
    }

    dc.send(payload);
    offset += chunkBuffer.byteLength;

    const progress = offset / total;
    if (progressPct) progressPct.textContent = `${Math.round(progress * 100)}%`;
    if (progressCircle) {
      const strokeDashoffset = 263.9 - (263.9 * progress);
      progressCircle.style.strokeDashoffset = strokeDashoffset;
    }
    if (statsEl) {
      statsEl.textContent = `${formatBytes(offset)} / ${formatBytes(total)}`;
    }
  }

  if (senderAborted) return;

  if (dc) {
    await waitForBufferedAmountLow(dc, 0);
    if (senderAborted) return;
    dc.send("EOF");
  }
  const statusLabel = document.getElementById('send-status-label');
  if (statusLabel) statusLabel.textContent = "Transfer Complete!";
}

function unwrapSenderAnswer(rawAnswer) {
  if (!rawAnswer) return null;
  if (typeof rawAnswer === 'string') {
    const trimmed = rawAnswer.trim();
    if (!trimmed) return null;
    try {
      const parsed = JSON.parse(trimmed);
      if (typeof parsed === 'string') {
        return parsed.trim() ? { type: 'answer', sdp: parsed } : null;
      }
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        if (typeof parsed.sdp === 'string' && parsed.sdp.trim()) {
          return { type: parsed.type || 'answer', sdp: parsed.sdp };
        }
      }
      return null;
    } catch (parseErr) {
      if (trimmed.startsWith('{') || trimmed.startsWith('[') || trimmed.startsWith('"')) {
        return null;
      }
      return { type: 'answer', sdp: rawAnswer };
    }
  }
  if (typeof rawAnswer === 'object' && !Array.isArray(rawAnswer)) {
    if (typeof rawAnswer.sdp === 'string' && rawAnswer.sdp.trim()) {
      return { type: rawAnswer.type || 'answer', sdp: rawAnswer.sdp };
    }
  }
  return null;
}

async function startSenderPolling(backend = getBackendURL(), pc = senderPeerConnection) {
  if (isSenderPolling) return;
  if (pc) {
    senderPeerConnection = pc;
  }
  const pollSessionID = senderSessionID;
  const pollToken = senderControlToken;
  const pollGeneration = ++senderPollGeneration;
  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  senderPollController = controller;
  const isCurrentPoll = () => isSenderPolling && !senderAborted &&
    senderPollGeneration === pollGeneration && senderSessionID === pollSessionID;
  const waitForPollDelay = (delayMs) => new Promise((resolve) => {
    let timer;
    const finish = () => {
      clearTimeout(timer);
      if (controller) controller.signal.removeEventListener('abort', finish);
      resolve();
    };
    timer = setTimeout(finish, delayMs);
    if (controller) {
      if (controller.signal.aborted) {
        finish();
      } else {
        controller.signal.addEventListener('abort', finish, { once: true });
      }
    }
  });
  isSenderPolling = true;
  let senderRestarts = 0;

  try {
    while (isCurrentPoll()) {
      let pollRes;
      try {
        const pollOptions = { headers: senderRelayHeaders({}, pollToken) };
        if (controller) pollOptions.signal = controller.signal;
        pollRes = await safeFetch(`${backend}/relay/poll?session=${pollSessionID}`, pollOptions);
      } catch (err) {
        if (!isCurrentPoll() || err?.name === 'AbortError') break;
        console.warn("Polling error:", err);
        await waitForPollDelay(2000);
        continue;
      }
      if (!isCurrentPoll()) break;

      if (!pollRes.ok) {
        if (pollRes.status === 404 || pollRes.status === 410) {
          break;
        }
        await waitForPollDelay(2000);
        continue;
      }

      let data;
      try {
        data = await pollRes.json();
      } catch (err) {
        if (!isCurrentPoll()) break;
        console.warn("Polling response error:", err);
        await waitForPollDelay(2000);
        continue;
      }
      if (!isCurrentPoll()) break;
      if (data.action === 'answer') {
        try {
          const answerDesc = unwrapSenderAnswer(data.answer);
          if (!answerDesc || !answerDesc.sdp || !answerDesc.sdp.trim()) {
            throw new Error('Missing or empty SDP in WebRTC answer');
          }
          if (!senderPeerConnection) {
            throw new Error('Sender peer connection is not initialized');
          }
          const remoteDesc = typeof RTCSessionDescription === 'function'
            ? new RTCSessionDescription(answerDesc)
            : answerDesc;
          await senderPeerConnection.setRemoteDescription(remoteDesc);
        } catch (answerErr) {
          console.warn("Invalid WebRTC answer:", answerErr);
        }
      } else if (data.action === 'download') {
        if (!isCurrentPoll()) break;
        document.getElementById('send-link-section').classList.add('hidden');
        document.getElementById('send-progress-section').classList.remove('hidden');
        document.getElementById('send-status-label').textContent = "Sending via relay…";
        const outcome = await streamFileToHTTP(backend, pollSessionID, pollToken, Number(data.offset) > 0 ? Number(data.offset) : 0);
        if (outcome === 'restart' && ++senderRestarts <= SENDER_MAX_RESTARTS) continue;
        if (outcome === 'restart') { showError('HTTP upload failed: the receiver kept reconnecting.'); break; }
        // Everything the relay confirmed may still be on its way: a receiver
        // that lost the connection asks again, so keep answering until the
        // session ends or sharing is stopped.
        if (outcome === 'done') { await waitForPollDelay(500); continue; }
        break;
      } else if (data.action === 'upload') {
        if (!isCurrentPoll()) break;
        document.getElementById('send-link-section').classList.add('hidden');
        document.getElementById('send-progress-section').classList.remove('hidden');
        document.getElementById('send-status-label').textContent = "Receiving file from relay…";
        await receiveFileFromHTTP(backend, data.filename, pollSessionID, pollToken);
        break;
      } else {
        await waitForPollDelay(1000);
      }
    }
  } finally {
    if (senderPollController === controller) senderPollController = null;
    if (senderPollGeneration === pollGeneration) isSenderPolling = false;
  }
}

async function streamFileToHTTP(backend, sessionID = senderSessionID, relayToken = senderControlToken, startOffset = 0) {
  const progressCircle = document.getElementById('send-progress-circle');
  const progressPct = document.getElementById('send-progress-pct');
  const statsEl = document.getElementById('send-stats');

  try {
    const chunkSize = 64 * 1024;
    const totalSize = senderFile.size;
    let uploadedBytes = 0;

    const updateUploadUI = (loaded, total) => {
      const progress = total > 0 ? loaded / total : 1;
      if (progressPct) progressPct.textContent = `${Math.round(progress * 100)}%`;
      if (progressCircle) {
        const strokeDashoffset = 263.9 - (263.9 * progress);
        progressCircle.style.strokeDashoffset = strokeDashoffset;
      }
      if (statsEl) {
        statsEl.textContent = `${formatBytes(loaded)} / ${formatBytes(total)}`;
      }
    };

    if (senderRelayDataChunks && typeof fetch === 'function') {
      await sendFileToRelayInChunks(backend, sessionID, relayToken, updateUploadUI, senderRelayPipeline, { fullWindow: senderFastMode, startOffset, bound: senderRelayDataChunks && !!senderEncryptionKey });
      if (!senderAborted) document.getElementById('send-status-label').textContent = "Transfer Complete!";
      return 'done';
    }

    // Older relays take the whole file in one request. The hosting edge holds
    // that request until it ends, so the receiver sees nothing until then.
    // ReadableStream support alone does not imply streamed request-body support
    // (notably in Safari and older Firefox/Chromium releases).
    if (supportsStreamingRequestBodies() && typeof fetch === 'function') {
      let offset = 0;
      const stream = new ReadableStream({
        async pull(controller) {
          if (offset >= totalSize) {
            controller.close();
            return;
          }
          const slice = senderFile.slice(offset, Math.min(offset + chunkSize, totalSize));
          const plainBuf = await slice.arrayBuffer();
          offset += plainBuf.byteLength;
          uploadedBytes += plainBuf.byteLength;
          updateUploadUI(uploadedBytes, totalSize);

          if (senderEncryptionKey) {
            const nonce = crypto.getRandomValues(new Uint8Array(12));
            const cipherBuf = await crypto.subtle.encrypt(
              { name: "AES-GCM", iv: nonce },
              senderEncryptionKey,
              plainBuf
            );
            const frameLen = 12 + cipherBuf.byteLength;
            const frame = new Uint8Array(4 + frameLen);
            new DataView(frame.buffer).setUint32(0, frameLen, false);
            frame.set(nonce, 4);
            frame.set(new Uint8Array(cipherBuf), 16);
            controller.enqueue(frame);
          } else {
            controller.enqueue(new Uint8Array(plainBuf));
          }
        }
      });

      try {
        const res = await fetch(`${backend}/relay/data?session=${sessionID}`, {
          method: 'POST',
          headers: senderRelayHeaders({}, relayToken),
          body: stream,
          duplex: 'half'
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        document.getElementById('send-status-label').textContent = "Transfer Complete!";
        return;
      } catch (err) {
        if (!(err instanceof TypeError)) throw err;
        // A network error after bytes were sent is a failed transfer, not a
        // missing feature. Restarting from byte 0 would hide it.
        if (uploadedBytes > 0) throw err;
        console.warn('Streaming request bodies unavailable; using XHR fallback', err);
        uploadedBytes = 0;
        updateUploadUI(0, totalSize);
      }
    }

    // Fallback for browsers without ReadableStream request body support
    let payload = senderFile;
    if (senderEncryptionKey) {
      const frames = [];
      for (let offset = 0; offset < totalSize; offset += chunkSize) {
        const slice = senderFile.slice(offset, Math.min(offset + chunkSize, totalSize));
        const plainBuf = await slice.arrayBuffer();
        const nonce = crypto.getRandomValues(new Uint8Array(12));
        const cipherBuf = await crypto.subtle.encrypt(
          { name: "AES-GCM", iv: nonce },
          senderEncryptionKey,
          plainBuf
        );
        const frameLen = 12 + cipherBuf.byteLength;
        const frame = new Uint8Array(4 + frameLen);
        new DataView(frame.buffer).setUint32(0, frameLen, false);
        frame.set(nonce, 4);
        frame.set(new Uint8Array(cipherBuf), 16);
        frames.push(frame);
      }
      payload = new Blob(frames, { type: 'application/octet-stream' });
    }

    const xhr = new XMLHttpRequest();
    xhr.upload.onprogress = (e) => {
      if (e.lengthComputable) updateUploadUI(e.loaded, e.total);
    };

    const uploadPromise = new Promise((resolve, reject) => {
      xhr.onload = () => {
        if (xhr.status === 200) {
          document.getElementById('send-status-label').textContent = "Transfer Complete!";
          resolve();
        } else {
          reject(new Error(`HTTP ${xhr.status}`));
        }
      };
      xhr.onerror = () => reject(new Error("Network error during HTTP fallback upload"));
    });

    xhr.open('POST', `${backend}/relay/data?session=${sessionID}`, true);
    if (relayToken) xhr.setRequestHeader('X-Relay-Sender-Token', relayToken);
    xhr.send(payload);
    await uploadPromise;

  } catch (err) {
    if (err instanceof RelayReceiverReconnectedError && !senderAborted) {
      const label = document.getElementById('send-status-label');
      if (label) label.textContent = 'Receiver reconnected. Resuming…';
      return 'restart';
    }
    showError(`HTTP upload failed: ${err.message}`);
  }
}

const RELAY_FRAME_BYTES = 64 * 1024;
const RELAY_CHUNK_MIN_BYTES = 256 * 1024;
const RELAY_CHUNK_MAX_BYTES = 16 * 1024 * 1024;
const RELAY_CHUNK_MAX_PIPELINED_BYTES = 4 * 1024 * 1024;
const RELAY_CHUNK_TARGET_MS = 2000;
const RELAY_CHUNK_MAX_ATTEMPTS = 5;
const RELAY_WINDOW_GROW_AFTER = 3;
const RELAY_WINDOW_MIN_GAIN = 0.10;

// aad (optional) binds the frame to its place in the file (frame format 2).
async function encryptRelayFrame(plainBuf, aad = null) {
  if (!senderEncryptionKey) return new Uint8Array(plainBuf);
  const nonce = crypto.getRandomValues(new Uint8Array(12));
  const params = { name: "AES-GCM", iv: nonce };
  if (aad) params.additionalData = aad;
  const cipherBuf = await crypto.subtle.encrypt(params, senderEncryptionKey, plainBuf);
  const frameLen = 12 + cipherBuf.byteLength;
  const frame = new Uint8Array(4 + frameLen);
  new DataView(frame.buffer).setUint32(0, frameLen, false);
  frame.set(nonce, 4);
  frame.set(new Uint8Array(cipherBuf), 16);
  return frame;
}

// nextRelayChunkSize aims for about two seconds per request: long enough to
// hide the per-request round trip, short enough that progress keeps moving.
// While more than one chunk is in flight the size is capped lower, so the
// chunks kept for a resend stay small.
function nextRelayChunkSize(lastBytes, elapsedMs, windowSize = 1) {
  const limit = windowSize > 1 ? RELAY_CHUNK_MAX_PIPELINED_BYTES : RELAY_CHUNK_MAX_BYTES;
  const scaled = elapsedMs > 0 ? lastBytes * (RELAY_CHUNK_TARGET_MS / elapsedMs) : limit;
  const clamped = Math.min(limit, Math.max(RELAY_CHUNK_MIN_BYTES, scaled));
  return Math.max(RELAY_FRAME_BYTES, Math.floor(clamped / RELAY_FRAME_BYTES) * RELAY_FRAME_BYTES);
}

// RelayWindow decides how many chunks may be in flight (the same rules as
// relay.Window in Go). It starts at 1, plain stop-and-wait. After three chunks
// in a row succeed it allows one more, but only while each step raises the
// measured throughput by at least 10 %; a step that does not help is undone
// and growth stops. Any failure drops it back to 1.
class RelayWindow {
  constructor(max, now) {
    this.max = Math.max(1, max | 0);
    this.size = 1;
    this.frozen = false;
    this.prevRate = 0;
    this.reset(now);
  }
  reset(now) {
    this.streak = 0;
    this.levelAt = now;
    this.levelBytes = 0;
  }
  // Fast mode: start with every chunk the relay allows in flight. A failure
  // still drops back to one.
  startFull() {
    this.size = this.max;
    this.frozen = true;
  }
  success(bytes, now) {
    this.streak++;
    this.levelBytes += bytes;
    if (this.frozen || this.streak < RELAY_WINDOW_GROW_AFTER) return;
    const secs = (now - this.levelAt) / 1000;
    const rate = secs > 0 ? this.levelBytes / secs : 0;
    if (this.prevRate > 0 && rate < this.prevRate * (1 + RELAY_WINDOW_MIN_GAIN)) {
      this.size--;
      this.frozen = true;
      this.reset(now);
      return;
    }
    if (this.size >= this.max) {
      this.frozen = true;
      return;
    }
    this.prevRate = rate;
    this.size++;
    this.reset(now);
  }
  failure(now) {
    this.size = 1;
    this.frozen = false;
    this.prevRate = 0;
    this.reset(now);
  }
}

function isRetryableRelayStatus(status) {
  return [408, 429, 500, 502, 503, 504].includes(status);
}

// sendFileToRelayInChunks uploads the file as a series of short requests. The
// relay answers each one only after it has passed those bytes into the
// receiver's download, so progress counts what reached the receiver's
// connection, not what the browser has buffered.
//
// When the relay numbers chunks (maxWindow > 0), up to maxWindow requests may
// be in flight as RelayWindow allows, the next chunk is encrypted while the
// previous ones are on their way, and a chunk that fails is sent again (the
// relay drops a resend of a chunk it already wrote).
async function sendFileToRelayInChunks(backend, sessionID, relayToken, onProgress, maxWindow = senderRelayPipeline, options = {}) {
  const total = senderFile.size;
  const numbered = maxWindow > 0;
  const win = new RelayWindow(numbered ? maxWindow : 1, Date.now());
  if (options.fullWindow) win.startFull();
  // A receiver that came back asks for the file from where it stopped; the
  // stream then starts there and the relay is told so (offset=).
  const startOffset = Math.max(0, Math.min(options.startOffset || 0, total));
  let nextOffset = startOffset;
  let nextSeq = 0;
  let chunkBytes = RELAY_CHUNK_MIN_BYTES;
  let pipe = null;
  let confirmed = startOffset;
  let prepared = null;
  const inFlight = new Map();
  const resend = [];

  // Frame format 2: every frame is tied to its offset and the stream ends with
  // a frame holding the file's SHA-256, so the receiver can check the file. The
  // hash is taken in order as chunks are built; a stream that starts part-way
  // first hashes the part before it.
  const bound = !!options.bound && !!senderEncryptionKey;
  const hasher = bound ? new Sha256() : null;
  let prefixHashed = false;
  const hashPrefix = async () => {
    if (prefixHashed) return;
    prefixHashed = true;
    for (let o = 0; o < startOffset; o += 4 * 1024 * 1024) {
      const buf = await senderFile.slice(o, Math.min(o + 4 * 1024 * 1024, startOffset)).arrayBuffer();
      hasher.update(new Uint8Array(buf));
    }
  };
  const buildChunk = async (seq, start, end) => {
    const frames = [];
    if (hasher) await hashPrefix();
    for (let o = start; o < end; o += RELAY_FRAME_BYTES) {
      const plain = await senderFile.slice(o, Math.min(o + RELAY_FRAME_BYTES, end)).arrayBuffer();
      if (hasher) hasher.update(new Uint8Array(plain));
      frames.push(await encryptRelayFrame(plain, bound ? frameAAD(FRAME_AAD_DATA, o) : null));
    }
    if (hasher && end >= total) {
      frames.push(await encryptRelayFrame(hasher.digest(), frameAAD(FRAME_AAD_END, total)));
    }
    return { seq, plainBytes: end - start, last: end >= total, body: new Blob(frames, { type: 'application/octet-stream' }), attempts: 0 };
  };
  const prepareNext = () => {
    if (nextSeq > 0 && nextOffset >= total) return null;
    let size = chunkBytes;
    if (win.size > 1) size = Math.min(size, RELAY_CHUNK_MAX_PIPELINED_BYTES);
    if (options.maxChunkBytes) size = Math.min(size, options.maxChunkBytes);
    const start = nextOffset;
    const end = Math.min(start + size, total);
    nextOffset = end;
    return buildChunk(nextSeq++, start, end);
  };
  const send = async (ch, pipeID) => {
    const params = new URLSearchParams({ session: sessionID });
    if (numbered) params.set('seq', String(ch.seq));
    if (!ch.last) params.set('more', '1');
    if (pipeID) params.set('pipe', pipeID);
    else if (startOffset > 0) params.set('offset', String(startOffset));
    const started = Date.now();
    try {
      const res = await fetch(`${backend}/relay/data?${params}`, {
        method: 'POST',
        headers: senderRelayHeaders({ 'Content-Type': 'application/octet-stream' }, relayToken),
        body: ch.body
      });
      const headerPipe = res.headers && typeof res.headers.get === 'function' ? res.headers.get('X-Relay-Pipe') : null;
      return { ch, ok: res.ok, status: res.status, pipe: headerPipe, elapsed: Date.now() - started };
    } catch (err) {
      return { ch, ok: false, status: 0, error: err, elapsed: Date.now() - started };
    }
  };
  const lowestInFlight = () => (inFlight.size ? Math.min(...inFlight.keys()) : Infinity);

  while (true) {
    if (senderAborted) return;
    // A resend of an earlier chunk goes out even when the window is full: the
    // chunks after it are waiting at the relay for it.
    while (inFlight.size < win.size || (resend.length > 0 && resend[0].seq < lowestInFlight())) {
      let ch;
      if (resend.length > 0) {
        if (resend[0].seq > 0 && !pipe) break;
        ch = resend.shift();
      } else {
        if (!prepared) prepared = prepareNext();
        if (!prepared) break;
        if (nextSeq - 1 > 0 && !pipe && inFlight.size > 0) break; // later chunks name the pipe from the first answer
        ch = await prepared;
        prepared = null;
      }
      inFlight.set(ch.seq, send(ch, pipe));
    }
    // Encrypt the next chunk while the current ones are on their way.
    if (!prepared && inFlight.size > 0) prepared = prepareNext();

    if (inFlight.size === 0) {
      if (!prepared && resend.length === 0) return;
      if (resend.length > 0 && !pipe) throw new Error('Relay did not confirm the transfer stream');
      continue;
    }

    const res = await Promise.race(inFlight.values());
    inFlight.delete(res.ch.seq);
    if (senderAborted) return;
    const now = Date.now();

    if (res.ok) {
      if (!pipe) {
        pipe = res.pipe;
        if (!pipe && !res.ch.last) throw new Error('Relay did not confirm the transfer stream');
      }
      confirmed += res.ch.plainBytes;
      res.ch.body = null;
      win.success(res.ch.plainBytes, now);
      chunkBytes = nextRelayChunkSize(res.ch.plainBytes, res.elapsed, win.size);
      onProgress(confirmed, total);
      continue;
    }

    // 409: the receiver came back and asked again. 410: the relay lost the
    // receiver's stream before its new request arrived. Either way the sender
    // waits for that request (a gone session ends the poll instead).
    if (res.status === 409 || res.status === 410) throw new RelayReceiverReconnectedError('The receiver reconnected during the transfer.');
    const retryable = numbered && (res.status === 0 || isRetryableRelayStatus(res.status));
    if (!retryable) {
      if (res.error) throw res.error;
      throw new Error(`HTTP ${res.status}`);
    }
    res.ch.attempts++;
    if (res.ch.attempts >= RELAY_CHUNK_MAX_ATTEMPTS) {
      throw new Error(`Relay upload failed after ${res.ch.attempts} attempts (${res.error ? res.error.message : 'HTTP ' + res.status})`);
    }
    win.failure(now);
    resend.push(res.ch);
    resend.sort((a, b) => a.seq - b.seq);
    await new Promise((r) => setTimeout(r, Math.min(8000, 1000 * 2 ** (res.ch.attempts - 1))));
  }
}

function supportsStreamingRequestBodies() {
  if (typeof ReadableStream === 'undefined' || typeof Request === 'undefined') return false;
  try {
    let duplexAccessed = false;
    const request = new Request((typeof window !== 'undefined' && window.location) ? window.location.href : 'http://localhost/', {
      method: 'POST',
      body: new ReadableStream(),
      get duplex() {
        duplexAccessed = true;
        return 'half';
      }
    });
    return duplexAccessed && !request.headers.has('Content-Type');
  } catch (_) {
    return false;
  }
}

async function receiveFileFromHTTP(backend, filename, sessionID = senderSessionID, relayToken = senderControlToken) {
  const url = `${backend}/relay/pull?session=${sessionID}`;
  
  try {
    const useDiskStream = typeof window.showSaveFilePicker === 'function' && !(typeof navigator !== 'undefined' && navigator.webdriver);
    let writableStream = null;
    let fileHandle = null;
    
    if (useDiskStream) {
      try {
        fileHandle = await window.showSaveFilePicker({ suggestedName: filename });
        writableStream = await fileHandle.createWritable();
      } catch (e) {
        console.warn("Save file picker cancelled or failed", e);
      }
    }
    
    if (!writableStream) {
      // Fallback: direct download using an anchor tag which offloads streaming to the browser
      const a = document.createElement('a');
      a.href = url;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      document.getElementById('send-status-label').textContent = "Download started in browser!";
      return;
    }

    const res = await safeFetch(url, { headers: senderRelayHeaders({}, relayToken) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    
    document.getElementById('send-status-label').textContent = "Downloading file…";
    const reader = res.body.getReader();
    let received = 0;
    
    const progressCircle = document.getElementById('send-progress-circle');
    const progressPct = document.getElementById('send-progress-pct');
    const statsEl = document.getElementById('send-stats');
    const total = Number(res.headers.get('Content-Length')) || 0;

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      await writableStream.write(value);
      received += value.length;
      
      if (total > 0) {
        const progress = received / total;
        if (progressPct) progressPct.textContent = `${Math.round(progress * 100)}%`;
        if (progressCircle) {
          progressCircle.style.strokeDashoffset = 263.9 - (263.9 * progress);
        }
        if (statsEl) statsEl.textContent = `${formatBytes(received)} / ${formatBytes(total)}`;
      } else {
        if (statsEl) statsEl.textContent = formatBytes(received);
      }
    }
    await writableStream.close();
    document.getElementById('send-status-label').textContent = "Transfer Complete!";
  } catch (err) {
    showError(`HTTP download failed: ${err.message}`);
  }
}

function stopSenderSharing() {
  senderAborted = true;
  senderControlToken = null;
  isSenderPolling = false;
  senderPollGeneration++;
  senderShareGeneration++;
  if (senderPollController) {
    try { senderPollController.abort(); } catch (e) {}
    senderPollController = null;
  }
  if (senderCandidatePublishTimer !== null) {
    clearTimeout(senderCandidatePublishTimer);
    senderCandidatePublishTimer = null;
  }
  
  if (senderDataChannel) {
    try { senderDataChannel.close(); } catch(e){}
    senderDataChannel = null;
  }
  if (senderPeerConnection) {
    try { senderPeerConnection.close(); } catch(e){}
    senderPeerConnection = null;
  }
  
  resetState();
  switchTab('send');
}

function switchTab(tab) {
  const receiveBtn = document.getElementById('tab-receive');
  const sendBtn = document.getElementById('tab-send');
  if (tab === 'receive') {
    receiveBtn?.classList.add('active');
    sendBtn?.classList.remove('active');
    if (typeof window === 'undefined' || !window.__BEAM_TEST_ENV__) {
      bootstrap();
    }
  } else {
    sendBtn?.classList.add('active');
    receiveBtn?.classList.remove('active');
    setState('send-home');
  }
}

// ── Entry point ───────────────────────────────────────────────────────────────
if (typeof window !== 'undefined' && !window.__BEAM_TEST_ENV__) {
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
}

if (typeof window !== 'undefined') {
  window.addEventListener('pagehide', () => {
    if (activeStorageSink) {
      if (activeStorageSink.backend === 'sw') {
        activeStorageSink.abort('Page unloaded');
      } else if (!activeStorageSink.completed) {
        if (
          activeStorageSink.persistedBytes > 0 &&
          readResumeRecord() &&
          currentFile &&
          currentFile.size > 0 &&
          activeStorageSink.persistedBytes < currentFile.size
        ) {
          writeResumeCheckpoint(
            activeStorageSink.persistedBytes,
            activeStorageSink.backend,
            activeStorageSink.opfsFileName || (activeStorageSink.diskFileHandle && activeStorageSink.diskFileHandle.name)
          );
        }
        if (activeStorageSink.diskWritableStream) {
          try { activeStorageSink.diskWritableStream.close().catch(() => {}); } catch (_) {}
          activeStorageSink.diskWritableStream = null;
          diskWritableStream = null;
        }
      }
    } else if (diskWritableStream) {
      try { diskWritableStream.close().catch(() => {}); } catch (_) {}
      diskWritableStream = null;
    }

    const unloadOpfsName = (useOPFS && diskFileHandle && diskFileHandle.name) ? diskFileHandle.name : activeOpfsFileName;
    cleanupOPFSFiles(unloadOpfsName).catch(() => {});

    if (useIndexedDB && idb && !hasValidResumeForBackend('idb')) {
      // Attempt best-effort synchronous-like clear only when no valid 'idb' checkpoint exists
      try {
        const tx = idb.transaction(IDB_STORE, 'readwrite');
        tx.objectStore(IDB_STORE).clear();
      } catch (e) {
        // Ignore errors on unload
      }
    }
  });
}

// ── Client-side QR Code Generator ─────────────────────────────────────────────
// ── Shared QR encoding path ───────────────────────────────────────────────────
function generateQRCodeSVG(text) {
  const qr = qrcodegen.QrCode.encodeText(text, qrcodegen.QrCode.Ecc.MEDIUM);
  const border = 4;
  const totalSize = qr.size + border * 2;
  let path = '';
  for (let y = 0; y < qr.size; y++) {
    for (let x = 0; x < qr.size; x++) {
      if (qr.getModule(x, y)) {
        path += `M${x + border},${y + border}h1v1h-1z `;
      }
    }
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${totalSize} ${totalSize}" width="100%" height="100%" shape-rendering="crispEdges"><rect width="100%" height="100%" fill="#ffffff"/><path fill="#000000" d="${path}"/></svg>`;
}

function generateQRCodeDataURL(text) {
  return 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(generateQRCodeSVG(text));
}

function isPublicICECandidate(candidate) {
  const text = typeof candidate === 'string' ? candidate : (candidate?.candidate || '');
  const type = typeof candidate === 'object' && candidate ? candidate.type : '';
  return type === 'srflx' || type === 'relay' || / typ (?:srflx|relay)(?: |$)/.test(text);
}

// waitForInitialICECandidate waits until a first candidate exists. With
// preferPublic it waits for a public (STUN or TURN) candidate instead, because
// a phone on another network cannot reach a host-only candidate; the timeout
// still caps the wait.
function waitForInitialICECandidate(peerConnection, candidates, timeoutMs = 750, { preferPublic = false } = {}) {
  const localSDP = peerConnection?.localDescription?.sdp || '';
  const hasCandidateInLocalSDP = preferPublic
    ? /(?:^|\r?\n)a=candidate:[^\r\n]* typ (?:srflx|relay)/.test(localSDP)
    : /(?:^|\r?\n)a=candidate:/.test(localSDP);
  const hasCandidate = preferPublic ? candidates.some(isPublicICECandidate) : candidates.length > 0;
  if (!peerConnection || peerConnection.iceGatheringState === undefined ||
      peerConnection.iceGatheringState === 'complete' || hasCandidate || hasCandidateInLocalSDP) {
    return Promise.resolve();
  }

  return new Promise((resolve) => {
    let settled = false;
    let timer = null;
    const finish = () => {
      if (settled) return;
      settled = true;
      if (timer !== null) clearTimeout(timer);
      peerConnection.removeEventListener('icecandidate', onCandidate);
      peerConnection.removeEventListener('icegatheringstatechange', onStateChange);
      resolve();
    };
    const onCandidate = (event) => {
      if (peerConnection.iceGatheringState === 'complete') finish();
      else if (event.candidate && (!preferPublic || isPublicICECandidate(event.candidate))) finish();
    };
    const onStateChange = () => {
      if (peerConnection.iceGatheringState === 'complete') finish();
    };

    if (typeof peerConnection.addEventListener !== 'function') {
      finish();
      return;
    }
    peerConnection.addEventListener('icecandidate', onCandidate);
    peerConnection.addEventListener('icegatheringstatechange', onStateChange);
    timer = setTimeout(finish, timeoutMs);
  });
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    init,
    bootstrap,
    waitForDataChannelBuffer,
    waitForBufferedAmountLow,
    waitForInitialICECandidate,
    uploadFileP2P,
    sendWebRTCFile,
    generateQRCodeSVG,
    generateQRCodeDataURL,
    generateClientQRCodeDataURL,
    SequentialChunkQueue,
    AESGCMFrameParser,
    Sha256,
    sha256OfBlob,
    bytesToHex,
    frameAAD,
    FRAME_FORMAT_BOUND,
    compareDigests,
    IntegrityError,
    decompressOffer,
    setState,
    renderFileCard,
    updateProgress,
    VirtualLogViewer,
    startHTTPSSE,
    getBackendURL,
    getSessionToken,
    getAuthHeaders,
    getToken,
    authFetch,
    apiPath,
    formatBytes,
    mimeLabel,
    resetState,
    stripAnsi,
    parseAnsiToHtml,
    renderQRCode,
    renderQRElements,
    showDone,
    showError,
    handleSenderFileSelect,
    startSenderSharing,
    handleUploadFile,
    setupSenderDataChannel,
    startSenderPolling,
    stopSenderSharing,
    get_senderEncryptionKey: () => senderEncryptionKey,
    set_senderEncryptionKey: (k) => { senderEncryptionKey = k; },
    get_currentShareURL: () => currentShareURL,
    OPFSStreamWriter,
    createOPFSWriter,
    TransferStorageSink,
    checkRamWarning,
    checkResumeState,
    maybeSaveProgress,
    cleanupOPFSFiles,
    initIDB,
    clearIDB,
    storeChunkIDB,
    getAllChunksIDB,
    verifyAndPrepareIDB,
    saveFSAHandleIDB,
    loadFSAHandleIDB,
    clearFSAHandleIDB,
    getSWPipe,
    startHTTPDownload,
    startWebRTC,
    fetchMetaAndShowReady,
    extractKeyFragment,
    parseDecryptionKeyFromHash,
    getTransportEncryptionMode,
    isRelayReverseUploadDisabled,
    isInsecureContext,
    canUseNativeLANDownload,
    canUseNativeDownload,
    isPhotoBundle,
    photoBundleHeader,
    parsePhotoBundleHeader,
    splitPhotoBundle,
    createPhotoProgress,
    showPhotoBundle,
    buildPhotoBundleFile,
    handleSenderFiles,
    isFastLink,
    nativeDownloadURL,
    verifyPickedFile,
    transportLabel,
    adoptLocalURLFromRelay,
    httpModeDesc,
    opfsCleanupDelay,
    sweepStaleOPFSTempFiles,
    shouldDecryptTransport,
    supportsStreamingRequestBodies,
    nextRelayChunkSize,
    isResumableDownloadError,
    responseContinuesAt,
    DownloadInterruptedError,
    waitBeforeRetry,
    wakeRetryWaiters,
    acquireTransferWakeLock,
    releaseTransferWakeLock,
    startHTTPDownload,
    RelayWindow,
    sendFileToRelayInChunks,
    parseSessionInput,
    getIceServers,
    renderClientQRCode,
    captureIncomingDataChannel,
    raceWebRTCAgainstHTTP,
    WebRTCFailoverError,
    RelayReceiverReconnectedError,
    releaseStorageForFailover,
    sanitizeReverseFilename
  };
}
