// ── Client-side QR Code Generator Engine (Zero Network Dependencies) ──────
var qrcodegen = (function() {
	function QrCode(version, errorCorrectionLevel, dataCodewords, msk) {
		if (version < QrCode.MIN_VERSION || version > QrCode.MAX_VERSION)
			throw new RangeError("Version value out of range");
		if (msk < -1 || msk > 7)
			throw new RangeError("Mask value out of range");
		this.version = version;
		this.errorCorrectionLevel = errorCorrectionLevel;
		this.size = version * 4 + 17;
		
		const modules = [];
		const isFunction = [];
		for (let y = 0; y < this.size; y++) {
			modules.push([]);
			isFunction.push([]);
			for (let x = 0; x < this.size; x++) {
				modules[y].push(false);
				isFunction[y].push(false);
			}
		}
		
		const setFunctionModule = (x, y, isDark) => {
			modules[y][x] = isDark;
			isFunction[y][x] = true;
		};
		
		this.drawFinderPattern = function(x, y) {
			for (let dy = -1; dy <= 7; dy++) {
				for (let dx = -1; dx <= 7; dx++) {
					const dist = Math.max(Math.abs(dx - 3), Math.abs(dy - 3));
					const xx = x + dx, yy = y + dy;
					if (0 <= xx && xx < this.size && 0 <= yy && yy < this.size)
						setFunctionModule(xx, yy, dist !== 2 && dist !== 4);
				}
			}
		};
		
		this.drawFinderPattern(0, 0);
		this.drawFinderPattern(this.size - 7, 0);
		this.drawFinderPattern(0, this.size - 7);
		
		const alignPatPos = this.getAlignmentPatternPositions();
		const numAlign = alignPatPos.length;
		for (let i = 0; i < numAlign; i++) {
			for (let j = 0; j < numAlign; j++) {
				if ((i === 0 && j === 0) || (i === 0 && j === numAlign - 1) || (i === numAlign - 1 && j === 0))
					continue;
				const x = alignPatPos[i], y = alignPatPos[j];
				for (let dy = -2; dy <= 2; dy++) {
					for (let dx = -2; dx <= 2; dx++)
						setFunctionModule(x + dx, y + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1);
				}
			}
		}
		
		for (let i = 0; i < this.size; i++) {
			setFunctionModule(i, 6, i % 2 === 0);
			setFunctionModule(6, i, i % 2 === 0);
		}
		
		setFunctionModule(8, this.size - 8, true);
		for (let i = 0; i < 8; i++) {
			setFunctionModule(8, i, false);
			setFunctionModule(i, 8, false);
			setFunctionModule(this.size - 1 - i, 8, false);
			setFunctionModule(8, this.size - 1 - i, false);
		}
		setFunctionModule(8, 8, false);
		if (this.version >= 7) {
			for (let i = 0; i < 6; i++) {
				for (let j = 0; j < 3; j++) {
					setFunctionModule(this.size - 11 + j, i, false);
					setFunctionModule(i, this.size - 11 + j, false);
				}
			}
		}
		
		const allCodewords = this.addEccAndInterleave(dataCodewords);
		
		if (msk === -1) {
			let minPenalty = 1e9;
			for (let i = 0; i < 8; i++) {
				this.drawCodewords(allCodewords, i, modules, isFunction);
				this.drawFormatBits(i, modules, isFunction);
				const penalty = this.getPenaltyScore(modules);
				if (penalty < minPenalty) {
					msk = i;
					minPenalty = penalty;
				}
			}
		}
		this.mask = msk;
		this.drawCodewords(allCodewords, msk, modules, isFunction);
		this.drawFormatBits(msk, modules, isFunction);
		if (this.version >= 7)
			this.drawVersion(modules, isFunction);
			
		this.getModule = function(x, y) {
			return 0 <= x && x < this.size && 0 <= y && y < this.size && modules[y][x];
		};
	}
	
	QrCode.MIN_VERSION = 1;
	QrCode.MAX_VERSION = 40;
	
	QrCode.Ecc = {
		LOW     : {ordinal: 0, formatBits: 1},
		MEDIUM  : {ordinal: 1, formatBits: 0},
		QUARTILE: {ordinal: 2, formatBits: 3},
		HIGH    : {ordinal: 3, formatBits: 2},
	};
	
	QrCode.encodeText = function(text, ecc) {
		const encoder = typeof TextEncoder !== 'undefined' ? new TextEncoder() : { encode: (s) => Buffer.from(s, 'utf8') };
		const seg = QrSegment.makeBytes(encoder.encode(text));
		return QrCode.encodeSegments([seg], ecc);
	};
	
	QrCode.encodeSegments = function(segs, ecc, minVersion, maxVersion, mask) {
		if (minVersion === undefined) minVersion = 1;
		if (maxVersion === undefined) maxVersion = 40;
		if (mask === undefined) mask = -1;
		
		let version, dataUsedBits;
		for (version = minVersion; ; version++) {
			const dataCapacityBits = QrCode.getNumDataCodewords(version, ecc) * 8;
			dataUsedBits = QrSegment.getTotalBits(segs, version);
			if (dataUsedBits <= dataCapacityBits)
				break;
			if (version >= maxVersion)
				throw new RangeError("Data too long for QR code");
		}
		
		const bitBuf = [];
		for (let i = 0; i < segs.length; i++) {
			const seg = segs[i];
			appendBits(seg.mode.modeBits, 4, bitBuf);
			appendBits(seg.numChars, seg.mode.numCharCountBits(version), bitBuf);
			for (let j = 0; j < seg.getData().length; j++) {
				bitBuf.push(seg.getData()[j]);
			}
		}
		
		const padCapacityBits = QrCode.getNumDataCodewords(version, ecc) * 8;
		appendBits(0, Math.min(4, padCapacityBits - bitBuf.length), bitBuf);
		appendBits(0, (8 - bitBuf.length % 8) % 8, bitBuf);
		for (let padByte = 0xEC; bitBuf.length < padCapacityBits; padByte ^= 0xEC ^ 0x11)
			appendBits(padByte, 8, bitBuf);
			
		const bytes = [];
		while (bytes.length * 8 < bitBuf.length) {
			let b = 0;
			for (let i = 0; i < 8; i++)
				b = (b << 1) | bitBuf[bytes.length * 8 + i];
			bytes.push(b);
		}
		return new QrCode(version, ecc, bytes, mask);
	};
	
	QrCode.prototype.getAlignmentPatternPositions = function() {
		if (this.version === 1) return [];
		const num = Math.floor(this.version / 7) + 2;
		const step = (this.version === 32) ? 26 : Math.ceil((this.version * 4 + 4) / (num * 2 - 2)) * 2;
		const result = [6];
		for (let pos = this.size - 7; result.length < num; pos -= step)
			result.splice(1, 0, pos);
		return result;
	};
	
	QrCode.prototype.drawCodewords = function(allCodewords, msk, modules, isFunction) {
		let i = 0;
		for (let right = this.size - 1; right >= 1; right -= 2) {
			if (right === 6) right = 5;
			for (let vert = 0; vert < this.size; vert++) {
				for (let j = 0; j < 2; j++) {
					const x = right - j;
					const upward = ((right + 1) & 2) === 0;
					const y = upward ? this.size - 1 - vert : vert;
					if (!isFunction[y][x] && i < allCodewords.length * 8) {
						const bit = ((allCodewords[i >>> 3] >>> (7 - (i & 7))) & 1) !== 0;
						const invert = QrCode.getMaskBit(msk, x, y);
						modules[y][x] = bit ^ invert;
						i++;
					}
				}
			}
		}
	};
	
	QrCode.prototype.drawFormatBits = function(msk, modules, isFunction) {
		const data = (this.errorCorrectionLevel.formatBits << 3) | msk;
		let rem = data;
		for (let i = 0; i < 10; i++) rem = (rem << 1) ^ ((rem >>> 9) * 0x537);
		const bits = ((data << 10) | rem) ^ 0x5412;
		
		for (let i = 0; i <= 5; i++) modules[8][i] = ((bits >>> i) & 1) !== 0;
		modules[8][6] = ((bits >>> 6) & 1) !== 0;
		modules[8][7] = ((bits >>> 7) & 1) !== 0;
		modules[8][8] = ((bits >>> 8) & 1) !== 0;
		modules[7][8] = ((bits >>> 9) & 1) !== 0;
		for (let i = 10; i < 15; i++) modules[14 - i][8] = ((bits >>> i) & 1) !== 0;
		
		for (let i = 0; i < 8; i++) modules[this.size - 1 - i][8] = ((bits >>> i) & 1) !== 0;
		for (let i = 8; i < 15; i++) modules[8][this.size - 15 + i] = ((bits >>> i) & 1) !== 0;
	};
	
	QrCode.prototype.drawVersion = function(modules, isFunction) {
		let rem = this.version;
		for (let i = 0; i < 12; i++) rem = (rem << 1) ^ ((rem >>> 11) * 0x1F25);
		const bits = (this.version << 12) | rem;
		for (let i = 0; i < 18; i++) {
			const bit = ((bits >>> i) & 1) !== 0;
			const a = this.size - 11 + (i % 3);
			const b = Math.floor(i / 3);
			modules[b][a] = bit;
			modules[a][b] = bit;
		}
	};
	
	QrCode.prototype.addEccAndInterleave = function(data) {
		const numBlocks = QrCode.NUM_ERROR_CORRECTION_BLOCKS[this.errorCorrectionLevel.ordinal][this.version];
		const blockEccLen = QrCode.ECC_CODEWORDS_PER_BLOCK[this.errorCorrectionLevel.ordinal][this.version];
		const rawCodewords = QrCode.getNumRawDataCodewords(this.version);
		const numShortBlocks = numBlocks - rawCodewords % numBlocks;
		const shortBlockLen = Math.floor(rawCodewords / numBlocks);
		
		const blocks = [];
		const rsDiv = QrCode.reedSolomonComputeDivisor(blockEccLen);
		for (let i = 0, k = 0; i < numBlocks; i++) {
			const dat = data.slice(k, k + shortBlockLen + (i < numShortBlocks ? 0 : 1));
			k += dat.length;
			const ecc = QrCode.reedSolomonComputeRemainder(dat, rsDiv);
			if (i < numShortBlocks) dat.push(0);
			blocks.push({data: dat, ecc: ecc});
		}
		
		const result = [];
		for (let i = 0; i < shortBlockLen + 1; i++) {
			for (let j = 0; j < numBlocks; j++) {
				if (i < shortBlockLen || j >= numShortBlocks) result.push(blocks[j].data[i]);
			}
		}
		for (let i = 0; i < blockEccLen; i++) {
			for (let j = 0; j < numBlocks; j++) result.push(blocks[j].ecc[i]);
		}
		return result;
	};
	
	QrCode.getMaskBit = function(msk, x, y) {
		switch (msk) {
			case 0: return (x + y) % 2 === 0;
			case 1: return y % 2 === 0;
			case 2: return x % 3 === 0;
			case 3: return (x + y) % 3 === 0;
			case 4: return (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0;
			case 5: return (x * y) % 2 + (x * y) % 3 === 0;
			case 6: return ((x * y) % 2 + (x * y) % 3) % 2 === 0;
			case 7: return ((x * y) % 3 + (x + y) % 2) % 2 === 0;
			default: return false;
		}
	};
	
	QrCode.prototype.getPenaltyScore = function(modules) {
		let result = 0;
		for (let y = 0; y < this.size; y++) {
			let runColor = false, runX = 0;
			for (let x = 0; x < this.size; x++) {
				if (modules[y][x] === runColor) {
					runX++;
					if (runX === 5) result += 3;
					else if (runX > 5) result++;
				} else {
					runColor = modules[y][x];
					runX = 1;
				}
			}
		}
		for (let x = 0; x < this.size; x++) {
			let runColor = false, runY = 0;
			for (let y = 0; y < this.size; y++) {
				if (modules[y][x] === runColor) {
					runY++;
					if (runY === 5) result += 3;
					else if (runY > 5) result++;
				} else {
					runColor = modules[y][x];
					runY = 1;
				}
			}
		}
		return result;
	};
	
	QrCode.reedSolomonComputeDivisor = function(degree) {
		const result = [];
		for (let i = 0; i < degree - 1; i++) result.push(0);
		result.push(1);
		let root = 1;
		for (let i = 0; i < degree; i++) {
			for (let j = 0; j < result.length; j++) {
				result[j] = QrCode.reedSolomonMultiply(result[j], root);
				if (j + 1 < result.length) result[j] ^= result[j + 1];
			}
			root = QrCode.reedSolomonMultiply(root, 0x02);
		}
		return result;
	};
	
	QrCode.reedSolomonComputeRemainder = function(data, divisor) {
		const result = divisor.map(() => 0);
		for (let i = 0; i < data.length; i++) {
			const factor = data[i] ^ result.shift();
			result.push(0);
			for (let j = 0; j < divisor.length; j++)
				result[j] ^= QrCode.reedSolomonMultiply(divisor[j], factor);
		}
		return result;
	};
	
	QrCode.reedSolomonMultiply = function(x, y) {
		let z = 0;
		for (let i = 7; i >= 0; i--) {
			z = (z << 1) ^ ((z >>> 7) * 0x11D);
			z ^= ((y >>> i) & 1) * x;
		}
		return z;
	};
	
	QrCode.getNumDataCodewords = function(ver, ecl) {
		return Math.floor(QrCode.getNumRawDataCodewords(ver) / 8) -
			QrCode.ECC_CODEWORDS_PER_BLOCK[ecl.ordinal][ver] *
			QrCode.NUM_ERROR_CORRECTION_BLOCKS[ecl.ordinal][ver];
	};
	
	QrCode.getNumRawDataCodewords = function(ver) {
		const size = ver * 4 + 17;
		let numUnits = size * size - 3 * 64 - 2 * (size - 16) + 9;
		if (ver >= 2) {
			const numAlign = Math.floor(ver / 7) + 2;
			numUnits -= (numAlign * numAlign - 3) * 25;
			if (ver >= 7) numUnits -= 36;
		}
		return numUnits;
	};
	
	QrCode.ECC_CODEWORDS_PER_BLOCK = [
		[0, 7, 10, 15, 20, 26, 18, 20, 24, 30, 18, 20, 24, 26, 30, 22, 24, 28, 30, 28, 28],
		[0, 10, 16, 26, 18, 24, 16, 18, 22, 22, 26, 30, 22, 22, 24, 24, 28, 28, 26, 26, 26],
		[0, 13, 22, 18, 26, 18, 24, 18, 22, 20, 24, 28, 26, 24, 20, 30, 24, 28, 28, 26, 30],
		[0, 17, 28, 22, 16, 22, 28, 26, 26, 24, 28, 24, 28, 22, 24, 24, 30, 28, 28, 28, 28]
	];
	
	QrCode.NUM_ERROR_CORRECTION_BLOCKS = [
		[0, 1, 1, 1, 1, 1, 2, 2, 2, 2, 4, 4, 4, 4, 4, 6, 6, 6, 6, 7, 8],
		[0, 1, 1, 1, 2, 2, 4, 4, 4, 5, 5, 5, 8, 9, 9, 10, 10, 11, 13, 14, 16],
		[0, 1, 1, 2, 2, 4, 4, 6, 6, 8, 8, 8, 10, 12, 16, 12, 17, 16, 18, 21, 20],
		[0, 1, 1, 2, 4, 4, 4, 5, 6, 8, 8, 11, 11, 16, 16, 18, 16, 19, 21, 25, 25]
	];
	
	function QrSegment(mode, numChars, data) {
		this.mode = mode;
		this.numChars = numChars;
		this.getData = function() { return data.slice(); };
	}
	
	QrSegment.Mode = {
		BYTE: {modeBits: 0x4, numCharCountBits: function(ver) { return ver < 10 ? 8 : 16; }}
	};
	
	QrSegment.makeBytes = function(data) {
		const bitBuf = [];
		for (let i = 0; i < data.length; i++)
			appendBits(data[i], 8, bitBuf);
		return new QrSegment(QrSegment.Mode.BYTE, data.length, bitBuf);
	};
	
	QrSegment.getTotalBits = function(segs, version) {
		let result = 0;
		for (let i = 0; i < segs.length; i++) {
			const seg = segs[i];
			const ccbits = seg.mode.numCharCountBits(version);
			if (seg.numChars >= (1 << ccbits)) return 1e9;
			result += 4 + ccbits + seg.getData().length;
		}
		return result;
	};
	
	function appendBits(val, len, bitBuf) {
		for (let i = len - 1; i >= 0; i--)
			bitBuf.push((val >>> i) & 1);
	}
	
	return { QrCode };
})();

function renderQRCode(arg1, arg2, options = {}) {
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
    if (tag === 'canvas' && typeof window !== 'undefined' && typeof window.QRious === 'function') {
      new window.QRious({
        element: targetElement,
        value: text,
        size: Math.min(targetElement.width || 256, targetElement.height || 256),
        level: 'M',
        padding: 8
      });
      return true;
    }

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
    targetElement.width = targetElement.width || 256;
    targetElement.height = targetElement.height || 256;
    const qrc = (typeof window !== 'undefined' && window.qrcodegen) ? window.qrcodegen : (typeof globalThis !== 'undefined' && globalThis.qrcodegen ? globalThis.qrcodegen : (typeof qrcodegen !== 'undefined' ? qrcodegen : null));
    if (qrc && qrc.QrCode) {
      try {
        const qr = qrc.QrCode.encodeText(text, qrc.QrCode.Ecc.MEDIUM);
        renderQRToCanvas(qr, targetElement, 4);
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


function qrToSvgDataUrl(qr, border = 4, url = '') {
  const size = qr.size;
  const totalSize = size + border * 2;
  let svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ' + totalSize + ' ' + totalSize + '" width="100%" height="100%" shape-rendering="crispEdges">';
  svg += '<rect width="' + totalSize + '" height="' + totalSize + '" fill="#ffffff"/>';
  svg += '<path d="';
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      if (qr.getModule(x, y)) {
        svg += 'M' + (x + border) + ',' + (y + border) + 'h1v1h-1z ';
      }
    }
  }
  svg += '" fill="#000000"/>';
  svg += '</svg>';
  const meta = url ? ('?url=' + encodeURIComponent(url) + '#/api/qr') : '';
  return 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg) + meta;
}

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

function showQRError(element, message) {
  if (!element) return;
  const tagName = element.tagName ? element.tagName.toLowerCase() : '';
  if (tagName === 'img') {
    element.alt = message;
    const errSvg = '<svg xmlns="http://www.w3.org/2000/svg" width="180" height="180" viewBox="0 0 180 180"><rect width="100%" height="100%" fill="#1f2937"/><text x="50%" y="50%" font-family="sans-serif" font-size="12" fill="#ef4444" text-anchor="middle" dominant-baseline="middle">' + message + '</text></svg>';
    element.src = "data:image/svg+xml;charset=utf-8," + encodeURIComponent(errSvg);
  } else {
    element.textContent = message;
  }
}

// ── Constants ─────────────────────────────────────────────────────────────────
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
let isLivePipeMode   = false;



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
let liveBacklogText  = "";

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
  if (!data || data.backend !== backend) return false;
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
  if (
    data &&
    data.backend === 'opfs' &&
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
    if (
      prevRecord &&
      currentFile &&
      prevRecord.name === currentFile.name &&
      prevRecord.size === currentFile.size &&
      prevRecord.backend !== 'sw' &&
      typeof prevRecord.offset === 'number' &&
      prevRecord.offset > 0 &&
      (currentFile.size <= 0 || prevRecord.offset < currentFile.size)
    ) {
      const confirmFn = (typeof window !== 'undefined' && typeof window.confirm === 'function')
        ? window.confirm.bind(window)
        : (typeof confirm === 'function' ? confirm : null);
      if (confirmFn && confirmFn(`Resume partial download of ${currentFile.name} from ${formatBytes(prevRecord.offset)}?`)) {
        initialOffset = prevRecord.offset;
        receivedBytes = initialOffset;
        lastSavedOffset = initialOffset;
        resumeMetadata = {
          name: prevRecord.name,
          size: prevRecord.size,
          offset: prevRecord.offset,
          backend: prevRecord.backend || null,
          opfsFileName: prevRecord.opfsFileName || null
        };
        if (prevRecord.backend === 'opfs' && prevRecord.opfsFileName) {
          activeOpfsFileName = prevRecord.opfsFileName;
        }
        return;
      }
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

// ── WebRTC Stream Decrypter ────────────────────────────────────────────────────
class WebRTCStreamDecrypter {
  constructor(keyOrOptions, onChunk, onError) {
    if (keyOrOptions && typeof keyOrOptions === 'object' && !('algorithm' in keyOrOptions)) {
      this.key = keyOrOptions.key || null;
      this.onChunk = keyOrOptions.onChunk || null;
      this.onError = keyOrOptions.onError || null;
    } else {
      this.key = keyOrOptions || null;
      this.onChunk = onChunk || null;
      this.onError = onError || null;
    }

    this.buffer = new Uint8Array(0);
    this.isProcessing = false;
    this.hasError = false;
  }

  write(chunk) {
    if (this.hasError || !chunk) return;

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
        try {
          this.onChunk(data);
        } catch (err) {
          this.hasError = true;
          if (this.onError) this.onError(err);
        }
      }
      return;
    }

    const newBuf = new Uint8Array(this.buffer.length + data.length);
    newBuf.set(this.buffer, 0);
    newBuf.set(data, this.buffer.length);
    this.buffer = newBuf;

    this._startProcessing();
  }

  push(chunk) { return this.write(chunk); }
  processChunk(chunk) { return this.write(chunk); }
  enqueue(chunk) { return this.write(chunk); }

  _startProcessing() {
    if (this.isProcessing || this.hasError) return;
    this.isProcessing = true;
    this._processLoop();
  }

  async _processLoop() {
    while (this.buffer.length >= 4) {
      if (this.hasError) break;

      const dv = new DataView(this.buffer.buffer, this.buffer.byteOffset, this.buffer.byteLength);
      const frameLen = dv.getUint32(0, false);

      const maxFrameSize = 1024 * 1024;
      if (frameLen < 28 || frameLen > maxFrameSize) {
        const err = new Error(`Invalid AES-GCM frame length header: ${frameLen} bytes`);
        this.hasError = true;
        this.buffer = new Uint8Array(0);
        if (this.onError) this.onError(err);
        break;
      }

      if (this.buffer.length < 4 + frameLen) {
        // Incomplete frame, wait for more data
        break;
      }

      const frame = this.buffer.subarray(4, 4 + frameLen);
      this.buffer = this.buffer.slice(4 + frameLen);

      const nonce = new Uint8Array(frame.subarray(0, 12));
      const ciphertext = new Uint8Array(frame.subarray(12));

      let decryptedBuffer;
      try {
        decryptedBuffer = await crypto.subtle.decrypt(
          { name: "AES-GCM", iv: nonce },
          this.key,
          ciphertext
        );
      } catch (err) {
        this.hasError = true;
        this.buffer = new Uint8Array(0);
        if (this.onError) this.onError(err);
        break;
      }

      const plaintext = new Uint8Array(decryptedBuffer);
      if (this.onChunk) {
        try {
          await this.onChunk(plaintext);
        } catch (err) {
          this.hasError = true;
          this.buffer = new Uint8Array(0);
          if (this.onError) this.onError(err);
          break;
        }
      }
    }

    this.isProcessing = false;
  }
}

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
    const resumeBackend = matchesCurrentFile ? (resumeRec.backend || null) : null;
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
      console.warn("Advanced streaming not supported. Large files may cause Out of Memory errors.");
      if (typeof alert === 'function' && !(typeof window !== 'undefined' && window.__BEAM_TEST_ENV__)) {
        try {
          alert("Warning: Streaming direct-to-disk is not supported in this browser. Large files may fail due to RAM limits.");
        } catch (_) {}
      }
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
    const prefix = this.transport === 'webrtc' ? 'WebRTC P2P' : 'LAN HTTP';
    switch (this.backend) {
      case 'fsa':  return `${prefix} (Direct Disk)`;
      case 'opfs': return `${prefix} (OPFS)`;
      case 'sw':   return `${prefix} (SW Pipe)`;
      case 'idb':  return `${prefix} (IndexedDB)`;
      default:     return `${prefix} (RAM Blob)`;
    }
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

  async complete() {
    this.completed = true;
    clearResumeCheckpoint();

    if (this.backend === 'fsa') {
      if (this.diskWritableStream) {
        await this.diskWritableStream.close();
        this.diskWritableStream = null;
        diskWritableStream = null;
      }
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
        const opfsCleanupTimer = setTimeout(() => {
          cleanupOPFSFiles(targetName).catch(() => {});
        }, 1000);
        if (opfsCleanupTimer && typeof opfsCleanupTimer.unref === 'function') {
          opfsCleanupTimer.unref();
        }
        const opfsFallbackTimer = setTimeout(() => {
          cleanupOPFSFiles(targetName).catch(() => {});
        }, 61000);
        if (opfsFallbackTimer && typeof opfsFallbackTimer.unref === 'function') {
          opfsFallbackTimer.unref();
        }
      }
    } else if (this.backend === 'sw') {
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
      triggerSave(finalBlob, this.fileMeta.name);
    } else {
      const finalBlob = new Blob(receivedChunks, { type: this.fileMeta.mime });
      receivedChunks = [];
      triggerSave(finalBlob, this.fileMeta.name);
    }

    initialOffset = 0;
    lastSavedOffset = 0;
    if (activeStorageSink === this) {
      activeStorageSink = null;
    }
  }

  async handleError(err) {
    const reason = (err && err.message) ? err.message : String(err || 'Transfer failed');
    const unrecoverable = isQuotaError(err) || this.cancelled;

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
  STATES.forEach((s) => {
    const el = document.getElementById(`state-${s}`);
    if (el) el.classList.toggle('hidden', s !== name);
  });
  // Re-trigger entry animation
  const el = document.getElementById(`state-${name}`);
  if (el) { el.style.animation = 'none'; void el.offsetWidth; el.style.animation = ''; }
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
    let cancelTimeout;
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
    handleSenderFileSelect(e.target.files[0]);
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
    handleSenderFileSelect(e.dataTransfer.files[0]);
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
  isLivePipeMode = false;
  liveBacklogText = "";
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

  if (localURL) {
    try {
      setLoadingSub('Attempting direct local connection…');
      const controller = new AbortController();
      const timeoutMs = (typeof window !== 'undefined' && window.__BEAM_TEST_ENV__) ? 10 : 1500;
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

  if (isWebRTCMode && typeof RTCPeerConnection !== 'undefined') {
    setLoadingSub('Connecting WebRTC signaling tunnel…');
    try {
      await startWebRTC();
      return;
    } catch (err) {
      console.warn('WebRTC failed, falling back to HTTP:', err);
    }
  }

  // Fallback: regular HTTP mode
  setLoadingSub('Fetching file metadata…');
  await fetchMetaAndShowReady();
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
      isLivePipeMode = true;
      setMode('http', 'Live Log (HTTP SSE)');
      startHTTPSSE();
    } else {
      checkResumeState();
      renderFileCard(currentFile);
      setMode('http', 'Direct LAN transfer');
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

function shouldDecryptTransport(transport) {
  const mode = getTransportEncryptionMode();
  if (mode === 'legacy' || mode === 'all') return true;
  if (mode === 'webrtc') return transport === 'webrtc';
  if (mode === 'relay') return transport === 'http' && !isDirectLocalBackendActive();
  return false;
}

async function startHTTPDownload() {
  if (!currentFile) return;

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

  const abortController = typeof AbortController !== 'undefined' ? new AbortController() : null;
  let reader = null;
  sink.setCancelHandler(() => {
    if (abortController) {
      try { abortController.abort(new Error('Download cancelled by user')); } catch (_) {}
    }
    if (reader && typeof reader.cancel === 'function') {
      try { reader.cancel('Download cancelled by user').catch(() => {}); } catch (_) {}
    }
  });

  try {
    const headers = {};
    const token = new URLSearchParams(window.location.search).get('token') || new URLSearchParams(window.location.search).get('t');
    if (token) {
      headers['Authorization'] = 'Bearer ' + token;
    }
    if (sink.initialOffset > 0) {
      headers['Range'] = `bytes=${sink.initialOffset}-`;
    }
    const fetchOpts = { headers };
    if (abortController) {
      fetchOpts.signal = abortController.signal;
    }
    const res = await authFetch(apiPath('/api/download'), fetchOpts);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);

    reader = res.body.getReader();
    let encBuffer = new Uint8Array(0);

    while (true) {
      const { done, value } = await reader.read();
      if (sink.cancelled) {
        throw new Error('Download cancelled by user');
      }

      if (value && value.length > 0) {
        if (decryptionKey) {
          let newBuffer = new Uint8Array(encBuffer.length + value.length);
          newBuffer.set(encBuffer, 0);
          newBuffer.set(value, encBuffer.length);
          encBuffer = newBuffer;

          while (encBuffer.length >= 4) {
            const dv = new DataView(encBuffer.buffer, encBuffer.byteOffset, encBuffer.byteLength);
            const frameLen = dv.getUint32(0, false);
            const maxFrameSize = 1024 * 1024; // 1MB maximum frame limit
            if (frameLen < 28 || frameLen > maxFrameSize) {
              console.error("Invalid encrypted frame size:", frameLen);
              encBuffer = new Uint8Array(0);
              throw new Error("Invalid encrypted frame size: " + frameLen);
            }
            if (encBuffer.length >= 4 + frameLen) {
              const frame = encBuffer.slice(4, 4 + frameLen);
              encBuffer = encBuffer.slice(4 + frameLen);
              
              const nonce = new Uint8Array(frame.subarray(0, 12));
              const ciphertext = new Uint8Array(frame.subarray(12));
              const decrypted = await crypto.subtle.decrypt(
                { name: "AES-GCM", iv: nonce },
                decryptionKey,
                ciphertext
              );
              const decValue = new Uint8Array(decrypted);
              await sink.write(decValue);
            } else {
              break;
            }
          }
        } else {
          await sink.write(value);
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

    if (totalBytes > 0 && receivedBytes < totalBytes) {
      throw new Error(`Connection closed prematurely. Received ${formatBytes(receivedBytes)} of ${formatBytes(totalBytes)}.`);
    }

    const modeDesc = sink.getModeDescription();
    await sink.complete();
    showDone(currentFile.name, currentFile.size, modeDesc);

  } catch (err) {
    console.error("HTTP Download failed error:", err);
    await sink.handleError(err);
    if (isQuotaError(err)) {
      showError("Transfer failed: Device disk is full.");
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
    wait(timeoutMs = 30000) {
      if (capturedChannel) return Promise.resolve(capturedChannel);

      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('data channel timeout')), timeoutMs);
        captured.then((channel) => {
          clearTimeout(timer);
          resolve(channel);
        });
      });
    }
  };
}

// ── WebRTC P2P mode ───────────────────────────────────────────────────────────
async function startWebRTC() {
  setState('webrtc');
  setMode('webrtc', 'WebRTC P2P (optical handshake)');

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
  await waitForInitialICECandidate(pc, [], maxInitialICEWait);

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
  setWebRTCSub('Exchanging ICE candidates…');
  try {
    const candRes  = await authFetch(apiPath('/api/signal/candidates'));
    const cands    = await candRes.json();
    for (const c of cands) {
      await pc.addIceCandidate(new RTCIceCandidate(c));
    }
  } catch { /* non-fatal — trickle ICE will handle it */ }
  markStep('step-ice');

  // 6. Wait for data channel from sender.
  setWebRTCSub('Waiting for data channel…');
  const dc = await incomingDataChannel.wait();
  markStep('step-open');
  webrtcDataChannel = dc;

  // 7. Resolve file metadata.
  currentFile = await metaPromise;
  totalBytes  = currentFile.size;

  if (currentFile.size === -1) {
    // ── Live log stream over WebRTC data channel ─────────────────────────────
    isLivePipeMode = true;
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

    await new Promise((resolve, reject) => {
      dc.binaryType = 'arraybuffer';
      let offsetSent = false;
      let encBuffer = new Uint8Array(0);
      let msgChain = Promise.resolve();
      let transferFailed = false;
      let eofReceived = false;

      const failTransfer = (rawErr) => {
        if (transferFailed) return;
        transferFailed = true;
        const err = rawErr instanceof Error ? rawErr : new Error(String(rawErr || 'Transfer failed'));
        sink.handleError(err)
          .catch(() => {})
          .finally(() => {
            if (isQuotaError(err)) {
              showError("Transfer failed: Device disk is full.");
            } else {
              showError(`Transfer failed: ${err.message}`);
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
          await sink.write(chunk);
          if (totalBytes > 0) {
            updateProgress(receivedBytes / totalBytes);
            updateDLStats(receivedBytes, totalBytes);
            updateSpeed(receivedBytes);
          }
        }
      });

      dc.onmessage = (e) => {
        if (typeof e.data === 'string' && e.data === 'EOF') {
          eofReceived = true;
        }
        msgChain = msgChain.then(async () => {
          if (transferFailed) {
            return;
          }
          if (typeof e.data === 'string') {
            if (e.data === "EOF") {
              if (decryptionKey && encBuffer.length > 0) {
                throw new Error("Incomplete encrypted frame remaining at EOF");
              }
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
              await sink.complete();
              resolve();
            }
            return;
          }

          const value = new Uint8Array(e.data);

          if (decryptionKey) {
            let newBuffer = new Uint8Array(encBuffer.length + value.length);
            newBuffer.set(encBuffer, 0);
            newBuffer.set(value, encBuffer.length);
            encBuffer = newBuffer;

            while (encBuffer.length >= 4) {
              const dv = new DataView(encBuffer.buffer, encBuffer.byteOffset, encBuffer.byteLength);
              const frameLen = dv.getUint32(0, false);
              const maxFrameSize = 1024 * 1024;
              if (frameLen < 28 || frameLen > maxFrameSize) {
                throw new Error("Invalid encrypted frame size: " + frameLen);
              }
              if (encBuffer.length >= 4 + frameLen) {
                const frame = encBuffer.slice(4, 4 + frameLen);
                encBuffer = encBuffer.slice(4 + frameLen);

                const nonce = new Uint8Array(frame.subarray(0, 12));
                const ciphertext = new Uint8Array(frame.subarray(12));

                let decrypted;
                try {
                  decrypted = await crypto.subtle.decrypt(
                    { name: "AES-GCM", iv: nonce },
                    decryptionKey,
                    ciphertext
                  );
                } catch (decErr) {
                  throw new Error("Decryption failed: " + (decErr.message || String(decErr)));
                }

                const decValue = new Uint8Array(decrypted);
                chunkQueue.enqueue(decValue);
              } else {
                break;
              }
            }
          } else {
            chunkQueue.enqueue(value);
          }
        }).catch((err) => {
          failTransfer(err);
        });
      };

      dc.onerror = (e) => {
        const msg = (e && e.message) ? e.message : String(e);
        failTransfer(new Error('data channel error: ' + msg));
      };
      dc.onclose = () => {
        if (!eofReceived && !sink.completed) {
          failTransfer(new Error('channel closed early'));
        }
      };
    });

    const modeDesc = sink.getModeDescription();
    showDone(currentFile.name, currentFile.size, modeDesc);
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
    webrtcDataChannel.send("UPLOAD_META:" + file.name + ":" + file.size);
    document.getElementById('dl-label').textContent = "Uploading to Laptop…";
    setState('downloading');
    startTime = Date.now();
    receivedBytes = 0;
    updateProgress(0);

    const chunkSize = 65536;
    let offset = 0;
    const total = file.size;

    while (offset < total) {
      if (webrtcDataChannel.readyState !== 'open') {
        throw new Error("Data channel is no longer open");
      }
      const chunkBlob = file.slice(offset, offset + chunkSize);
      const chunkBuffer = await new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(reader.result);
        reader.onerror = reject;
        reader.readAsArrayBuffer(chunkBlob);
      });

      if (webrtcDataChannel.bufferedAmount > 1024 * 1024) {
        await waitForBufferedAmountLow(webrtcDataChannel, 512 * 1024);
      }
      webrtcDataChannel.send(chunkBuffer);
      offset += chunkBuffer.byteLength;

      updateProgress(offset / total);
      updateDLStats(offset, total);
      updateSpeed(offset);
    }

    await waitForBufferedAmountLow(webrtcDataChannel, 0);
    webrtcDataChannel.send("UPLOAD_EOF");
    showDone(file.name, file.size, "WebRTC P2P Upload");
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

function showDone(name, size, mode) {
  clearResumeCheckpoint();
  initialOffset = 0;
  lastSavedOffset = 0;
  const doneSub = document.getElementById('done-sub');
  if (doneSub) doneSub.textContent = `${name} · ${formatBytes(size)}`;
  const elapsed = ((Date.now() - startTime) / 1000).toFixed(1);
  const speed   = formatBytes(size / (elapsed || 1)) + '/s';
  const doneMeta = document.getElementById('done-meta');
  if (doneMeta) {
    doneMeta.innerHTML = `<span>${mode}</span><span>${elapsed}s · avg ${speed}</span>`;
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

function showError(msg) {
  if (!hasValidResumeCheckpoint()) {
    clearResumeCheckpoint();
  }
  if (activeStorageSink && activeStorageSink.backend === 'sw') {
    activeStorageSink.abort(msg || 'Transfer error');
  }
  if (diskWritableStream && !hasValidResumeForBackend('fsa') && !hasValidResumeForBackend('opfs')) {
    if (typeof diskWritableStream.abort === 'function') {
      Promise.resolve(diskWritableStream.abort()).catch(() => {});
    }
    diskWritableStream = null;
    diskFileHandle = null;
  }
  if (useIndexedDB && !hasValidResumeForBackend('idb')) {
    clearIDB().catch(console.error);
  }
  const targetOpfsName = (useOPFS && diskFileHandle && diskFileHandle.name) ? diskFileHandle.name : activeOpfsFileName;
  cleanupOPFSFiles(targetOpfsName).catch(() => {});
  if (!hasValidResumeForBackend('ram')) {
    receivedChunks = [];
  }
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


// ── Client-Side QR Code Generator ──
function QRCodeGenerator(typeNumber, ecl) {
  var PAD0 = 0xEC, PAD1 = 0x11;
  var _type = typeNumber || 0, _ecl = ecl === 'L' ? 1 : 0;
  var _modules = null, _moduleCount = 0, _dataCache = null, _dataList = [];
  var _this = {};

  _this.addData = function(data) { _dataList.push(QR8BitByte(data)); _dataCache = null; };
  _this.isDark = function(r, c) { return _modules[r][c]; };
  _this.getModuleCount = function() { return _moduleCount; };

  _this.make = function() {
    if (_type < 1) {
      for (var t = 1; t <= 20; t++) {
        var rs = QRRSBlock.getRSBlocks(t, _ecl);
        var buf = QRBitBuffer(), totalData = 0;
        for (var i = 0; i < rs.length; i++) totalData += rs[i].dataCount;
        for (var i = 0; i < _dataList.length; i++) {
          var d = _dataList[i];
          buf.put(d.mode, 4);
          buf.put(d.getLength(), t < 10 ? 8 : 16);
          d.write(buf);
        }
        if (buf.length <= totalData * 8) { _type = t; break; }
      }
    }
    makeImpl(getBestMask());
  };

  var makeImpl = function(mask) {
    _moduleCount = _type * 4 + 17;
    _modules = new Array(_moduleCount);
    for (var r = 0; r < _moduleCount; r++) {
      _modules[r] = new Array(_moduleCount);
      for (var c = 0; c < _moduleCount; c++) _modules[r][c] = null;
    }
    setupProbe(0, 0); setupProbe(_moduleCount - 7, 0); setupProbe(0, _moduleCount - 7);
    setupAdjust(); setupTiming(); setupTypeInfo(mask);
    if (_type >= 7) setupTypeNumber();
    if (!_dataCache) _dataCache = createData(_type, _ecl, _dataList);
    mapData(_dataCache, mask);
  };

  var setupProbe = function(row, col) {
    for (var r = -1; r <= 7; r++) {
      if (row + r <= -1 || _moduleCount <= row + r) continue;
      for (var c = -1; c <= 7; c++) {
        if (col + c <= -1 || _moduleCount <= col + c) continue;
        _modules[row + r][col + c] = ((0 <= r && r <= 6 && (c == 0 || c == 6)) || (0 <= c && c <= 6 && (r == 0 || r == 6)) || (2 <= r && r <= 4 && 2 <= c && c <= 4));
      }
    }
  };

  var getBestMask = function() {
    var minLost = Infinity, best = 0;
    for (var i = 0; i < 8; i++) {
      makeImpl(i);
      var lost = QRUtil.getLostPoint(_this);
      if (lost < minLost) { minLost = lost; best = i; }
    }
    return best;
  };

  var setupTiming = function() {
    for (var r = 8; r < _moduleCount - 8; r++) { if (_modules[r][6] == null) _modules[r][6] = (r % 2 == 0); }
    for (var c = 8; c < _moduleCount - 8; c++) { if (_modules[6][c] == null) _modules[6][c] = (c % 2 == 0); }
  };

  var setupAdjust = function() {
    var pos = QRUtil.getPatternPosition(_type);
    for (var i = 0; i < pos.length; i++) {
      for (var j = 0; j < pos.length; j++) {
        var r0 = pos[i], c0 = pos[j];
        if (_modules[r0][c0] != null) continue;
        for (var r = -2; r <= 2; r++) {
          for (var c = -2; c <= 2; c++) {
            _modules[r0 + r][c0 + c] = (r == -2 || r == 2 || c == -2 || c == 2 || (r == 0 && c == 0));
          }
        }
      }
    }
  };

  var setupTypeNumber = function() {
    var bits = QRUtil.getBCHTypeNumber(_type);
    for (var i = 0; i < 18; i++) {
      var mod = (((bits >> i) & 1) == 1);
      _modules[Math.floor(i / 3)][i % 3 + _moduleCount - 11] = mod;
      _modules[i % 3 + _moduleCount - 11][Math.floor(i / 3)] = mod;
    }
  };

  var setupTypeInfo = function(mask) {
    var data = (_ecl << 3) | mask;
    var bits = QRUtil.getBCHTypeInfo(data);
    for (var i = 0; i < 15; i++) {
      var mod = (((bits >> i) & 1) == 1);
      if (i < 6) _modules[i][8] = mod;
      else if (i < 8) _modules[i + 1][8] = mod;
      else _modules[_moduleCount - 15 + i][8] = mod;

      if (i < 8) _modules[8][_moduleCount - i - 1] = mod;
      else if (i < 9) _modules[8][15 - i] = mod;
      else _modules[8][14 - i] = mod;
    }
    _modules[_moduleCount - 8][8] = true;
  };

  var mapData = function(data, mask) {
    var inc = -1, row = _moduleCount - 1, bitIndex = 7, byteIndex = 0;
    for (var col = _moduleCount - 1; col > 0; col -= 2) {
      if (col == 6) col--;
      while (true) {
        for (var c = 0; c < 2; c++) {
          if (_modules[row][col - c] == null) {
            var dark = false;
            if (byteIndex < data.length) dark = (((data[byteIndex] >>> bitIndex) & 1) == 1);
            if (QRUtil.getMask(mask, row, col - c)) dark = !dark;
            _modules[row][col - c] = dark;
            bitIndex--;
            if (bitIndex == -1) { byteIndex++; bitIndex = 7; }
          }
        }
        row += inc;
        if (row < 0 || _moduleCount <= row) { row -= inc; inc = -inc; break; }
      }
    }
  };

  var createData = function(type, ecl, dataList) {
    var rsBlocks = QRRSBlock.getRSBlocks(type, ecl);
    var buf = QRBitBuffer(), totalData = 0;
    for (var i = 0; i < rsBlocks.length; i++) totalData += rsBlocks[i].dataCount;
    for (var i = 0; i < dataList.length; i++) {
      var d = dataList[i];
      buf.put(d.mode, 4);
      buf.put(d.getLength(), type < 10 ? 8 : 16);
      d.write(buf);
    }
    if (buf.length + 4 <= totalData * 8) buf.put(0, 4);
    while (buf.length % 8 != 0) buf.putBit(false);
    while (buf.length < totalData * 8) {
      buf.put(PAD0, 8);
      if (buf.length < totalData * 8) buf.put(PAD1, 8);
    }
    return createBytes(buf, rsBlocks);
  };

  var createBytes = function(buf, rsBlocks) {
    var offset = 0, maxDc = 0, maxEc = 0;
    var dcdata = new Array(rsBlocks.length), ecdata = new Array(rsBlocks.length);
    for (var r = 0; r < rsBlocks.length; r++) {
      var dc = rsBlocks[r].dataCount, ec = rsBlocks[r].totalCount - dc;
      maxDc = Math.max(maxDc, dc); maxEc = Math.max(maxEc, ec);
      dcdata[r] = new Array(dc);
      for (var i = 0; i < dc; i++) dcdata[r][i] = 0xff & buf.buffer[i + offset];
      offset += dc;
      var rsPoly = QRUtil.getECPoly(ec);
      var rawPoly = QRPolynomial(dcdata[r], rsPoly.getLength() - 1);
      var modPoly = rawPoly.mod(rsPoly);
      ecdata[r] = new Array(rsPoly.getLength() - 1);
      for (var i = 0; i < ecdata[r].length; i++) {
        var idx = i + modPoly.getLength() - ecdata[r].length;
        ecdata[r][i] = (idx >= 0) ? modPoly.get(idx) : 0;
      }
    }
    var totalCodeCount = 0;
    for (var i = 0; i < rsBlocks.length; i++) totalCodeCount += rsBlocks[i].totalCount;
    var data = new Array(totalCodeCount), index = 0;
    for (var i = 0; i < maxDc; i++) {
      for (var r = 0; r < rsBlocks.length; r++) { if (i < dcdata[r].length) data[index++] = dcdata[r][i]; }
    }
    for (var i = 0; i < maxEc; i++) {
      for (var r = 0; r < rsBlocks.length; r++) { if (i < ecdata[r].length) data[index++] = ecdata[r][i]; }
    }
    return data;
  };

  return _this;
}

var QRUtil = {
  PATTERN_POSITION_TABLE: ";6,18;6,22;6,26;6,30;6,34;6,22,38;6,24,42;6,26,46;6,28,50;6,30,54;6,32,58;6,34,62;6,26,46,66;6,26,48,70;6,26,50,74;6,30,54,78;6,30,56,82;6,30,58,86;6,34,62,90;6,28,50,72,94".split(";").map(function(s) { return s ? s.split(",").map(Number) : []; }),
  G15: 1335, G18: 7973, G15_MASK: 21522,
  getBCHTypeInfo: function(d) {
    var dd = d << 10;
    while (QRUtil.getBCHDigit(dd) - QRUtil.getBCHDigit(QRUtil.G15) >= 0) dd ^= (QRUtil.G15 << (QRUtil.getBCHDigit(dd) - QRUtil.getBCHDigit(QRUtil.G15)));
    return ((d << 10) | dd) ^ QRUtil.G15_MASK;
  },
  getBCHTypeNumber: function(d) {
    var dd = d << 12;
    while (QRUtil.getBCHDigit(dd) - QRUtil.getBCHDigit(QRUtil.G18) >= 0) dd ^= (QRUtil.G18 << (QRUtil.getBCHDigit(dd) - QRUtil.getBCHDigit(QRUtil.G18)));
    return (d << 12) | dd;
  },
  getBCHDigit: function(d) {
    var digit = 0; while (d != 0) { digit++; d >>>= 1; } return digit;
  },
  getPatternPosition: function(type) {
    return QRUtil.PATTERN_POSITION_TABLE[type - 1] || [];
  },
  getMask: function(mask, i, j) {
    switch (mask) {
      case 0: return (i + j) % 2 == 0;
      case 1: return i % 2 == 0;
      case 2: return j % 3 == 0;
      case 3: return (i + j) % 3 == 0;
      case 4: return (Math.floor(i / 2) + Math.floor(j / 3)) % 2 == 0;
      case 5: return (i * j) % 2 + (i * j) % 3 == 0;
      case 6: return ((i * j) % 2 + (i * j) % 3) % 2 == 0;
      case 7: return ((i * j) % 3 + (i + j) % 2) % 2 == 0;
      default: return false;
    }
  },
  getECPoly: function(ecLength) {
    var a = QRPolynomial([1], 0);
    for (var i = 0; i < ecLength; i++) a = a.multiply(QRPolynomial([1, QRMath.gexp(i)], 0));
    return a;
  },
  getLostPoint: function(qr) {
    var count = qr.getModuleCount(), lost = 0;
    for (var r = 0; r < count; r++) {
      for (var c = 0; c < count; c++) {
        var same = 0, dark = qr.isDark(r, c);
        for (var dr = -1; dr <= 1; dr++) {
          if (r + dr < 0 || count <= r + dr) continue;
          for (var dc = -1; dc <= 1; dc++) {
            if (c + dc < 0 || count <= c + dc || (dr == 0 && dc == 0)) continue;
            if (dark == qr.isDark(r + dr, c + dc)) same++;
          }
        }
        if (same > 5) lost += (3 + same - 5);
      }
    }
    return lost;
  }
};

var QRMath = (function() {
  var exp = new Uint8Array(256), log = new Uint8Array(256);
  for (var i = 0, x = 1; i < 255; i++) { exp[i] = x; log[x] = i; x = (x << 1) ^ ((x & 0x80) ? 0x11d : 0); }
  exp[255] = exp[0];
  return { glog: function(n) { return log[n]; }, gexp: function(n) { return exp[(n % 255 + 255) % 255]; } };
})();

function QRPolynomial(num, shift) {
  var offset = 0; while (offset < num.length && num[offset] == 0) offset++;
  var _num = new Array(num.length - offset + shift);
  for (var i = 0; i < num.length - offset; i++) _num[i] = num[i + offset];
  for (var i = 0; i < shift; i++) _num[num.length - offset + i] = 0;
  var _this = {};
  _this.get = function(i) { return _num[i]; };
  _this.getLength = function() { return _num.length; };
  _this.multiply = function(e) {
    var n = new Array(_this.getLength() + e.getLength() - 1);
    for (var i = 0; i < n.length; i++) n[i] = 0;
    for (var i = 0; i < _this.getLength(); i++) {
      for (var j = 0; j < e.getLength(); j++) {
        n[i + j] ^= QRMath.gexp(QRMath.glog(_this.get(i)) + QRMath.glog(e.get(j)));
      }
    }
    return QRPolynomial(n, 0);
  };
  _this.mod = function(e) {
    if (_this.getLength() - e.getLength() < 0) return _this;
    var ratio = QRMath.glog(_this.get(0)) - QRMath.glog(e.get(0));
    var n = new Array(_this.getLength());
    for (var i = 0; i < _this.getLength(); i++) n[i] = _this.get(i);
    for (var i = 0; i < e.getLength(); i++) n[i] ^= QRMath.gexp(QRMath.glog(e.get(i)) + ratio);
    return QRPolynomial(n, 0).mod(e);
  };
  return _this;
}

function QRRSBlock(totalCount, dataCount) { return { totalCount: totalCount, dataCount: dataCount }; }

QRRSBlock.RS_BLOCK_TABLE = "1,26,16;1,26,19|1,44,28;1,44,34|1,70,44;1,70,55|2,50,32;1,100,80|2,67,43;1,134,108|4,43,27;2,86,68|4,49,31;2,98,78|2,60,38,2,61,39;2,121,97|3,58,36,2,59,37;2,146,116|4,69,43,1,70,44;2,86,68,2,87,69|1,80,50,4,81,51;4,101,81|6,58,36,2,59,37;2,116,92,2,117,93|8,59,37,1,60,38;4,133,107|4,64,40,5,65,41;3,145,115,1,146,116|5,65,41,5,66,42;5,109,87,1,110,88|7,73,45,3,74,46;5,122,98,1,123,99|10,74,46,1,75,47;1,135,107,5,136,108|9,69,43,4,70,44;5,150,120,1,151,121|3,70,44,11,71,45;3,141,113,4,142,114|3,67,41,13,68,42;3,135,107,5,136,108".split("|").map(function(s) {
  return s.split(";").map(function(e) { return e.split(",").map(Number); });
});

QRRSBlock.getRSBlocks = function(type, ecl) {
  var row = QRRSBlock.RS_BLOCK_TABLE[type - 1];
  var rsBlock = row ? row[ecl] : null;
  if (!rsBlock) throw new Error("bad rs block @ " + type);
  var list = [];
  for (var i = 0; i < rsBlock.length; i += 3) {
    for (var j = 0; j < rsBlock[i]; j++) list.push(QRRSBlock(rsBlock[i + 1], rsBlock[i + 2]));
  }
  return list;
};

function QRBitBuffer() {
  var _this = { buffer: [], length: 0 };
  _this.put = function(num, len) { for (var i = 0; i < len; i++) _this.putBit((((num >>> (len - i - 1)) & 1) == 1)); };
  _this.putBit = function(bit) {
    var idx = Math.floor(_this.length / 8);
    if (_this.buffer.length <= idx) _this.buffer.push(0);
    if (bit) _this.buffer[idx] |= (0x80 >>> (_this.length % 8));
    _this.length++;
  };
  return _this;
}

function QR8BitByte(data) {
  var bytes = [];
  for (var i = 0; i < data.length; i++) {
    var code = data.charCodeAt(i);
    if (code < 0x80) bytes.push(code);
    else if (code < 0x800) { bytes.push(0xc0 | (code >> 6)); bytes.push(0x80 | (code & 0x3f)); }
    else if (code < 0xd800 || code >= 0xe000) { bytes.push(0xe0 | (code >> 12)); bytes.push(0x80 | ((code >> 6) & 0x3f)); bytes.push(0x80 | (code & 0x3f)); }
    else { i++; code = 0x10000 + (((code & 0x33f) << 10) | (data.charCodeAt(i) & 0x3ff)); bytes.push(0xf0 | (code >> 18)); bytes.push(0x80 | ((code >> 12) & 0x3f)); bytes.push(0x80 | ((code >> 6) & 0x3f)); bytes.push(0x80 | (code & 0x3f)); }
  }
  return { mode: 4, getLength: function() { return bytes.length; }, write: function(b) { for (var i = 0; i < bytes.length; i++) b.put(bytes[i], 8); } };
}

function generateClientQRCodeDataURL(text) {
  if (!text) return '';
  var qr;
  try {
    qr = QRCodeGenerator(0, 'M');
    qr.addData(text);
    qr.make();
  } catch (qrErr) {
    if (typeof generateQRCodeDataURL === 'function') {
      return generateQRCodeDataURL(text);
    }
    throw qrErr;
  }
  var count = qr.getModuleCount();
  var cellSize = 4, margin = 16;
  var size = count * cellSize + margin * 2;

  if (typeof document !== 'undefined' && document.createElement) {
    try {
      var canvas = document.createElement('canvas');
      canvas.width = size; canvas.height = size;
      var ctx = canvas.getContext ? canvas.getContext('2d') : null;
      if (ctx) {
        ctx.fillStyle = '#ffffff'; ctx.fillRect(0, 0, size, size);
        ctx.fillStyle = '#000000';
        for (var r = 0; r < count; r++) {
          for (var c = 0; c < count; c++) {
            if (qr.isDark(r, c)) ctx.fillRect(c * cellSize + margin, r * cellSize + margin, cellSize, cellSize);
          }
        }
        var pngUrl = canvas.toDataURL('image/png');
        if (typeof pngUrl === 'string' && pngUrl.startsWith('data:image/')) {
          return pngUrl;
        }
      }
    } catch (e) {}
  }

  var d = '';
  for (var r = 0; r < count; r++) {
    for (var c = 0; c < count; c++) {
      if (qr.isDark(r, c)) {
        var x = c * cellSize + margin, y = r * cellSize + margin;
        d += 'M' + x + ',' + y + 'h' + cellSize + 'v' + cellSize + 'h-' + cellSize + 'z';
      }
    }
  }
  var svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ' + size + ' ' + size + '"><rect width="100%" height="100%" fill="#ffffff"/><path d="' + d + '" fill="#000000"/></svg>';
  return 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg);
}

function renderClientQRCode(text, imgElement) {
  if (!imgElement) return;
  imgElement.src = generateClientQRCodeDataURL(text);
  imgElement.classList.remove('hidden');
}


// ── Web Sender States & Functions ──
let senderFile = null;
let senderPeerConnection = null;
let senderDataChannel = null;
let senderSessionID = null;
let senderControlToken = null;
let isSenderPolling = false;
let senderAborted = false;
let senderEncryptionKey = null;

function senderRelayHeaders(extra = {}) {
  const headers = { ...extra };
  if (senderControlToken) headers['X-Relay-Sender-Token'] = senderControlToken;
  return headers;
}

function handleSenderFileSelect(file) {
  if (!file) return;
  senderFile = file;
  const nameEl = document.getElementById('sender-file-name');
  if (nameEl) nameEl.textContent = file.name;
  const sizeEl = document.getElementById('sender-file-size');
  if (sizeEl) sizeEl.textContent = formatBytes(file.size);
  const iconEl = document.getElementById('sender-file-icon-wrap');
  if (iconEl) iconEl.innerHTML = mimeIcon(file.type);
  setState('send-ready');
}

async function startSenderSharing() {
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

    setLoadingSub('Creating WebRTC peer connection…');
    senderPeerConnection = new RTCPeerConnection({ iceServers: getIceServers({}) });
    
    const localCandidates = [];
    let senderStatePublished = false;
    let candidatePublishTimer = null;
    const publishCandidateUpdate = () => {
      if (typeof window !== 'undefined' && window.__BEAM_TEST_ENV__) return;
      if (!senderStatePublished || candidatePublishTimer !== null) return;
      candidatePublishTimer = setTimeout(async () => {
        candidatePublishTimer = null;
        try {
          await safeFetch(`${backend}/relay/state?session=${senderSessionID}`, {
            method: 'POST',
            headers: senderRelayHeaders({ 'Content-Type': 'application/json' }),
            body: JSON.stringify({ candidates: localCandidates })
          });
        } catch (error) {
          console.warn('Unable to publish updated ICE candidates:', error);
        }
      }, 50);
    };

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
      (typeof window !== 'undefined' && window.__BEAM_TEST_ENV__) ? 10 : 750
    );


    setLoadingSub('Publishing SDP offer to relay…');
    const stateRes = await safeFetch(`${backend}/relay/state?session=${senderSessionID}`, {
      method: 'POST',
      headers: senderRelayHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({
        offer: senderPeerConnection.localDescription.sdp,
        candidates: localCandidates,
        meta: {
          name: senderFile ? senderFile.name : 'file.bin',
          size: senderFile ? senderFile.size : 0,
          mime: (senderFile && senderFile.type) ? senderFile.type : 'application/octet-stream',
          relay_encrypted: true
        }
      })
    });
    if (!stateRes.ok) throw new Error(`Publish state failed: HTTP ${stateRes.status}`);
    senderStatePublished = true;
    publishCandidateUpdate();

    const baseOrigin = (window.location.origin && window.location.origin !== 'null') ? window.location.origin : 'http://localhost';
    const shareURL = new URL(baseOrigin);
    shareURL.searchParams.set('s', senderSessionID);
    shareURL.searchParams.set('backend', backend);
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

    const urlInput = document.getElementById('send-url-input');
    if (urlInput) urlInput.value = shareURL.href;
    if (!renderQRElements(shareURL.href, 'send-qr-canvas', 'send-qr-img')) {
      throw new Error('Could not generate the sharing QR code');
    }
    
    document.getElementById('send-link-section')?.classList.remove('hidden');
    document.getElementById('send-progress-section')?.classList.add('hidden');
    const statusLabel = document.getElementById('send-status-label');
    if (statusLabel) statusLabel.textContent = "Waiting for receiver…";

    setMode('sender', 'P2P Sender Mode');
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
  isSenderPolling = true;

  while (isSenderPolling && !senderAborted) {
    try {
      const pollRes = await safeFetch(`${backend}/relay/poll?session=${senderSessionID}`, {
        headers: senderRelayHeaders()
      });
      if (!pollRes.ok) {
        if (pollRes.status === 404 || pollRes.status === 410) {
          break;
        }
        await new Promise(resolve => setTimeout(resolve, 2000));
        continue;
      }

      const data = await pollRes.json();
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
        document.getElementById('send-link-section').classList.add('hidden');
        document.getElementById('send-progress-section').classList.remove('hidden');
        document.getElementById('send-status-label').textContent = "Streaming via HTTP relay…";
        await streamFileToHTTP(backend);
        break;
      } else if (data.action === 'upload') {
        document.getElementById('send-link-section').classList.add('hidden');
        document.getElementById('send-progress-section').classList.remove('hidden');
        document.getElementById('send-status-label').textContent = "Receiving file from relay…";
        await receiveFileFromHTTP(backend, data.filename);
        break;
      } else {
        await new Promise(resolve => setTimeout(resolve, 1000));
      }
    } catch (err) {
      console.warn("Polling error:", err);
      await new Promise(resolve => setTimeout(resolve, 2000));
    }
  }
  isSenderPolling = false;
}

async function streamFileToHTTP(backend) {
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
        const res = await fetch(`${backend}/relay/data?session=${senderSessionID}`, {
          method: 'POST',
          headers: senderRelayHeaders(),
          body: stream,
          duplex: 'half'
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        document.getElementById('send-status-label').textContent = "Transfer Complete!";
        return;
      } catch (err) {
        if (!(err instanceof TypeError)) throw err;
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

    xhr.open('POST', `${backend}/relay/data?session=${senderSessionID}`, true);
    if (senderControlToken) xhr.setRequestHeader('X-Relay-Sender-Token', senderControlToken);
    xhr.send(payload);
    await uploadPromise;

  } catch (err) {
    showError(`HTTP upload failed: ${err.message}`);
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

async function receiveFileFromHTTP(backend, filename) {
  const url = `${backend}/relay/pull?session=${senderSessionID}`;
  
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

    const res = await safeFetch(url, { headers: senderRelayHeaders() });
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
var GF256_EXP = typeof GF256_EXP !== 'undefined' ? GF256_EXP : new Uint8Array(512);
var GF256_LOG = typeof GF256_LOG !== 'undefined' ? GF256_LOG : new Uint8Array(256);
(function initGF256() {
  let x = 1;
  for (let i = 0; i < 255; i++) {
    GF256_EXP[i] = x;
    GF256_EXP[i + 255] = x;
    GF256_LOG[x] = i;
    x <<= 1;
    if (x & 256) x ^= 285;
  }
})();

function gfMul(x, y) {
  if (x === 0 || y === 0) return 0;
  return GF256_EXP[GF256_LOG[x] + GF256_LOG[y]];
}

function rsGeneratorPoly(degree) {
  let poly = [1];
  for (let i = 0; i < degree; i++) {
    const nextPoly = new Array(poly.length + 1).fill(0);
    const alpha = GF256_EXP[i];
    for (let j = 0; j < poly.length; j++) {
      nextPoly[j] ^= gfMul(poly[j], alpha);
      nextPoly[j + 1] ^= poly[j];
    }
    poly = nextPoly;
  }
  return poly;
}

function rsRemainder(data, eccCount) {
  const gen = rsGeneratorPoly(eccCount);
  const res = new Uint8Array(data.length + eccCount);
  res.set(data);
  for (let i = 0; i < data.length; i++) {
    const coef = res[i];
    if (coef !== 0) {
      for (let j = 0; j < gen.length; j++) {
        res[i + j] ^= gfMul(gen[j], coef);
      }
    }
  }
  return res.slice(data.length);
}

const QR_VERSIONS_L = [
  null,
  [1, 21, 19, [[1, 19]], 7],
  [2, 25, 34, [[1, 34]], 10],
  [3, 29, 55, [[1, 55]], 15],
  [4, 33, 80, [[1, 80]], 20],
  [5, 37, 108, [[1, 108]], 26],
  [6, 41, 136, [[2, 68]], 18],
  [7, 45, 156, [[2, 78]], 20],
  [8, 49, 194, [[2, 97]], 24],
  [9, 53, 232, [[2, 116]], 30],
  [10, 57, 274, [[2, 68], [2, 69]], 18],
  [11, 61, 324, [[4, 81]], 20],
  [12, 65, 370, [[2, 92], [2, 93]], 24],
  [13, 69, 428, [[4, 107]], 26],
  [14, 73, 461, [[3, 115], [1, 116]], 30],
  [15, 77, 523, [[5, 87], [1, 88]], 22],
  [16, 81, 586, [[5, 97], [1, 98]], 24],
  [17, 85, 644, [[1, 107], [5, 108]], 28],
  [18, 89, 718, [[5, 120], [1, 121]], 30],
  [19, 93, 792, [[3, 113], [4, 114]], 28],
  [20, 97, 858, [[3, 107], [5, 108]], 28],
  [21, 101, 929, [[4, 116], [4, 117]], 28],
  [22, 105, 1003, [[2, 111], [7, 112]], 28],
  [23, 109, 1091, [[4, 121], [5, 122]], 30],
  [24, 113, 1171, [[6, 117], [4, 118]], 30],
  [25, 117, 1273, [[8, 106], [4, 107]], 26],
  [26, 121, 1347, [[10, 114], [2, 115]], 28],
  [27, 125, 1425, [[8, 122], [4, 123]], 30],
  [28, 129, 1501, [[3, 117], [10, 118]], 30],
  [29, 133, 1581, [[7, 116], [7, 117]], 30],
  [30, 137, 1677, [[5, 115], [10, 116]], 30],
  [31, 141, 1782, [[13, 115], [3, 116]], 30],
  [32, 145, 1897, [[17, 115]], 30],
  [33, 149, 2022, [[17, 115], [1, 116]], 30],
  [34, 153, 2157, [[19, 113], [1, 114]], 30],
  [35, 157, 2301, [[18, 107], [4, 108]], 30],
  [36, 161, 2431, [[22, 110], [1, 111]], 30],
  [37, 165, 2561, [[21, 111], [2, 112]], 30],
  [38, 169, 2711, [[19, 112], [5, 113]], 30],
  [39, 173, 2871, [[22, 114], [4, 115]], 30],
  [40, 177, 3031, [[22, 112], [7, 113]], 30]
];

const QR_ALIGN_POS = [
  null,
  [], [6, 18], [6, 22], [6, 26], [6, 30], [6, 34],
  [6, 22, 38], [6, 24, 42], [6, 26, 46], [6, 28, 50],
  [6, 30, 54], [6, 32, 58], [6, 34, 62], [6, 26, 46, 66],
  [6, 26, 48, 70], [6, 26, 50, 74], [6, 30, 54, 78], [6, 30, 56, 82],
  [6, 30, 58, 86], [6, 34, 62, 90], [6, 28, 50, 72, 94], [6, 26, 50, 74, 98],
  [6, 30, 54, 78, 102], [6, 28, 54, 80, 106], [6, 32, 58, 84, 110], [6, 30, 58, 86, 114],
  [6, 34, 62, 90, 118], [6, 26, 50, 74, 98, 122], [6, 30, 54, 78, 102, 126], [6, 26, 52, 78, 104, 130],
  [6, 30, 56, 82, 108, 134], [6, 34, 60, 86, 112, 138], [6, 30, 58, 86, 114, 142], [6, 34, 62, 90, 118, 146],
  [6, 30, 54, 78, 102, 126, 150], [6, 24, 50, 76, 102, 128, 154], [6, 28, 54, 80, 106, 132, 158], [6, 32, 58, 84, 110, 136, 162],
  [6, 26, 54, 82, 110, 138, 166], [6, 30, 58, 86, 114, 142, 170]
];

function getFormatBits(ecLevel, mask) {
  const data = (ecLevel << 3) | mask;
  let rem = data << 10;
  const g = 0x537;
  for (let i = 4; i >= 0; i--) {
    if (rem & (1 << (i + 10))) {
      rem ^= g << i;
    }
  }
  return ((data << 10) | rem) ^ 0x5412;
}

function getVersionBits(version) {
  let rem = version << 12;
  const g = 0x1f25;
  for (let i = 5; i >= 0; i--) {
    if (rem & (1 << (i + 12))) {
      rem ^= g << i;
    }
  }
  return (version << 12) | rem;
}

function generateQRCodeSVG(text) {
  const utf8Encoder = new (typeof TextEncoder !== 'undefined' ? TextEncoder : require('util').TextEncoder)();
  const textBytes = utf8Encoder.encode(text);

  let ver = 1;
  while (ver <= 40) {
    const spec = QR_VERSIONS_L[ver];
    const totalData = spec[2];
    const charCountBits = ver >= 10 ? 16 : 8;
    const headerBits = 4 + charCountBits;
    const availableBytes = Math.floor((totalData * 8 - headerBits) / 8);
    if (textBytes.length <= availableBytes) break;
    ver++;
  }
  if (ver > 40) throw new Error('Text too long for QR code');

  const spec = QR_VERSIONS_L[ver];
  const verNumber = spec[0];
  const size = spec[1];
  const maxDataBytes = spec[2];
  const blockSpecs = spec[3];
  const ecBytesPerBlock = spec[4];

  const bitBuf = [];
  function pushBits(val, count) {
    for (let i = count - 1; i >= 0; i--) {
      bitBuf.push((val >> i) & 1);
    }
  }

  pushBits(4, 4);
  const countBits = verNumber >= 10 ? 16 : 8;
  pushBits(textBytes.length, countBits);
  for (let i = 0; i < textBytes.length; i++) {
    pushBits(textBytes[i], 8);
  }

  const maxBits = maxDataBytes * 8;
  const termBits = Math.min(4, maxBits - bitBuf.length);
  if (termBits > 0) pushBits(0, termBits);

  while (bitBuf.length % 8 !== 0) bitBuf.push(0);

  const padBytes = [0xec, 0x11];
  let padIdx = 0;
  while (bitBuf.length < maxBits) {
    pushBits(padBytes[padIdx], 8);
    padIdx = (padIdx + 1) % 2;
  }

  const dataBytes = new Uint8Array(maxDataBytes);
  for (let i = 0; i < maxDataBytes; i++) {
    let b = 0;
    for (let j = 0; j < 8; j++) {
      b = (b << 1) | bitBuf[i * 8 + j];
    }
    dataBytes[i] = b;
  }

  const dataBlocks = [];
  const ecBlocks = [];
  let byteOffset = 0;
  for (let s = 0; s < blockSpecs.length; s++) {
    const numBlocks = blockSpecs[s][0];
    const blockLen = blockSpecs[s][1];
    for (let b = 0; b < numBlocks; b++) {
      const bData = dataBytes.slice(byteOffset, byteOffset + blockLen);
      byteOffset += blockLen;
      const bEc = rsRemainder(bData, ecBytesPerBlock);
      dataBlocks.push(bData);
      ecBlocks.push(bEc);
    }
  }

  const finalCodewords = [];
  let maxBlockLen = 0;
  for (let i = 0; i < dataBlocks.length; i++) {
    if (dataBlocks[i].length > maxBlockLen) maxBlockLen = dataBlocks[i].length;
  }
  for (let i = 0; i < maxBlockLen; i++) {
    for (let b = 0; b < dataBlocks.length; b++) {
      if (i < dataBlocks[b].length) {
        finalCodewords.push(dataBlocks[b][i]);
      }
    }
  }

  for (let i = 0; i < ecBytesPerBlock; i++) {
    for (let b = 0; b < ecBlocks.length; b++) {
      finalCodewords.push(ecBlocks[b][i]);
    }
  }

  const finalBits = [];
  for (let i = 0; i < finalCodewords.length; i++) {
    for (let j = 7; j >= 0; j--) {
      finalBits.push((finalCodewords[i] >> j) & 1);
    }
  }

  const grid = Array.from({ length: size }, () => new Uint8Array(size));
  const reserved = Array.from({ length: size }, () => new Uint8Array(size));

  function setModule(r, c, isDark, isRes = true) {
    grid[r][c] = isDark ? 1 : 2;
    if (isRes) reserved[r][c] = 1;
  }

  function drawFinder(r0, c0) {
    for (let r = -1; r <= 7; r++) {
      for (let c = -1; c <= 7; c++) {
        const rr = r0 + r;
        const cc = c0 + c;
        if (rr >= 0 && rr < size && cc >= 0 && cc < size) {
          const isDark = (r >= 0 && r <= 6 && (r === 0 || r === 6 || c === 0 || c === 6 || (r >= 2 && r <= 4 && c >= 2 && c <= 4)));
          setModule(rr, cc, isDark);
        }
      }
    }
  }

  drawFinder(0, 0);
  drawFinder(0, size - 7);
  drawFinder(size - 7, 0);

  for (let i = 8; i < size - 8; i++) {
    if (!reserved[6][i]) setModule(6, i, i % 2 === 0);
    if (!reserved[i][6]) setModule(i, 6, i % 2 === 0);
  }

  const alignCoords = QR_ALIGN_POS[verNumber];
  for (let i = 0; i < alignCoords.length; i++) {
    for (let j = 0; j < alignCoords.length; j++) {
      const r0 = alignCoords[i];
      const c0 = alignCoords[j];
      let overlap = false;
      for (let dr = -2; dr <= 2; dr++) {
        for (let dc = -2; dc <= 2; dc++) {
          if (reserved[r0 + dr] && reserved[r0 + dr][c0 + dc]) overlap = true;
        }
      }
      if (!overlap) {
        for (let dr = -2; dr <= 2; dr++) {
          for (let dc = -2; dc <= 2; dc++) {
            const isDark = Math.max(Math.abs(dr), Math.abs(dc)) !== 1;
            setModule(r0 + dr, c0 + dc, isDark);
          }
        }
      }
    }
  }

  setModule(4 * verNumber + 9, 8, true);

  for (let i = 0; i < 9; i++) {
    if (!reserved[8][i]) reserved[8][i] = 1;
    if (!reserved[i][8]) reserved[i][8] = 1;
    if (!reserved[8][size - 1 - i]) reserved[8][size - 1 - i] = 1;
    if (!reserved[size - 1 - i][8]) reserved[size - 1 - i][8] = 1;
  }

  if (verNumber >= 7) {
    for (let r = 0; r < 6; r++) {
      for (let c = 0; c < 3; c++) {
        reserved[r][size - 11 + c] = 1;
        reserved[size - 11 + c][r] = 1;
      }
    }
  }

  let bitIdx = 0;
  let dir = -1;
  let col = size - 1;
  while (col > 0) {
    if (col === 6) col--;
    const rowStart = dir === -1 ? size - 1 : 0;
    const rowEnd = dir === -1 ? -1 : size;
    for (let r = rowStart; r !== rowEnd; r += dir) {
      for (let c = col; c >= col - 1; c--) {
        if (!reserved[r][c]) {
          const isDark = bitIdx < finalBits.length ? finalBits[bitIdx++] === 1 : false;
          grid[r][c] = isDark ? 1 : 2;
        }
      }
    }
    dir = -dir;
    col -= 2;
  }

  const mask = 0;
  function isMasked(r, c, pattern) {
    switch (pattern) {
      case 0: return (r + c) % 2 === 0;
      case 1: return r % 2 === 0;
      case 2: return c % 3 === 0;
      case 3: return (r + c) % 3 === 0;
      case 4: return (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0;
      case 5: return ((r * c) % 2 + (r * c) % 3) === 0;
      case 6: return (((r * c) % 2 + (r * c) % 3) % 2) === 0;
      case 7: return (((r + c) % 2 + (r * c) % 3) % 2) === 0;
    }
    return false;
  }

  for (let r = 0; r < size; r++) {
    for (let c = 0; c < size; c++) {
      if (!reserved[r][c]) {
        if (isMasked(r, c, mask)) {
          grid[r][c] = grid[r][c] === 1 ? 2 : 1;
        }
      }
    }
  }

  const formatBits = getFormatBits(1, mask);
  const fmtPos1 = [
    [8, 0], [8, 1], [8, 2], [8, 3], [8, 4], [8, 5], [8, 7], [8, 8],
    [7, 8], [5, 8], [4, 8], [3, 8], [2, 8], [1, 8], [0, 8]
  ];
  const fmtPos2 = [
    [size - 1, 8], [size - 2, 8], [size - 3, 8], [size - 4, 8], [size - 5, 8], [size - 6, 8], [size - 7, 8],
    [8, size - 8], [8, size - 7], [8, size - 6], [8, size - 5], [8, size - 4], [8, size - 3], [8, size - 2], [8, size - 1]
  ];
  for (let i = 0; i < 15; i++) {
    const bit = (formatBits >> i) & 1;
    grid[fmtPos1[i][0]][fmtPos1[i][1]] = bit ? 1 : 2;
    grid[fmtPos2[i][0]][fmtPos2[i][1]] = bit ? 1 : 2;
  }

  if (verNumber >= 7) {
    const verBits = getVersionBits(verNumber);
    for (let i = 0; i < 18; i++) {
      const bit = (verBits >> i) & 1;
      const r = Math.floor(i / 3);
      const c = (i % 3);
      grid[r][size - 11 + c] = bit ? 1 : 2;
      grid[size - 11 + c][r] = bit ? 1 : 2;
    }
  }

  const quietZone = 4;
  const viewBoxSize = size + quietZone * 2;
  let pathD = "";
  for (let r = 0; r < size; r++) {
    for (let c = 0; c < size; c++) {
      if (grid[r][c] === 1) {
        pathD += `M${c + quietZone},${r + quietZone}h1v1h-1z`;
      }
    }
  }

  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${viewBoxSize} ${viewBoxSize}" width="100%" height="100%" shape-rendering="crispEdges"><rect width="100%" height="100%" fill="#ffffff"/><path fill="#000000" d="${pathD}"/></svg>`;
}

function generateQRCodeDataURL(text) {
  const svg = generateQRCodeSVG(text);
  return 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg);
}

function waitForInitialICECandidate(peerConnection, candidates, timeoutMs = 750) {
  const localSDP = peerConnection?.localDescription?.sdp || '';
  const hasCandidateInLocalSDP = /(?:^|\r?\n)a=candidate:/.test(localSDP);
  if (!peerConnection || peerConnection.iceGatheringState === undefined ||
      peerConnection.iceGatheringState === 'complete' || candidates.length > 0 || hasCandidateInLocalSDP) {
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
      if (event.candidate || peerConnection.iceGatheringState === 'complete') finish();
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
    WebRTCStreamDecrypter,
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
    shouldDecryptTransport,
    supportsStreamingRequestBodies,
    parseSessionInput,
    getIceServers,
    renderClientQRCode,
    captureIncomingDataChannel,
    sanitizeReverseFilename
  };
}
