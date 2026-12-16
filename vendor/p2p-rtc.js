// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * TapCard L1+L2 Serverless P2P Transport (WebRTC DataChannel + Compact SDP Codec).
 *
 * Runs inside Chromium WebView (host) and any modern browser (guest, incl. iPhone Safari):
 *   - 0 relay servers, 0 hotspot, 0 extra native libs (uses WebView's built-in WebRTC).
 *   - Compresses DataChannel SDP + top ICE candidates (prioritizing non-temporary IPv6
 *     and STUN srflx) into ~170-240 byte Base64URL payloads for instant QR/NFC exchange.
 *   - Supports L1→L2 automatic fallback: guest races L1 direct WS hints first (1.2s);
 *     if unreachable (e.g. tablet Wi-Fi ↔ phone 5G), automatically presents Answer QR
 *     for host scan and establishes encrypted DTLS/SCTP WebRTC DataChannel.
 *   - Host bridges each WebRTC peer onto a local loopback WS (127.0.0.1:<port>/ws)
 *     and pushes self-contained cartridge HTML over DataChannel chunks so guests need
 *     zero inbound HTTP reachability to the host.
 */

export const STUN_SERVERS = [
  { urls: 'stun:stun.miwifi.com:3478' },
  { urls: 'stun:stun.qq.com:3478' },
  { urls: 'stun:stun.cloudflare.com:3478' },
  { urls: 'stun:stun.l.google.com:19302' },
];

const CHUNK_SIZE = 14 * 1024;
const GATHER_TIMEOUT_MS = 2200;
const BLE_SERVICE_UUID = '7a9c0001-5461-7043-6172-645032505369';
const BLE_CHAR_UUID = '7a9c0002-5461-7043-6172-645032505369';
const STATIC_HOST_RE = /\.(github\.io|pages\.dev|gitee\.io|netlify\.app|vercel\.app|edgeone\.app)$/i;

function isStaticOnlyBase(base) {
  if (!base) return false;
  try {
    const u = new URL(base);
    return STATIC_HOST_RE.test(u.hostname) || u.searchParams.has('static');
  } catch {
    return false;
  }
}

/** Browser Web Bluetooth handback (Android Chrome/Edge on HTTPS) -> Host BleSignalChannel GATT. */
export async function sendAnswerOverWebBluetooth(bleTag, answerToken) {
  if (typeof navigator === 'undefined' || !navigator.bluetooth) {
    return { ok: false, error: 'WEB_BLE_UNSUPPORTED' };
  }
  const t0 = Date.now();
  let server = null;
  try {
    const device = await navigator.bluetooth.requestDevice({
      filters: [{ services: [BLE_SERVICE_UUID] }],
    });
    server = await device.gatt.connect();
    const service = await server.getPrimaryService(BLE_SERVICE_UUID);
    const ch = await service.getCharacteristic(BLE_CHAR_UUID);
    const raw = new TextEncoder().encode(String(answerToken || ''));
    // 18B payload + 2B [seq, total] header = 20B frame, guaranteed safe at baseline ATT MTU 23.
    const maxData = 18;
    const total = Math.ceil(raw.length / maxData);
    if (!total || total > 64) throw new Error('BAD_ANSWER_LEN');
    for (let i = 0; i < total; i++) {
      const slice = raw.subarray(i * maxData, Math.min(raw.length, (i + 1) * maxData));
      const frame = new Uint8Array(2 + slice.length);
      frame[0] = i;
      frame[1] = total;
      frame.set(slice, 2);
      if (typeof ch.writeValueWithResponse === 'function') await ch.writeValueWithResponse(frame);
      else await ch.writeValue(frame);
    }
    return { ok: true, ms: Date.now() - t0, chunks: total, tag: bleTag || '' };
  } catch (err) {
    return { ok: false, error: err?.name || err?.message || 'WEB_BLE_FAILED' };
  } finally {
    try { server?.disconnect(); } catch { /* ignore */ }
  }
}

/* ---------------- Base64URL helpers ---------------- */
function bytesToB64u(u8) {
  let bin = '';
  for (let i = 0; i < u8.length; i++) bin += String.fromCharCode(u8[i]);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function b64uToBytes(str) {
  const s = String(str || '').replace(/-/g, '+').replace(/_/g, '/');
  const pad = s.length % 4 ? '='.repeat(4 - (s.length % 4)) : '';
  const bin = atob(s + pad);
  const u8 = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
  return u8;
}
function fpHexToB64u(hexColons) {
  const hex = String(hexColons || '').replace(/:/g, '').trim();
  const u8 = new Uint8Array(hex.length / 2);
  for (let i = 0; i < u8.length; i++) u8[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return bytesToB64u(u8);
}
function b64uToFpHex(b64u) {
  const u8 = b64uToBytes(b64u);
  const parts = [];
  for (let i = 0; i < u8.length; i++) parts.push(u8[i].toString(16).padStart(2, '0').toUpperCase());
  return parts.join(':');
}

/* ---------------- Compact SDP extraction & reconstruction ---------------- */
function isUsableIp(ip) {
  if (!ip) return false;
  const s = ip.toLowerCase();
  if (s.endsWith('.local')) return false; // mDNS obfuscated hostname fails across networks
  if (s === '0.0.0.0' || s === '::' || s === '::1' || s.startsWith('127.')) return false;
  if (s.startsWith('fe80:') || s.startsWith('169.254.')) return false; // link-local
  return true;
}

function isGlobalIpv6(ip) {
  if (!ip || !ip.includes(':')) return false;
  const s = ip.toLowerCase();
  if (s.startsWith('fe80:') || s.startsWith('fc') || s.startsWith('fd') || s === '::1') return false;
  return true;
}

function scoreCandidate(c, preferredIpv6 = '') {
  const [ip, , typ] = c;
  let score = 0;
  if (preferredIpv6 && ip.toLowerCase() === preferredIpv6.toLowerCase()) score += 500;
  if (isGlobalIpv6(ip)) {
    score += typ === 'srflx' ? 320 : 280;
    if (ip.toLowerCase().includes('ff:fe')) score += 60; // EUI-64 non-temporary (SAVI-safe)
  } else if (ip.includes('.')) {
    if (typ === 'srflx') score += 220;
    else if (ip.startsWith('100.')) score += 140; // Tailscale / CGNAT
    else score += 160; // LAN IPv4
  }
  return score;
}

export function extractCompactSdp(sdp, { type, roomId = '', lanHints = [], preferredIpv6 = '' } = {}) {
  const lines = String(sdp || '').split(/\r?\n/);
  let ufrag = '';
  let pwd = '';
  let fp = '';
  const rawCands = [];

  for (const line of lines) {
    if (line.startsWith('a=ice-ufrag:')) ufrag = line.slice(12).trim();
    else if (line.startsWith('a=ice-pwd:')) pwd = line.slice(10).trim();
    else if (line.startsWith('a=fingerprint:sha-256 ')) fp = line.slice(22).trim();
    else if (line.startsWith('a=candidate:')) {
      // a=candidate:<foundation> <comp> <proto> <prio> <ip> <port> typ <type> ...
      const parts = line.slice(12).trim().split(/\s+/);
      const proto = (parts[2] || '').toLowerCase();
      const ip = parts[4];
      const port = Number(parts[5]);
      const typIdx = parts.indexOf('typ');
      const typ = typIdx >= 0 ? parts[typIdx + 1] : '';
      if (proto === 'udp' && isUsableIp(ip) && port > 0 && (typ === 'host' || typ === 'srflx')) {
        rawCands.push([ip, port, typ]);
      }
    }
  }

  // Deduplicate by IP (avoid symmetric-NAT duplicate srflx ports crowding out host/IPv6)
  // Prefer srflx over host only for the exact same IP; otherwise keep diverse families:
  //   up to 2 distinct global IPv6 (preferredIpv6 / EUI-64 first), 1 IPv4 srflx, 1 IPv4 host.
  const byIp = new Map();
  for (const c of rawCands) {
    const ipKey = c[0].toLowerCase();
    const prev = byIp.get(ipKey);
    if (!prev || (prev[2] !== 'srflx' && c[2] === 'srflx')) {
      byIp.set(ipKey, c);
    }
  }
  const sorted = [...byIp.values()].sort(
    (a, b) => scoreCandidate(b, preferredIpv6) - scoreCandidate(a, preferredIpv6),
  );
  const picked = [];
  let v6Count = 0;
  let v4Srflx = 0;
  let v4Host = 0;
  for (const c of sorted) {
    const [ip, , typ] = c;
    if (isGlobalIpv6(ip)) {
      if (v6Count >= 2) continue;
      v6Count++;
      picked.push(c);
    } else if (ip.includes('.')) {
      if (typ === 'srflx') {
        if (v4Srflx >= 1) continue;
        v4Srflx++;
        picked.push(c);
      } else {
        if (v4Host >= 1) continue;
        v4Host++;
        picked.push(c);
      }
    }
    if (picked.length >= 4) break;
  }
  const cands = picked.map(([ip, port, typ]) => [ip, port, typ === 'srflx' ? 1 : 0]);

  const obj = {
    v: 1,
    t: type === 'answer' ? 'a' : 'o',
    u: ufrag,
    p: pwd,
    f: fpHexToB64u(fp),
    c: cands,
  };
  if (roomId) obj.r = String(roomId).toUpperCase();
  if (lanHints && lanHints.length) obj.l = lanHints.slice(0, 3);
  return obj;
}

export function encodeSignal(compactObj) {
  const bytes = new TextEncoder().encode(JSON.stringify(compactObj));
  return bytesToB64u(bytes);
}

export function decodeSignal(token) {
  let raw = String(token || '').trim();
  let origin = '';
  // Accept full URLs: tapcard://p2p?o=... , tapcard://p2p?a=... , https://...#o=...
  if (/^(tapcard:|https?:)/i.test(raw)) {
    try {
      const u = new URL(raw);
      if (u.protocol === 'http:' || u.protocol === 'https:') origin = u.origin;
      const hashParams = new URLSearchParams((u.hash || '').replace(/^#/, ''));
      raw = u.searchParams.get('o') || u.searchParams.get('a') || hashParams.get('o') || hashParams.get('a') || '';
    } catch {
      const m = /[?#&][oa]=([A-Za-z0-9_-]+)/.exec(raw);
      raw = m ? m[1] : '';
    }
  }
  if (!raw) return null;
  try {
    const json = new TextDecoder().decode(b64uToBytes(raw));
    const obj = JSON.parse(json);
    if (!obj || obj.v !== 1 || !obj.u || !obj.p || !obj.f) return null;
    if (origin && !obj._origin) obj._origin = origin;
    return obj;
  } catch {
    return null;
  }
}

function normalizeHttpBase(raw) {
  let s = String(raw || '').trim().replace(/\/+$/, '').replace(/\/ws$/i, '');
  if (!s) return '';
  if (/^wss?:\/\//i.test(s)) s = 'http' + (s[2] === 's' || s[2] === 'S' ? 's' : '') + s.slice(s.indexOf('://'));
  else if (!/^https?:\/\//i.test(s)) s = (/^(10\.|127\.|192\.168\.|100\.|localhost)/i.test(s) ? 'http://' : 'https://') + s;
  return s;
}

function makeBoxId(len = 10) {
  const chars = 'abcdefghjkmnpqrstuvwxyz23456789';
  const buf = new Uint8Array(len);
  if (globalThis.crypto?.getRandomValues) globalThis.crypto.getRandomValues(buf);
  else for (let i = 0; i < buf.length; i++) buf[i] = Math.floor(Math.random() * 256);
  let out = '';
  for (let i = 0; i < buf.length; i++) out += chars[buf[i] % chars.length];
  return out;
}

function callNative(method, args) {
  try {
    const n = globalThis.TapCardNative;
    if (!n || typeof n.call !== 'function') return null;
    const raw = n.call(method, args === undefined ? '' : JSON.stringify(args));
    return typeof raw === 'string' && raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

function sendAnswerOverBle(tag, payload, timeoutMs = 6000) {
  return new Promise((resolve) => {
    let done = false;
    const finish = (res) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try { window.removeEventListener('tapcard:ble-result', onRes); } catch { /* ignore */ }
      resolve(res);
    };
    const onRes = (ev) => finish(ev.detail || { ok: false, code: 'UNKNOWN' });
    const timer = setTimeout(() => finish({ ok: false, code: 'TIMEOUT' }), timeoutMs);
    try { window.addEventListener('tapcard:ble-result', onRes); } catch { /* ignore */ }
    const init = callNative('ble.send', { tag, payload });
    if (!init || init.ok === false) finish({ ok: false, code: init?.code || 'UNAVAILABLE' });
  });
}

export function reconstructSdp(obj) {
  const isAnswer = obj.t === 'a';
  const fpHex = b64uToFpHex(obj.f);
  const setup = isAnswer ? 'active' : 'actpass';
  const lines = [
    'v=0',
    'o=- 0 2 IN IP4 127.0.0.1',
    's=-',
    't=0 0',
    'a=group:BUNDLE 0',
    'a=msid-semantic: WMS',
    'm=application 9 UDP/DTLS/SCTP webrtc-datachannel',
    'c=IN IP4 0.0.0.0',
    `a=ice-ufrag:${obj.u}`,
    `a=ice-pwd:${obj.p}`,
    'a=ice-options:trickle',
    `a=fingerprint:sha-256 ${fpHex}`,
    `a=setup:${setup}`,
    'a=mid:0',
    'a=sctp-port:5000',
    'a=max-message-size:262144',
  ];
  const cands = Array.isArray(obj.c) ? obj.c : [];
  cands.forEach((c, idx) => {
    const [ip, port, typCode] = c;
    const isSrflx = typCode === 1 || typCode === 'srflx';
    const prio = isSrflx ? 1686052607 - idx * 10 : 2122260223 - idx * 10;
    const extra = isSrflx ? ` raddr ${ip.includes(':') ? '::' : '0.0.0.0'} rport 0` : '';
    lines.push(`a=candidate:${idx + 1} 1 udp ${prio} ${ip} ${port} typ ${isSrflx ? 'srflx' : 'host'}${extra}`);
  });
  lines.push('a=end-of-candidates');
  return lines.join('\r\n') + '\r\n';
}

/* ---------------- ICE gathering wait ---------------- */
function waitIceGather(pc, timeoutMs = GATHER_TIMEOUT_MS) {
  return new Promise((resolve) => {
    if (pc.iceGatheringState === 'complete') return resolve();
    let done = false;
    let settleTimer = null;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(hardTimer);
      clearTimeout(settleTimer);
      pc.removeEventListener('icegatheringstatechange', onState);
      pc.removeEventListener('icecandidate', onCand);
      resolve();
    };
    const onState = () => {
      if (pc.iceGatheringState === 'complete') finish();
    };
    const onCand = (ev) => {
      if (!ev.candidate) {
        finish();
        return;
      }
      const s = ev.candidate.candidate || '';
      // Once we see an srflx or global IPv6 candidate, wait 650ms for siblings (incl. 5G STUN) then resolve fast
      if (s.includes('typ srflx') || /2[0-9a-f]{3}:/i.test(s)) {
        clearTimeout(settleTimer);
        settleTimer = setTimeout(finish, 650);
      }
    };
    const hardTimer = setTimeout(finish, timeoutMs);
    pc.addEventListener('icegatheringstatechange', onState);
    pc.addEventListener('icecandidate', onCand);
  });
}

/* ---------------- Chunked DataChannel framing (for cartridge HTML) ---------------- */
function sendOverDc(dc, text) {
  if (!dc || dc.readyState !== 'open') return false;
  if (text.length <= CHUNK_SIZE) {
    dc.send(text);
    return true;
  }
  const id = Math.random().toString(36).slice(2, 8);
  const total = Math.ceil(text.length / CHUNK_SIZE);
  for (let i = 0; i < total; i++) {
    dc.send(JSON.stringify({ __tcChunk: 1, id, i, n: total, d: text.slice(i * CHUNK_SIZE, (i + 1) * CHUNK_SIZE) }));
  }
  return true;
}

function createChunkReassembler(onCompleteText) {
  const buckets = new Map();
  return (rawText) => {
    if (typeof rawText !== 'string') return;
    if (rawText.startsWith('{"__tcChunk":1,')) {
      try {
        const pkt = JSON.parse(rawText);
        let b = buckets.get(pkt.id);
        if (!b) {
          b = { n: pkt.n, parts: new Array(pkt.n), got: 0 };
          buckets.set(pkt.id, b);
        }
        if (b.parts[pkt.i] === undefined) {
          b.parts[pkt.i] = pkt.d;
          b.got++;
        }
        if (b.got === b.n) {
          buckets.delete(pkt.id);
          onCompleteText(b.parts.join(''));
        }
        return;
      } catch { /* fall through */ }
    }
    onCompleteText(rawText);
  };
}

/* ---------------- Cartridge inline bundler (host → WebRTC guest) ---------------- */
async function buildSelfContainedCartridgeHtml(localBase, hashHex, manifest) {
  const entry = manifest?.entry || 'index.html';
  const entryResp = await fetch(`${localBase}/c/${hashHex}/${entry}`);
  if (!entryResp.ok) return null;
  let html = await entryResp.text();
  // Inline relative <link rel="stylesheet" href="./..."> and <script src="./...">
  const cssRe = /<link[^>]+rel=["']stylesheet["'][^>]+href=["']\.\/([^"']+)["'][^>]*>/gi;
  for (const m of [...html.matchAll(cssRe)]) {
    try {
      const r = await fetch(`${localBase}/c/${hashHex}/${m[1]}`);
      if (r.ok) {
        const css = await r.text();
        html = html.replace(m[0], `<style>${css}</style>`);
      }
    } catch { /* ignore */ }
  }
  const jsRe = /<script([^>]*)src=["']\.\/([^"']+)["']([^>]*)><\/script>/gi;
  for (const m of [...html.matchAll(jsRe)]) {
    try {
      const r = await fetch(`${localBase}/c/${hashHex}/${m[2]}`);
      if (r.ok) {
        const js = (await r.text()).replace(/<\/script/gi, '<\\/script');
        html = html.replace(m[0], `<script${m[1]}${m[3]}>${js}</script>`);
      }
    } catch { /* ignore */ }
  }
  return html;
}

/* ---------------- L1 Fast Direct Probe ---------------- */
export function probeL1Endpoints(lanHints, roomId, timeoutMs = 1200) {
  // HTTPS pages (static browser light-clients) cannot open cleartext ws:// (mixed content) — skip straight to L2 WebRTC.
  if (typeof location !== 'undefined' && location.protocol === 'https:') return Promise.resolve(null);
  const hints = (Array.isArray(lanHints) ? lanHints : []).filter(Boolean);
  if (!hints.length) return Promise.resolve(null);
  return new Promise((resolve) => {
    let settled = false;
    let remaining = hints.length;
    const sockets = [];
    const timer = setTimeout(() => finish(null), timeoutMs);

    function finish(winner) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      for (const s of sockets) {
        if (s !== winner) {
          try { s.close(); } catch { /* ignore */ }
        }
      }
      resolve(winner);
    }

    for (const h of hints) {
      let ws;
      try {
        const url = `ws://${h}/ws${roomId ? `?room=${encodeURIComponent(roomId)}` : ''}`;
        ws = new WebSocket(url);
      } catch {
        remaining--;
        if (remaining === 0) finish(null);
        continue;
      }
      ws._l1Endpoint = h;
      sockets.push(ws);
      ws.addEventListener('open', () => finish(ws));
      const fail = () => {
        remaining--;
        if (remaining === 0) finish(null);
      };
      ws.addEventListener('error', fail);
      ws.addEventListener('close', fail);
    }
  });
}

/* ---------------- Host Side: Multi-Peer WebRTC Pool ---------------- */
export class P2PHostPool {
  constructor({ onStatus } = {}) {
    this.onStatus = onStatus || (() => {});
    this.pending = null; // { pc, dc, offerUrl, offerObj, roomId, localPort, lanHints, ipv6, signalUrl, boxId, pollAbort }
    this.peers = new Map(); // id -> { pc, dc, localWs }
    this.nextId = 1;
    this.offerSeq = 0;
  }

  async prepareOffer({ roomId, localPort = 8080, lanIp = '', ipv6 = '', tailscaleIp = '', bootstrapUrl = '', signalUrl = '' } = {}) {
    const seq = ++this.offerSeq;
    this.cancelPending();
    if (typeof RTCPeerConnection !== 'function') {
      throw new Error('WEBRTC_UNSUPPORTED');
    }
    const lanHints = [];
    if (lanIp) lanHints.push(`${lanIp}:${localPort}`);
    if (ipv6) lanHints.push(`[${ipv6}]:${localPort}`);
    if (tailscaleIp && tailscaleIp !== lanIp) lanHints.push(`${tailscaleIp}:${localPort}`);

    const pc = new RTCPeerConnection({ iceServers: STUN_SERVERS });
    // Pre-negotiated channel (id=0): avoids DCEP DATA_CHANNEL_OPEN drop when guest WebView is backgrounded.
    const dc = pc.createDataChannel('tapcard', { ordered: true, negotiated: true, id: 0 });
    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    await waitIceGather(pc);
    if (seq !== this.offerSeq) {
      try { dc.close(); } catch { /* ignore */ }
      try { pc.close(); } catch { /* ignore */ }
      return null;
    }

    const compact = extractCompactSdp(pc.localDescription?.sdp || offer.sdp, {
      type: 'offer',
      roomId,
      lanHints,
      preferredIpv6: ipv6,
    });
    const sigBase = normalizeHttpBase(signalUrl);
    const bootBase = normalizeHttpBase(bootstrapUrl || sigBase);
    const useMailbox = !!sigBase && !isStaticOnlyBase(sigBase);
    let boxId = '';
    if (useMailbox) {
      boxId = makeBoxId(10);
      compact.k = boxId;
      // Only embed explicit signal origin if it differs from the URL origin (saves ~35 bytes in QR).
      if (!bootBase || new URL(sigBase).origin !== new URL(bootBase).origin) compact.s = sigBase;
    }
    let bleTag = '';
    if (globalThis.TapCardNative) {
      const candidateTag = makeBoxId(4);
      const bleRes = callNative('ble.advertise', { tag: candidateTag });
      if (bleRes?.ok) {
        bleTag = candidateTag;
        compact.b = bleTag;
      }
    }
    const encoded = encodeSignal(compact);
    const offerUrl = bootBase ? `${bootBase}/#o=${encoded}` : `tapcard://p2p?o=${encoded}`;
    if (globalThis.TapCardNative && roomId) {
      // If a static HTTPS bootstrap URL is configured, advertise it directly over NFC HCE so
      // cross-network 5G no-App phones open the browser straight into P2P + Web Bluetooth!
      const nfcHost = lanIp || (ipv6 ? `[${ipv6}]` : '');
      const ep = nfcHost ? `${nfcHost}:${localPort}` : '';
      const nfcUrl = bootBase ? offerUrl : (ep ? `http://${ep}/r/${roomId}` : '');
      if (nfcUrl) {
        callNative('nfc.hce', { action: 'advertise', roomId, roomCode: roomId, endpoint: ep, mode: bootBase ? 'p2p' : 'lan', url: nfcUrl });
      }
    }
    const pollAbort = useMailbox && boxId ? new AbortController() : null;

    this.pending = { pc, dc, offerUrl, offerObj: compact, roomId, localPort, lanIp, ipv6, tailscaleIp, bootstrapUrl: bootBase, signalUrl: useMailbox ? sigBase : '', boxId, bleTag, pollAbort };
    this.onStatus({ state: 'offer_ready', peers: this.peers.size, candidates: compact.c.length, offerUrl, oneScan: !!(useMailbox || bleTag), bleTag });
    if (pollAbort) this._pollSignalMailbox(sigBase, boxId, seq, pollAbort.signal);
    return { offerUrl, compact };
  }

  async _pollSignalMailbox(sigBase, boxId, seq, signal) {
    while (!signal.aborted && this.pending && this.offerSeq === seq) {
      try {
        const resp = await fetch(`${sigBase}/sig/${encodeURIComponent(boxId)}?wait=20`, {
          method: 'GET',
          cache: 'no-store',
          signal,
        });
        if (signal.aborted || !this.pending || this.offerSeq !== seq) return;
        if (resp.status === 200) {
          const data = await resp.json().catch(() => null);
          if (data?.a && this.pending && this.offerSeq === seq) {
            this.onStatus({ state: 'auto_answer', peers: this.peers.size });
            await this.acceptAnswer(data.a).catch(() => {});
            return;
          }
        } else if (resp.status === 404 || resp.status === 405) {
          // Pure static hosting has no /sig/ backend; stop polling immediately.
          return;
        } else if (resp.status !== 204) {
          // Back off briefly on unexpected HTTP error so we don't spin
          await new Promise((r) => setTimeout(r, 2500));
        }
      } catch {
        if (signal.aborted) return;
        await new Promise((r) => setTimeout(r, 2500));
      }
    }
  }

  cancelPending() {
    if (this.pending) {
      if (this.pending.bleTag) callNative('ble.stop');
      try { this.pending.pollAbort?.abort(); } catch { /* ignore */ }
      try { this.pending.dc?.close(); } catch { /* ignore */ }
      try { this.pending.pc?.close(); } catch { /* ignore */ }
      this.pending = null;
    }
  }

  async acceptAnswer(answerToken) {
    if (!this.pending) throw new Error('NO_PENDING_OFFER');
    const obj = decodeSignal(answerToken);
    if (!obj || obj.t !== 'a') throw new Error('BAD_ANSWER_TOKEN');

    const slot = this.pending;
    this.pending = null;
    try { slot.pollAbort?.abort(); } catch { /* ignore */ }
    const peerId = this.nextId++;
    const entry = { id: peerId, pc: slot.pc, dc: slot.dc, localWs: null };
    this.peers.set(peerId, entry);

    const cleanup = () => {
      if (!this.peers.has(peerId)) return;
      this.peers.delete(peerId);
      try { entry.localWs?.close(); } catch { /* ignore */ }
      try { entry.dc?.close(); } catch { /* ignore */ }
      try { entry.pc?.close(); } catch { /* ignore */ }
      this.onStatus({ state: 'peer_closed', peerId, peers: this.peers.size });
    };

    slot.pc.addEventListener('connectionstatechange', () => {
      const st = slot.pc.connectionState;
      if (st === 'failed' || st === 'closed' || st === 'disconnected') cleanup();
    });

    const queuedFromGuest = [];
    const handleGuestText = createChunkReassembler((msgText) => {
      if (entry.localWs && entry.localWs.readyState === WebSocket.OPEN) entry.localWs.send(msgText);
      else queuedFromGuest.push(msgText);
    });
    // Bind message listener BEFORE setRemoteDescription so early HELLO packets are never lost.
    slot.dc.addEventListener('message', (ev) => handleGuestText(String(ev.data || '')));
    slot.dc.addEventListener('close', cleanup);

    const onOpen = () => {
      if (entry.localWs) return;
      const localBase = `http://127.0.0.1:${slot.localPort}`;
      const localWs = new WebSocket(`ws://127.0.0.1:${slot.localPort}/ws?room=${encodeURIComponent(slot.roomId || '')}`);
      entry.localWs = localWs;

      localWs.addEventListener('open', () => {
        while (queuedFromGuest.length) localWs.send(queuedFromGuest.shift());
        this.onStatus({ state: 'connected', peerId, peers: this.peers.size });
      });

      localWs.addEventListener('message', async (ev) => {
        const text = String(ev.data || '');
        // Intercept S2C CARTRIDGE to bundle entry HTML + CSS/JS over DataChannel (zero HTTP needed!)
        if (text.includes('"CARTRIDGE"')) {
          try {
            const parsed = JSON.parse(text);
            if (parsed.type === 'CARTRIDGE' && parsed.contentHash && !parsed.files) {
              const html = await buildSelfContainedCartridgeHtml(localBase, parsed.contentHash, parsed.manifest);
              if (html) {
                parsed.files = { 'index.html': html };
                sendOverDc(slot.dc, JSON.stringify(parsed) + '\n');
                return;
              }
            }
          } catch { /* forward raw */ }
        }
        sendOverDc(slot.dc, text);
      });

      localWs.addEventListener('close', cleanup);
      localWs.addEventListener('error', cleanup);
    };

    if (slot.dc.readyState === 'open') onOpen();
    else slot.dc.addEventListener('open', onOpen, { once: true });

    const sdp = reconstructSdp(obj);
    await slot.pc.setRemoteDescription({ type: 'answer', sdp });
    this.onStatus({ state: 'connecting', peerId, peers: this.peers.size });

    // Prepare a fresh Offer for the next player immediately (supports 3-4+ player games!)
    this.prepareOffer({
      roomId: slot.roomId,
      localPort: slot.localPort,
      lanIp: slot.lanIp,
      ipv6: slot.ipv6,
      tailscaleIp: slot.tailscaleIp,
      bootstrapUrl: slot.bootstrapUrl,
      signalUrl: slot.signalUrl,
    }).catch(() => {});

    return peerId;
  }

  closeAll() {
    this.cancelPending();
    for (const [, entry] of [...this.peers]) {
      try { entry.localWs?.close(); } catch { /* ignore */ }
      try { entry.dc?.close(); } catch { /* ignore */ }
      try { entry.pc?.close(); } catch { /* ignore */ }
    }
    this.peers.clear();
  }
}

/* ---------------- Guest Side: WebRTC DataChannel wrapped as WebSocket-like ---------------- */
export class DataChannelSocket extends EventTarget {
  constructor(pc, dc) {
    super();
    this.pc = pc;
    this.dc = dc;
    this.readyState = dc.readyState === 'open' ? 1 : 0; // WebSocket.OPEN / CONNECTING
    const reassemble = createChunkReassembler((text) => {
      this.dispatchEvent(new MessageEvent('message', { data: text }));
    });
    dc.addEventListener('open', () => {
      this.readyState = 1;
      this.dispatchEvent(new Event('open'));
    });
    dc.addEventListener('message', (ev) => reassemble(String(ev.data || '')));
    const onClose = () => {
      if (this.readyState === 3) return;
      this.readyState = 3;
      this.dispatchEvent(new CloseEvent('close', { code: 1000, reason: 'p2p_closed' }));
    };
    dc.addEventListener('close', onClose);
    pc.addEventListener('connectionstatechange', () => {
      const st = pc.connectionState;
      if (st === 'failed' || st === 'closed' || st === 'disconnected') onClose();
    });
  }

  send(data) {
    if (this.readyState !== 1) throw new Error('DC_NOT_OPEN');
    sendOverDc(this.dc, String(data));
  }

  close() {
    this.readyState = 3;
    try { this.dc?.close(); } catch { /* ignore */ }
    try { this.pc?.close(); } catch { /* ignore */ }
  }
}

export async function createGuestAnswer(offerToken, { preferredIpv6 = '' } = {}) {
  const obj = decodeSignal(offerToken);
  if (!obj || obj.t !== 'o') throw new Error('BAD_OFFER_TOKEN');
  if (typeof RTCPeerConnection !== 'function') throw new Error('WEBRTC_UNSUPPORTED');

  const pc = new RTCPeerConnection({ iceServers: STUN_SERVERS });
  // Pre-negotiated channel (id=0) matches host's channel deterministically without DCEP handshake.
  const dc = pc.createDataChannel('tapcard', { ordered: true, negotiated: true, id: 0 });
  const sock = new DataChannelSocket(pc, dc);
  let settled = false;
  let resolveDc, rejectDc;
  const waitChannel = new Promise((res, rej) => {
    resolveDc = (v) => { if (!settled) { settled = true; cleanupVis(); res(v); } };
    rejectDc = (e) => { if (!settled) { settled = true; cleanupVis(); rej(e); } };
  });
  const checkOpen = () => {
    if (dc.readyState === 'open') {
      sock.readyState = 1;
      resolveDc(sock);
    }
  };
  const onVis = () => { if (document.visibilityState === 'visible') checkOpen(); };
  const cleanupVis = () => {
    try { document.removeEventListener('visibilitychange', onVis); } catch { /* ignore */ }
  };
  try { document.addEventListener('visibilitychange', onVis); } catch { /* ignore */ }

  dc.addEventListener('open', checkOpen, { once: true });
  pc.addEventListener('connectionstatechange', () => {
    if (pc.connectionState === 'connected') checkOpen();
    else if (pc.connectionState === 'failed' || pc.connectionState === 'closed') {
      rejectDc(new Error('ICE_FAILED'));
    }
  });

  await pc.setRemoteDescription({ type: 'offer', sdp: reconstructSdp(obj) });
  const answer = await pc.createAnswer();
  await pc.setLocalDescription(answer);
  await waitIceGather(pc);

  const compact = extractCompactSdp(pc.localDescription?.sdp || answer.sdp, {
    type: 'answer',
    roomId: obj.r || '',
    preferredIpv6,
  });
  const answerToken = `tapcard://p2p?a=${encodeSignal(compact)}`;

  return {
    roomId: obj.r || '',
    lanHints: obj.l || [],
    answerToken,
    compact,
    pc,
    waitChannel,
    cancel() {
      try { pc.close(); } catch { /* ignore */ }
    },
  };
}

/* ---------------- Shell-level L1→L2 Orchestrators ---------------- */
let activeGuestP2p = null;

export async function handleP2pSignal(raw, { store, nav, ws, screens, toast, openModal, closeModal, iconSVG, nativeState }) {
  // Register offline shell Service Worker for plain browser light-clients (never caches cartridges).
  try {
    if (!nativeState().available && navigator.serviceWorker && /^https?:$/i.test(location.protocol) && !/^(127\.0\.0\.1|localhost)$/.test(location.hostname)) {
      navigator.serviceWorker.register('./sw.js').catch(() => {});
    }
  } catch { /* ignore */ }
  const obj = decodeSignal(raw);
  if (!obj) return false;
  if (obj.t === 'a') {
    nav.go('lobby');
    return !!(await screens.lobby.acceptP2pAnswer?.(raw));
  }
  const roomId = obj.r || '';
  if (obj.l?.length) {
    toast('正在尝试局域网/校内直连…');
    const l1 = await probeL1Endpoints(obj.l, roomId, 1200);
    if (l1) {
      store.setEndpoint(l1._l1Endpoint || '');
      store.enterConnectingRoom(roomId);
      nav.go('lobby');
      ws.attachSocket(l1, l1._l1Endpoint, roomId, { p2p: false });
      toast('局域网直连成功');
      return true;
    }
  }
  activeGuestP2p?.cancel();
  toast('跨网已自动切换 IPv6 P2P，正在生成应答码…');
  try {
    const g = await createGuestAnswer(raw, { preferredIpv6: nativeState().ipv6 || '' });
    activeGuestP2p = g;
    let modal = document.getElementById('modalP2pAnswer');
    if (!modal) {
      modal = document.createElement('div');
      modal.className = 'modal-bg';
      modal.id = 'modalP2pAnswer';
      modal.innerHTML = `<div class="modal-card" style="width:min(380px,94%);align-items:center;text-align:center;"><div class="modal-head w100"><h3>${iconSVG('nfcTap')} IPv6 P2P 跨网直连</h3></div><div class="sub10" id="p2pAnswerStatus"></div><button class="tc-btn accent w100" id="btnWebBleAnswer" type="button" hidden>${iconSVG('nfcTap')} 蓝牙一键授权直连（推荐）</button><div class="fake-qr" id="p2pAnswerQr" style="width:208px;height:208px;padding:8px;"></div><button class="tc-btn sm subtle w100" id="btnCopyAnswer" type="button">${iconSVG('qrCode')} 复制应答码</button></div>`;
      modal.addEventListener('pointerdown', (e) => { if (e.target === modal) closeModal('modalP2pAnswer'); });
      document.getElementById('appRoot')?.appendChild(modal);
    }
    const qrEl = document.getElementById('p2pAnswerQr');
    const stEl = document.getElementById('p2pAnswerStatus');
    const webBleBtn = document.getElementById('btnWebBleAnswer');
    const canWebBle = !nativeState().available && !!obj.b && typeof navigator !== 'undefined' && !!navigator.bluetooth;
    const sigBase = normalizeHttpBase(
      obj.s || obj._origin ||
      (typeof location !== 'undefined' && /^https?:$/i.test(location.protocol) && !/^(127\.0\.0\.1|localhost)$/.test(location.hostname) ? location.origin : ''),
    );
    if (qrEl) {
      if (nativeState().available) {
        qrEl.innerHTML = `<img class="qr-img" src="/api/qr.svg?text=${encodeURIComponent(g.answerToken)}" alt="Answer QR"/>`;
      } else {
        try {
          const { renderQrSvg } = await import('./qr-svg.js');
          qrEl.innerHTML = renderQrSvg(g.answerToken);
          const svg = qrEl.querySelector('svg');
          if (svg) svg.setAttribute('class', 'qr-img');
        } catch {
          qrEl.innerHTML = iconSVG('qrCode');
        }
      }
    }
    if (webBleBtn) {
      webBleBtn.hidden = !canWebBle;
      webBleBtn.disabled = false;
      webBleBtn.onclick = async () => {
        webBleBtn.disabled = true;
        if (stEl) stEl.textContent = '请在系统弹窗中选择房主手机完成蓝牙授权…';
        const res = await sendAnswerOverWebBluetooth(obj.b, g.answerToken);
        if (res.ok) {
          if (stEl) stEl.textContent = `蓝牙已递交应答（${res.ms}ms）· 正在 5G/IPv6 点对点直连…`;
          toast('蓝牙授权成功，正在直连房间…');
        } else {
          webBleBtn.disabled = false;
          if (stEl) stEl.textContent = `蓝牙未完成（${res.error}）· 可再点一次，或让房主扫下方应答码`;
        }
      };
    }
    const copyBtn = document.getElementById('btnCopyAnswer');
    if (copyBtn) {
      copyBtn.onclick = () => navigator.clipboard?.writeText(g.answerToken).then(() => toast('已复制应答码')).catch(() => {});
    }
    if (stEl) {
      stEl.textContent = (obj.b && nativeState().available)
        ? `跨网 P2P（${g.compact.c.length} 条路径）· 正在经蓝牙自动递交应答（免回扫）…`
        : canWebBle
          ? `跨网 P2P（${g.compact.c.length} 条路径）· 点下方蓝色按钮经蓝牙授权直连，或让房主扫码`
          : `跨网已切至 IPv6 P2P（${g.compact.c.length} 条路径）· 请让房主扫下方应答码`;
    }
    openModal('modalP2pAnswer');

    // Run zero-server BLE handback (or optional HTTP mailbox) asynchronously while waiting for WebRTC DataChannel
    (async () => {
      let autoSent = false;
      if (obj.b && nativeState().available) {
        const bleRes = await sendAnswerOverBle(obj.b, g.answerToken);
        if (bleRes?.ok) {
          autoSent = true;
          if (stEl) stEl.textContent = `蓝牙已自动递交应答（${bleRes.ms || 0}ms）· 正在点对点打洞直连…`;
        }
      }
      if (!autoSent && obj.k && sigBase) {
        try {
          const resp = await fetch(`${sigBase}/sig/${encodeURIComponent(obj.k)}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ a: g.answerToken }),
          });
          autoSent = resp.ok;
          if (autoSent && stEl) stEl.textContent = `已自动递交应答（${g.compact.c.length} 条路径）· 正在打洞直连，无需房主回扫…`;
        } catch { /* fallback to Web Bluetooth / QR */ }
      }
      if (!autoSent && stEl && activeGuestP2p === g && !canWebBle) {
        stEl.textContent = `跨网已切至 IPv6 P2P（${g.compact.c.length} 条路径）· 请让房主扫下方应答码`;
      }
    })();

    const dcSock = await g.waitChannel;
    activeGuestP2p = null;
    closeModal('modalP2pAnswer');
    store.enterConnectingRoom(g.roomId);
    nav.go('lobby');
    ws.attachSocket(dcSock, 'p2p:webrtc', g.roomId, { p2p: true });
    toast('IPv6 P2P 直连成功！');
    return true;
  } catch {
    toast('P2P 建连失败，请重试或切换云中继');
    return false;
  }
}

export function getSignalUrl() {
  try {
    return (localStorage.getItem('tapcard:signalUrl') || localStorage.getItem('tapcard:relayUrl') || '').trim();
  } catch {
    return '';
  }
}

export function setSignalUrl(url) {
  try {
    const v = String(url || '').trim();
    if (v) localStorage.setItem('tapcard:signalUrl', v);
    else localStorage.removeItem('tapcard:signalUrl');
  } catch { /* ignore */ }
}

export function createHostController({ getRoomId, refreshNativeInfo, onUpdate, toast }) {
  const pool = new P2PHostPool({
    onStatus: (st) => {
      if (st.state === 'auto_answer') toast('收到客机自动应答，正在打洞直连…');
      else if (st.state === 'connected') toast('P2P 直连成功，玩家已入座');
      onUpdate({
        state: st.state,
        offerUrl: st.offerUrl || pool.pending?.offerUrl || '',
        cands: st.candidates ?? pool.pending?.offerObj?.c?.length ?? 0,
        peers: pool.peers.size,
        oneScan: !!(pool.pending?.signalUrl || pool.pending?.bleTag),
      });
    },
  });
  try { window.__p2pPool = pool; } catch { /* ignore */ }
  let gatheringRoom = null;
  return {
    async ensure() {
      const rid = getRoomId();
      const sig = getSignalUrl();
      if (pool.pending && pool.pending.roomId === rid && (pool.pending.bootstrapUrl || '') === normalizeHttpBase(sig)) return;
      if (gatheringRoom === `${rid}|${sig}`) return;
      gatheringRoom = `${rid}|${sig}`;
      onUpdate({ state: 'gathering', offerUrl: '', cands: 0, peers: pool.peers.size, oneScan: !!sig });
      const ns = refreshNativeInfo();
      try {
        await pool.prepareOffer({
          roomId: rid,
          localPort: ns.port || 8080,
          lanIp: ns.lanIp,
          ipv6: ns.ipv6,
          tailscaleIp: ns.tailscaleIp,
          bootstrapUrl: sig,
          signalUrl: sig,
        });
      } finally {
        if (gatheringRoom === `${rid}|${sig}`) gatheringRoom = null;
      }
    },
    async acceptAnswer(raw) {
      if (!pool.pending) { toast('当前没有待配对的邀请码'); return false; }
      try {
        await pool.acceptAnswer(raw);
        toast('已扫入应答码，正在建立 P2P 直连…');
        return true;
      } catch {
        toast('应答码无效或已过期，请让对方重扫');
        return false;
      }
    },
    closeAll() {
      pool.closeAll();
      onUpdate({ state: '', offerUrl: '', cands: 0, peers: 0 });
    },
  };
}
