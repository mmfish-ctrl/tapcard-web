// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Compact ISO/IEC 18004 QR Code SVG generator (Byte mode, EC Level L, Versions 1..16).
 * Zero dependencies — used by browser light-clients (no native /api/qr.svg) to render
 * real scannable WebRTC Answer QR codes offline.
 */

// GF(256) with primitive polynomial 0x11d (285)
const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);
(() => {
  let x = 1;
  for (let i = 0; i < 255; i++) {
    GF_EXP[i] = x;
    GF_LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i++) GF_EXP[i] = GF_EXP[i - 255];
})();

function gfMul(a, b) {
  return a && b ? GF_EXP[GF_LOG[a] + GF_LOG[b]] : 0;
}

function rsGenerator(ecLen) {
  let g = [1];
  for (let i = 0; i < ecLen; i++) {
    const next = new Array(g.length + 1).fill(0);
    const root = GF_EXP[i];
    for (let j = 0; j < g.length; j++) {
      next[j] ^= g[j];
      next[j + 1] ^= gfMul(g[j], root);
    }
    g = next;
  }
  return g;
}

function rsEncode(data, ecLen) {
  const gen = rsGenerator(ecLen);
  const res = new Uint8Array(ecLen);
  for (let i = 0; i < data.length; i++) {
    const factor = data[i] ^ res[0];
    res.copyWithin(0, 1);
    res[ecLen - 1] = 0;
    if (factor) {
      for (let j = 0; j < ecLen; j++) res[j] ^= gfMul(gen[j + 1], factor);
    }
  }
  return res;
}

// EC Level L table for Versions 1..16:
// [totalCodewords, ecPerBlock, g1Blocks, g1Data, g2Blocks, g2Data]
const VER_L = [
  null,
  [26, 7, 1, 19, 0, 0],
  [44, 10, 1, 34, 0, 0],
  [70, 15, 1, 55, 0, 0],
  [100, 20, 1, 80, 0, 0],
  [134, 26, 1, 108, 0, 0],
  [172, 18, 2, 68, 0, 0],
  [196, 20, 2, 78, 0, 0],
  [242, 24, 2, 97, 0, 0],
  [292, 30, 2, 116, 0, 0],
  [346, 18, 2, 68, 2, 69],
  [404, 20, 4, 81, 0, 0],
  [466, 24, 2, 92, 2, 93],
  [532, 26, 4, 107, 0, 0],
  [581, 30, 3, 115, 1, 116],
  [655, 22, 5, 87, 1, 88],
  [733, 24, 5, 98, 1, 99],
];

// Alignment pattern center coordinates for Versions 2..16
const ALIGN = [
  null, [],
  [6, 18], [6, 22], [6, 26], [6, 30], [6, 34],
  [6, 22, 38], [6, 24, 42], [6, 26, 46], [6, 28, 50],
  [6, 30, 54], [6, 32, 58], [6, 34, 62],
  [6, 26, 46, 66], [6, 26, 48, 70], [6, 26, 50, 74],
];

function bchFormat(ecBits, maskId) {
  const data = (ecBits << 3) | maskId;
  let rem = data << 10;
  for (let i = 4; i >= 0; i--) {
    if (rem & (1 << (i + 10))) rem ^= 0x537 << i;
  }
  return ((data << 10) | rem) ^ 0x5412;
}

function golayVersion(ver) {
  let rem = ver << 12;
  for (let i = 5; i >= 0; i--) {
    if (rem & (1 << (i + 12))) rem ^= 0x1f25 << i;
  }
  return (ver << 12) | rem;
}

function chooseVersion(byteLen) {
  for (let v = 1; v < VER_L.length; v++) {
    const [, , g1b, g1d, g2b, g2d] = VER_L[v];
    const dataCw = g1b * g1d + g2b * g2d;
    const countBits = v >= 10 ? 16 : 8;
    const neededBits = 4 + countBits + byteLen * 8;
    if (Math.ceil(neededBits / 8) <= dataCw) return v;
  }
  throw new Error('QR_TOO_LONG');
}

function buildCodewords(bytes, ver) {
  const [, ecPerBlock, g1b, g1d, g2b, g2d] = VER_L[ver];
  const dataCw = g1b * g1d + g2b * g2d;
  const bits = [];
  const pushBits = (val, len) => {
    for (let i = len - 1; i >= 0; i--) bits.push((val >>> i) & 1);
  };
  pushBits(0b0100, 4); // Byte mode
  pushBits(bytes.length, ver >= 10 ? 16 : 8);
  for (const b of bytes) pushBits(b, 8);
  const capBits = dataCw * 8;
  for (let i = 0; i < 4 && bits.length < capBits; i++) bits.push(0);
  while (bits.length % 8) bits.push(0);

  const data = new Uint8Array(dataCw);
  let di = 0;
  for (let i = 0; i < bits.length; i += 8) {
    let v = 0;
    for (let j = 0; j < 8; j++) v = (v << 1) | bits[i + j];
    data[di++] = v;
  }
  const pads = [0xec, 0x11];
  let pi = 0;
  while (di < dataCw) data[di++] = pads[pi++ & 1];

  // Split into blocks + RS EC + interleave
  const blocks = [];
  const ecs = [];
  let off = 0;
  for (let i = 0; i < g1b; i++) {
    const blk = data.subarray(off, off + g1d);
    blocks.push(blk);
    ecs.push(rsEncode(blk, ecPerBlock));
    off += g1d;
  }
  for (let i = 0; i < g2b; i++) {
    const blk = data.subarray(off, off + g2d);
    blocks.push(blk);
    ecs.push(rsEncode(blk, ecPerBlock));
    off += g2d;
  }
  const out = [];
  const maxD = Math.max(g1d, g2d);
  for (let i = 0; i < maxD; i++) {
    for (const b of blocks) if (i < b.length) out.push(b[i]);
  }
  for (let i = 0; i < ecPerBlock; i++) {
    for (const e of ecs) out.push(e[i]);
  }
  return out;
}

function makeMatrix(ver, codewords) {
  const n = ver * 4 + 17;
  const mod = Array.from({ length: n }, () => new Uint8Array(n));
  const fn = Array.from({ length: n }, () => new Uint8Array(n)); // 1 = function module

  const setFn = (r, c, v) => {
    if (r >= 0 && r < n && c >= 0 && c < n) {
      mod[r][c] = v ? 1 : 0;
      fn[r][c] = 1;
    }
  };

  // Finder patterns + separators
  const drawFinder = (r0, c0) => {
    for (let dr = -1; dr <= 7; dr++) {
      for (let dc = -1; dc <= 7; dc++) {
        const r = r0 + dr, c = c0 + dc;
        if (r < 0 || r >= n || c < 0 || c >= n) continue;
        const on = (dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6) &&
          (dr === 0 || dr === 6 || dc === 0 || dc === 6 || (dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4));
        setFn(r, c, on);
      }
    }
  };
  drawFinder(0, 0);
  drawFinder(0, n - 7);
  drawFinder(n - 7, 0);

  // Timing patterns
  for (let i = 8; i < n - 8; i++) {
    setFn(6, i, (i & 1) === 0);
    setFn(i, 6, (i & 1) === 0);
  }

  // Alignment patterns (skip only the 3 corners occupied by finder patterns)
  const coords = ALIGN[ver];
  for (const r0 of coords) {
    for (const c0 of coords) {
      if ((r0 <= 8 && c0 <= 8) || (r0 <= 8 && c0 >= n - 9) || (r0 >= n - 9 && c0 <= 8)) continue;
      for (let dr = -2; dr <= 2; dr++) {
        for (let dc = -2; dc <= 2; dc++) {
          const on = Math.max(Math.abs(dr), Math.abs(dc)) !== 1;
          setFn(r0 + dr, c0 + dc, on);
        }
      }
    }
  }

  // Reserve format info areas + dark module
  for (let i = 0; i <= 8; i++) {
    if (i !== 6) { setFn(8, i, 0); setFn(i, 8, 0); }
  }
  for (let i = n - 8; i < n; i++) {
    setFn(8, i, 0);
    setFn(i, 8, 0);
  }
  setFn(n - 8, 8, 1); // Dark module

  // Version info (v >= 7)
  if (ver >= 7) {
    const vb = golayVersion(ver);
    for (let i = 0; i < 18; i++) {
      const bit = (vb >>> i) & 1;
      const r = Math.floor(i / 3);
      const c = n - 11 + (i % 3);
      setFn(r, c, bit);
      setFn(c, r, bit);
    }
  }

  // Place data bits in 2-col zigzag
  let bitIdx = 0;
  const totalBits = codewords.length * 8;
  let upward = true;
  for (let right = n - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let step = 0; step < n; step++) {
      const r = upward ? n - 1 - step : step;
      for (let dx = 0; dx < 2; dx++) {
        const c = right - dx;
        if (fn[r][c]) continue;
        let bit = 0;
        if (bitIdx < totalBits) {
          bit = (codewords[bitIdx >>> 3] >>> (7 - (bitIdx & 7))) & 1;
          bitIdx++;
        }
        mod[r][c] = bit;
      }
    }
    upward = !upward;
  }

  // Evaluate 8 masks (pick lowest penalty)
  const maskPred = [
    (r, c) => ((r + c) & 1) === 0,
    (r) => (r & 1) === 0,
    (_, c) => c % 3 === 0,
    (r, c) => (r + c) % 3 === 0,
    (r, c) => ((Math.floor(r / 2) + Math.floor(c / 3)) & 1) === 0,
    (r, c) => ((r * c) % 2 + (r * c) % 3) === 0,
    (r, c) => (((r * c) % 2 + (r * c) % 3) & 1) === 0,
    (r, c) => (((r + c) % 2 + (r * c) % 3) & 1) === 0,
  ];

  const writeFormat = (grid, maskId) => {
    const fmt = bchFormat(0b01, maskId); // EC Level L = 01
    for (let i = 0; i < 6; i++) grid[8][i] = (fmt >>> (14 - i)) & 1;
    grid[8][7] = (fmt >>> 8) & 1;
    grid[8][8] = (fmt >>> 7) & 1;
    grid[7][8] = (fmt >>> 6) & 1;
    for (let i = 0; i < 6; i++) grid[5 - i][8] = (fmt >>> (5 - i)) & 1;
    for (let i = 0; i < 8; i++) grid[8][n - 1 - i] = (fmt >>> i) & 1;
    for (let i = 0; i < 7; i++) grid[n - 1 - i][8] = (fmt >>> (14 - i)) & 1;
  };

  let bestGrid = null;
  let bestScore = Infinity;
  for (let m = 0; m < 8; m++) {
    const g = mod.map((row) => new Uint8Array(row));
    const pred = maskPred[m];
    for (let r = 0; r < n; r++) {
      for (let c = 0; c < n; c++) {
        if (!fn[r][c] && pred(r, c)) g[r][c] ^= 1;
      }
    }
    writeFormat(g, m);
    // Simple fast penalty (runs + 2x2 blocks + balance)
    let score = 0;
    let dark = 0;
    for (let r = 0; r < n; r++) {
      let runR = 1, runC = 1;
      for (let c = 0; c < n; c++) {
        if (g[r][c]) dark++;
        if (c > 0) {
          if (g[r][c] === g[r][c - 1]) { runR++; if (runR === 5) score += 3; else if (runR > 5) score += 1; }
          else runR = 1;
          if (g[c][r] === g[c - 1][r]) { runC++; if (runC === 5) score += 3; else if (runC > 5) score += 1; }
          else runC = 1;
        }
        if (r > 0 && c > 0 && g[r][c] === g[r - 1][c] && g[r][c] === g[r][c - 1] && g[r][c] === g[r - 1][c - 1]) {
          score += 3;
        }
      }
    }
    score += Math.floor(Math.abs((dark * 100) / (n * n) - 50) / 5) * 10;
    if (score < bestScore) { bestScore = score; bestGrid = g; }
  }
  return bestGrid;
}

export function renderQrSvg(text, { margin = 2, fg = '#111827', bg = '#ffffff' } = {}) {
  const bytes = new TextEncoder().encode(String(text || ''));
  const ver = chooseVersion(bytes.length);
  const grid = makeMatrix(ver, buildCodewords(bytes, ver));
  const n = grid.length;
  const size = n + margin * 2;
  let d = '';
  for (let r = 0; r < n; r++) {
    for (let c = 0; c < n; c++) {
      if (grid[r][c]) d += `M${c + margin},${r + margin}h1v1h-1z`;
    }
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${size} ${size}" shape-rendering="crispEdges"><rect width="100%" height="100%" fill="${bg}"/><path fill="${fg}" d="${d}"/></svg>`;
}
