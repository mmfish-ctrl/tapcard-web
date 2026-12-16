// GENERATED FILE — do not edit. Source: packages/protocol/src/{constants,board-sdk}.js
// Classic-script bundle for sandboxed cartridge iframes (window.BoardSDK).
(function () {
'use strict';
/**
 * TapCard protocol constants — FROZEN v1.
 * Any change here is a protocol break; bump PROTOCOL_VERSION instead.
 */

const PROTOCOL_VERSION = 1;

const WS_PATH = '/ws';
const ROOM_QUERY_KEY = 'room';

/** Player roles at the table. */
const ROLE = Object.freeze({
  PLAYER: 'player',
  TABLETOP: 'tabletop', // public big-screen seat, no private hand
});

/** Network modes, all speaking the same WebSocket protocol. */
const NET_MODE = Object.freeze({
  SOLO: 'solo',
  LAN: 'lan',
  HOTSPOT: 'hotspot',
  RELAY: 'relay',
});

/** Device form factors reported by BoardSDK.device. */
const DEVICE_MODE = Object.freeze({
  PHONE_PORT: 'phone-port',
  PHONE_LAND: 'phone-land',
  TABLET: 'tablet',
  TABLETOP: 'tabletop',
  FOLDABLE_HALF: 'foldable-half',
});

/** Runtime cartridge retention policy (App players only; browsers forced SESSION_ONLY). */
const RETENTION = Object.freeze({
  KEEP: 'KEEP',
  SESSION_ONLY: 'SESSION_ONLY',
});

/** Cartridge import risk levels produced by the static scanner. */
const RISK = Object.freeze({
  SAFE: 'SAFE',
  WARN: 'WARN',
  BLOCK: 'BLOCK',
});

/** Client -> Server message types. */
const C2S = Object.freeze({
  HELLO: 'HELLO',
  SELECT_CARTRIDGE: 'SELECT_CARTRIDGE',
  SWITCH_ROLE: 'SWITCH_ROLE',
  READY: 'READY',
  START_GAME: 'START_GAME',
  LEAVE: 'LEAVE',
  GAME_ACTION: 'GAME_ACTION',
  PLAYER_AI_TOGGLE: 'PLAYER_AI_TOGGLE',
  PING: 'PING',
});

/** Server -> Client message types. */
const S2C = Object.freeze({
  WELCOME: 'WELCOME',
  ROOM_STATE: 'ROOM_STATE',
  GAME_STATE: 'GAME_STATE',
  CARTRIDGE: 'CARTRIDGE',
  HOST_SNAPSHOT: 'HOST_SNAPSHOT',
  HOST_MIGRATE: 'HOST_MIGRATE',
  SESSION_CLEAR: 'SESSION_CLEAR',
  ERROR: 'S2C_ERROR',
  PONG: 'PONG',
});

/** Error codes shared across engine / Ktor / relay implementations. */
const ERR = Object.freeze({
  PROTOCOL_MISMATCH: 'PROTOCOL_MISMATCH',
  ROOM_NOT_FOUND: 'ROOM_NOT_FOUND',
  ROOM_FULL: 'ROOM_FULL',
  NOT_HOST: 'NOT_HOST',
  NOT_IN_ROOM: 'NOT_IN_ROOM',
  BAD_CARTRIDGE: 'BAD_CARTRIDGE',
  HASH_MISMATCH: 'HASH_MISMATCH',
  ILLEGAL_ACTION: 'ILLEGAL_ACTION',
  STALE_TERM: 'STALE_TERM',
  STALE_SEQ: 'STALE_SEQ',
  UNKNOWN_TYPE: 'UNKNOWN_TYPE',
  PAYLOAD_TOO_LARGE: 'PAYLOAD_TOO_LARGE',
});

/** Reason codes for SESSION_CLEAR (browser light client must wipe temp cache). */
const SESSION_CLEAR_REASON = Object.freeze({
  LEFT: 'left', // player pressed leave
  ROOM_CLOSED: 'room_closed', // host closed room
  DISBANDED: 'disbanded', // table app broken up
  PAGE_HIDE: 'page_hide', // local pagehide guard
});

/** Seat colors, assigned by seatIndex, deterministic. */
const SEAT_COLORS = Object.freeze([
  '#0A68DE', // blue
  '#E60012', // crimson
  '#16A34A', // green
  '#F59E0B', // amber
  '#7C3AED', // violet
  '#0891B2', // cyan
  '#DB2777', // pink
  '#65A30D', // olive
  '#EA580C', // orange
  '#475569', // slate
]);

const LIMITS = Object.freeze({
  MAX_PLAYERS: 16,
  MAX_NICK_LEN: 32,
  MAX_ACTION_BYTES: 16 * 1024,
  MAX_WS_MESSAGE_BYTES: 64 * 1024,
  HOST_HEARTBEAT_TIMEOUT_MS: 5000,
  SHADOW_HEARTBEAT_MS: 1000,
  RELAY_EMPTY_ROOM_RECLAIM_MS: 30 * 60 * 1000,
});

/** mDNS service type advertised by hosts / promoted shadows. */
const MDNS_SERVICE = '_tapcard._tcp';

/** Custom NFC AID for TapCard Type-4 HCE (bidirectional APDU). */
const NFC_AID_HEX = 'F0544150434152'; // "P TAPCAR"

const PROTOCOL_HEADER = 'x-tapcard-protocol';

/**
 * Host static route layout — FROZEN v1 (engine, Ktor host and relay must all
 * serve exactly these shapes so browsers/App never care who hosts).
 *   GET /                       platform shell (web-shell index)
 *   GET /ws?room=<id|code>      WebSocket protocol (packages/protocol)
 *   GET /c/<contentHash>/<p>    immutable cartridge files (entry: index.html)
 *   GET /vendor/*               platform-bundled offline libs (board-sdk etc.)
 *   GET /solo/<contentHash>     solo shell page (MockHost, ?bots=N optional)
 *   GET /healthz                liveness JSON
 * Relay mirrors: GET /c/<roomId>/<contentHash>/<p> (proxied from host).
 */
const ROUTES = Object.freeze({
  ROOT: '/',
  WS: '/ws',
  CARTRIDGE: '/c/',
  VENDOR: '/vendor/',
  SOLO: '/solo/',
  HEALTHZ: '/healthz',
  BOARD_SDK: '/vendor/tapcard/board-sdk.js',
  WS_ROOM_QUERY: 'room',
});

/** Generic-broadcaster action type prefix (cartridges without server.js). */
const BROADCAST_ACTION = Object.freeze({
  KV_SET: 'kv:set',
  KV_DEL: 'kv:del',
  PATCH: 'patch',
});

// SPDX-License-Identifier: MIT
/**
 * TapCard `window.BoardSDK` runtime — FROZEN v1.
 *
 * This module is loaded INSIDE the cartridge iframe (or injected by the host
 * in solo/mock mode). It is a thin, dependency-free bridge; all authority
 * lives in the platform (engine / MockHost). Cartridges never touch the host
 * filesystem, network or Android bridges directly.
 *
 * BoardSDK surface (frozen):
 *   BoardSDK.version                -> '1.0'
 *   BoardSDK.send(action)           -> void
 *   BoardSDK.onState(cb)            -> unsubscribe; cb({room, state, seq, term})
 *   BoardSDK.room                   -> RoomView (read-only snapshot)
 *   BoardSDK.device                 -> { mode, onChange(cb) -> unsubscribe }
 *   BoardSDK.storage                -> { get, set, remove, clear } (Promise-based)
 *   BoardSDK.audio                  -> { unlock(), context, isPrimarySpeaker, onSpeakerChange(cb) }
 */



const STORAGE_TIMEOUT_MS = 5000;

/** Bridge message kinds exchanged between SDK and platform shell. */
const SDK_BRIDGE = Object.freeze({
  READY: 'sdk:ready',
  INIT: 'sdk:init',
  STATE: 'sdk:state',
  ROOM: 'sdk:room',
  DEVICE: 'sdk:device',
  AUDIO: 'sdk:audio',
  META: 'sdk:meta',
  ACTION: 'sdk:action',
  STORAGE_GET: 'sdk:storage:get',
  STORAGE_SET: 'sdk:storage:set',
  STORAGE_REMOVE: 'sdk:storage:remove',
  STORAGE_CLEAR: 'sdk:storage:clear',
  STORAGE_RESULT: 'sdk:storage:result',
  ERROR: 'sdk:error',
});

function detectDeviceMode({ width, height }) {
  if (!width || !height) return DEVICE_MODE.PHONE_PORT;
  const ratio = width / height;
  // Tablet = landscape aspect between 1.25 and 1.8 AND short edge >= 560 CSS px
  // (Y700 960×600 = 16:10, iPad 1024×768). Phones in landscape are far more
  // elongated (20:9 ≈ 2.2) or have a short edge < 560.
  const shortEdge = Math.min(width, height);
  if (ratio >= 1.2 && ratio <= 1.85 && shortEdge >= 560) return DEVICE_MODE.TABLET;
  if (ratio >= 1.15) return DEVICE_MODE.PHONE_LAND;
  return DEVICE_MODE.PHONE_PORT;
}

/** Shell-side helper: role overrides form factor. */
function resolveDeviceMode({ width, height, role } = {}) {
  if (role === ROLE.TABLETOP) return DEVICE_MODE.TABLETOP;
  return detectDeviceMode({ width, height });
}

function defaultRoomView() {
  return Object.freeze({
    id: null,
    mode: 'solo',
    netMode: 'solo',
    term: 0,
    seq: 0,
    phase: 'idle',
    hostId: null,
    self: { id: 'solo', nick: '你', displayNick: '你', seatIndex: 0, color: '#0A68DE', role: 'player', isHost: true, ai: false },
    players: [],
    tabletopId: null,
    cartridge: null,
  });
}

function mergeRoom(prev, next) {
  if (!next || typeof next !== 'object') return prev;
  return Object.freeze({ ...prev, ...next });
}

function makeAudioState() {
  let ctx = null;
  let speaker = true; // solo / no public table: every device speaks
  const listeners = new Set();
  let autoUnlockBound = false;

  const notifySpeaker = () => {
    const payload = { isPrimarySpeaker: speaker };
    for (const cb of listeners) queueMicrotask(() => safeCall(cb, payload));
  };

  const unlock = () => {
    const AC = globalThis.AudioContext || globalThis.webkitAudioContext;
    if (!AC) return Promise.resolve(null);
    if (!ctx) {
      try {
        ctx = new AC();
      } catch {
        return Promise.resolve(null);
      }
    }
    if (ctx.state === 'suspended') {
      return ctx.resume().then(() => ctx).catch(() => ctx);
    }
    return Promise.resolve(ctx);
  };

  const bindAutoUnlock = () => {
    if (autoUnlockBound || typeof globalThis.addEventListener !== 'function') return;
    autoUnlockBound = true;
    const once = () => {
      unlock();
      for (const ev of ['pointerdown', 'touchend', 'keydown']) {
        globalThis.removeEventListener(ev, once);
      }
    };
    for (const ev of ['pointerdown', 'touchend', 'keydown']) {
      globalThis.addEventListener(ev, once, { passive: true });
    }
  };

  return {
    unlock() {
      bindAutoUnlock();
      return unlock();
    },
    get context() {
      return ctx;
    },
    get isPrimarySpeaker() {
      return speaker;
    },
    onSpeakerChange(cb) {
      listeners.add(cb);
      queueMicrotask(() => safeCall(cb, { isPrimarySpeaker: speaker }));
      return () => listeners.delete(cb);
    },
    /** @internal shell push */
    _setSpeaker(next) {
      const v = next !== false;
      if (v === speaker) return;
      speaker = v;
      notifySpeaker();
    },
    /** @internal shell push */
    _setContextUnlocked() {
      /* informational only; ctx is owned by the cartridge frame */
    },
  };
}

function safeCall(fn, arg) {
  try {
    fn(arg);
  } catch (err) {
    // eslint-disable-next-line no-console
    console.error('[TapCard SDK] listener error:', err);
  }
}

/**
 * Create a BoardSDK instance bound to a transport adapter.
 *
 * Adapter contract (internal, shared by postMessage shell bridge and MockHost):
 *   post(message)              – SDK -> platform
 *   subscribe(cb) -> unsub     – platform -> SDK messages (SDK_BRIDGE kinds)
 *   initial?                   – optional { room, device, cartridge, audio }
 */
function createBoardSdk(adapter) {
  if (!adapter || typeof adapter.post !== 'function' || typeof adapter.subscribe !== 'function') {
    throw new TypeError('BoardSDK adapter requires post() and subscribe()');
  }

  let room = adapter.initial?.room ? mergeRoom(defaultRoomView(), adapter.initial.room) : defaultRoomView();
  let deviceMode = adapter.initial?.device?.mode || detectDeviceMode(globalThis);
  let ready = false;
  let seqCounter = 0;
  let actionQueue = [];
  const stateListeners = new Set();
  const deviceListeners = new Set();
  const storagePending = new Map();
  const audio = makeAudioState();

  if (adapter.initial?.audio) audio._setSpeaker(adapter.initial.audio.isPrimarySpeaker);

  const post = (msg) => {
    try {
      adapter.post(msg);
    } catch (err) {
      // eslint-disable-next-line no-console
      console.error('[TapCard SDK] post failed:', err);
    }
  };

  const flushActions = () => {
    const q = actionQueue;
    actionQueue = [];
    for (const action of q) post({ t: SDK_BRIDGE.ACTION, action });
  };

  const handleInit = (payload = {}) => {
    if (payload.room) room = mergeRoom(room, payload.room);
    if (payload.device?.mode) setDevice(payload.device.mode);
    if (payload.audio) audio._setSpeaker(payload.audio.isPrimarySpeaker);
    if (payload.cartridge) room = mergeRoom(room, { cartridge: payload.cartridge });
    ready = true;
    flushActions();
  };

  const setDevice = (mode) => {
    if (!mode || mode === deviceMode) return;
    deviceMode = mode;
    for (const cb of deviceListeners) queueMicrotask(() => safeCall(cb, mode));
  };

  const unsubscribe = adapter.subscribe((msg) => {
    if (!msg || typeof msg !== 'object') return;
    switch (msg.t) {
      case SDK_BRIDGE.INIT:
        handleInit(msg.payload);
        break;
      case SDK_BRIDGE.STATE: {
        const p = msg.payload || {};
        if (p.room) room = mergeRoom(room, p.room);
        const seq = typeof p.seq === 'number' ? p.seq : room.seq;
        if (seq > room.seq || p.term > room.term) room = mergeRoom(room, { seq, term: p.term ?? room.term });
        if (p.audio) audio._setSpeaker(p.audio.isPrimarySpeaker);
        // Canonical STATE payload shapes accepted from any host:
        //   { state }                        – already viewer-projected state
        //   { publicState, privateState }    – projection kept separate
        // `state` never merges private fields (a tabletop projection must stay
        // hand-free); the private half is exposed as `privateState` so
        // cartridges can render their own hand without guessing.
        const hasSplit = p.publicState !== undefined || p.privateState !== undefined;
        const view = Object.freeze({
          room,
          state: hasSplit ? p.publicState ?? p.state ?? null : p.state ?? null,
          publicState: hasSplit ? p.publicState ?? null : p.state ?? null,
          privateState: hasSplit ? p.privateState ?? null : p.privateState ?? null,
          seq,
          term: p.term ?? room.term,
        });
        for (const cb of stateListeners) queueMicrotask(() => safeCall(cb, view));
        break;
      }
      case SDK_BRIDGE.ROOM:
        room = mergeRoom(room, msg.payload);
        break;
      case SDK_BRIDGE.DEVICE:
        setDevice(msg.payload?.mode);
        break;
      case SDK_BRIDGE.AUDIO:
        if (msg.payload && 'isPrimarySpeaker' in msg.payload) audio._setSpeaker(msg.payload.isPrimarySpeaker);
        break;
      case SDK_BRIDGE.META:
        if (msg.payload?.cartridge) room = mergeRoom(room, { cartridge: msg.payload.cartridge });
        break;
      case SDK_BRIDGE.STORAGE_RESULT: {
        const pending = storagePending.get(msg.id);
        if (!pending) break;
        storagePending.delete(msg.id);
        clearTimeout(pending.timer);
        if (msg.ok) pending.resolve(msg.value ?? null);
        else pending.reject(Object.assign(new Error(msg.error || 'STORAGE_ERROR'), { code: msg.error || 'STORAGE_ERROR' }));
        break;
      }
      case SDK_BRIDGE.ERROR:
        // platform-level fatal error, surfaced to console; games observe via onState
        // eslint-disable-next-line no-console
        console.warn('[TapCard SDK] platform error:', msg.code, msg.message);
        break;
      default:
        break;
    }
  });

  const storageCall = (t, extra) =>
    new Promise((resolve, reject) => {
      const id = ++seqCounter;
      const timer = setTimeout(() => {
        storagePending.delete(id);
        reject(Object.assign(new Error('STORAGE_TIMEOUT'), { code: 'STORAGE_TIMEOUT' }));
      }, STORAGE_TIMEOUT_MS);
      storagePending.set(id, { resolve, reject, timer });
      post({ t, id, ...extra });
    });

  const sdk = {
    version: '1.0',
    send(action) {
      if (!ready) {
        actionQueue.push(action);
        return;
      }
      post({ t: SDK_BRIDGE.ACTION, action });
    },
    onState(cb) {
      if (typeof cb !== 'function') throw new TypeError('onState(cb) requires a function');
      stateListeners.add(cb);
      return () => stateListeners.delete(cb);
    },
    get room() {
      return room;
    },
    device: {
      get mode() {
        return deviceMode;
      },
      onChange(cb) {
        if (typeof cb !== 'function') throw new TypeError('device.onChange(cb) requires a function');
        deviceListeners.add(cb);
        const initialMode = deviceMode; // capture at registration time
        queueMicrotask(() => safeCall(cb, initialMode));
        return () => deviceListeners.delete(cb);
      },
    },
    storage: {
      get: (key) => storageCall(SDK_BRIDGE.STORAGE_GET, { key }),
      set: (key, value) => storageCall(SDK_BRIDGE.STORAGE_SET, { key, value }),
      remove: (key) => storageCall(SDK_BRIDGE.STORAGE_REMOVE, { key }),
      clear: () => storageCall(SDK_BRIDGE.STORAGE_CLEAR),
    },
    audio,
    /** @internal for shells that need to re-bind after game restart */
    _bridge: { unsubscribe },
  };

  bindAudioAutoUnlock(audio);
  post({ t: SDK_BRIDGE.READY, version: sdk.version });
  return Object.freeze(sdk);
}

function bindAudioAutoUnlock(audio) {
  if (typeof globalThis.addEventListener !== 'function') return;
  let bound = false;
  const once = () => {
    if (bound) return;
    bound = true;
    audio.unlock();
    for (const ev of ['pointerdown', 'touchend', 'keydown']) {
      globalThis.removeEventListener(ev, once);
    }
  };
  for (const ev of ['pointerdown', 'touchend', 'keydown']) {
    globalThis.addEventListener(ev, once, { passive: true });
  }
}

/** Browser adapter: cartridge iframe <-> platform shell, via window.parent. */
function createPostMessageAdapter({ parentWindow = globalThis.parent, targetOrigin = '*' } = {}) {
  const listeners = new Set();
  const onMessage = (ev) => {
    const data = ev.data;
    if (!data || data.tc !== 'sdk' || typeof data.t !== 'string') return;
    for (const cb of listeners) cb(data);
  };
  globalThis.addEventListener('message', onMessage);
  return {
    post(msg) {
      parentWindow.postMessage({ tc: 'sdk', ...msg }, targetOrigin);
    },
    subscribe(cb) {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    dispose() {
      globalThis.removeEventListener('message', onMessage);
    },
  };
}

/**
 * Auto-install when not explicitly embedded: in an iframe talk to the shell;
 * in a solo/mock page the platform will install its own adapter before this
 * module runs (window.__TAPCARD_SDK_ADAPTER__).
 */
function installBoardSdk(adapter) {
  const resolved = adapter || globalThis.__TAPCARD_SDK_ADAPTER__ || (globalThis.parent !== globalThis ? createPostMessageAdapter() : null);
  if (!resolved) return null;
  const sdk = createBoardSdk(resolved);
  globalThis.BoardSDK = sdk;
  return sdk;
}

if (typeof globalThis.window !== 'undefined' && !globalThis.BoardSDK) {
  try {
    installBoardSdk(globalThis.__TAPCARD_SDK_ADAPTER__ || null);
  } catch (err) {
    // eslint-disable-next-line no-console
    console.error('[TapCard SDK] auto-install failed:', err);
  }
}

})();
