// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * signal-transport-core — protocol + coalescing engine for the WebSocket
 * Realtime v2 transport that runs inside a Web Worker.
 *
 * This module is deliberately UI-free and DOM-free so it can run both inside
 * a `Worker` (via signal-transport.worker.ts) and directly on the main thread
 * (fallback when Workers are unavailable, and for unit tests). All environment
 * dependencies — the WebSocket constructor, the timer functions and the
 * message-out callback — are injected, so the class is fully testable without a
 * real Worker or a real socket.
 *
 * Responsibilities (Plan 235, Phase B4 / F8 / F10):
 *   - Own the WebSocket connection incl. the v2 handshake
 *     (init → import_request → import_answer → subscribe → snapshot → data).
 *   - Reconnect with exponential backoff.
 *   - Heartbeat that keeps the connection alive in a background tab
 *     (worker `setInterval` is not throttled like a main-thread timer).
 *   - Coalesce incoming `data` deltas in a Map (last value wins) and flush
 *     them once per ~16 ms — taking JSON.parse + GC off the render thread.
 *   - Forward `import_answer`, `snapshot` and `model_changed` to the host,
 *     applying `import_answer` values like a snapshot.
 *   - Send outgoing signals (viewer → PLC) over the same socket.
 */

import { SignalChainWorker } from './signal-chain-worker';
import { DEFAULT_FLUSH_INTERVAL_MS } from './signal-transport-settings';
import type { LoopProbeAnnouncement, SignalChainStamp } from './signal-chain-types';

// ── Wire protocol (matches SignalTransportData.cs WsMessage) ───────────────

/** A single message on the rv WebSocket Realtime v2 wire. */
export interface WsMessage {
  seq?: number;
  intervalMs?: number;
  capabilities?: { documentLease?: boolean; writeReconcile?: boolean; writeSeats?: boolean };
  resyncId?: string;
  complete?: boolean;
  /** resync_begin: explicit command request, exempt from automatic debounce. */
  manual?: boolean;
  interfaceId?: string;
  count?: number;
  holder?: string;
  since?: string;
  max?: number;
  used?: number;
  mine?: boolean;
  generation?: number;
  interfaces?: string[];
  requestId?: string;
  leaseId?: string;
  projectId?: string | null;
  documentId?: string;
  ok?: boolean;
  reason?: string;
  retryAfterMs?: number;
  takenOverAgoMs?: number;
  webDocument?: { projectId: string | null; documentId: string } | null;
  configDocument?: WsMessage['webDocument'];
  type: string;
  version?: number;
  name?: string;
  signals?: Record<string, unknown>;
  signalTypes?: Record<string, string>;
  /**
   * `import_answer` (plan-563): PLC inputs CONNECT has never received a real value for. They are
   * still listed in `signals` (with their type default) but must not be taken as a value — the
   * viewer offers its model value via `init_values` instead. Absent from older gateways.
   */
  uninitialized?: string[];
  subscribe?: string[];
  config?: Record<string, unknown>;
  success?: boolean;
  message?: string;
  /** `model_changed`: file name of the published model, e.g. `Fuellstation.glb`. */
  model?: string;
  /** `model_changed`: the URL the model is actually served under (mode-dependent — never rebuilt). */
  url?: string;
  /** `model_changed`: per-model counter, bumped on every publish. */
  revision?: string;
}

// ── Worker ⇄ Main protocol ─────────────────────────────────────────────────

/** Settings the host passes to the worker to open a connection. */
export interface TransportConnectSettings {
  /** Fully built WebSocket URL (scheme + host + port + path + `?apikey=`). */
  url: string;
  /** Host part of the target (echoed back for the same-origin model-reload check). */
  host: string;
  /** Port of the target. */
  port: number;
  /** Whether the transport should reconnect automatically on unexpected close. */
  autoReconnect: boolean;
  /** Foreground recovery owner; omitted means the transport reconnects dead sockets. */
  foregroundRecovery?: 'facade' | 'transport';
  /**
   * plan-2359: post the first `data` after a quiet period immediately (leading edge) instead of
   * waiting for the next flush tick. Unset = the classic trailing-edge behaviour, bit for bit.
   */
  leadingEdge?: boolean;
  /** Coalescing interval; may change without reconnecting or discarding pending values. */
  flushIntervalMs?: number;
}

/** Messages sent from the main thread INTO the worker. */
export type TransportInboundMessage =
  | { type: 'clock'; intervalMs: 4 | 0 }
  | { type: 'tick_ack' }
  | { type: 'loop_probe'; probe: LoopProbeAnnouncement | null }
  | { type: 'resync_request'; request: WsMessage }
  | { type: 'lease_request'; request: WsMessage }
  | { type: 'seat_request'; request: WsMessage }
  | { type: 'model_gate'; allowed: boolean; read?: boolean; leaseId: string | null;
      document?: { projectId: string | null; documentId: string } | null }
  | { type: 'connect'; settings: TransportConnectSettings }
  | { type: 'disconnect' }
  /** plan-2359: switch transport options in a running connection (no reconnect, buffer kept). */
  | { type: 'settings'; leadingEdge?: boolean; flushIntervalMs?: number; textNames?: string[] }
  | { type: 'discover' }
  | { type: 'outgoing'; signals: Record<string, SignalValue>; chain?: SignalChainStamp }
  /** plan-563: offer model values for PLC inputs CONNECT listed as never set (first value wins there). */
  | { type: 'init_values'; signals: Record<string, SignalValue> }
  | { type: 'visible' }; // resync-on-visibilitychange (F10)

/** Messages the worker posts OUT to the main thread. */
export type TransportOutboundMessage =
  | { type: 'viewer_reload' }
  | { type: 'clock_timeout' }
  | { type: 'tick'; seq: number; postedAtMs: number }
  | import('./signal-chain-types').SignalChainMessage
  | { type: 'write_reconcile_capability' }
  | { type: 'resync_ready'; requestId: string; ok: boolean; reason?: string; signals?: string[] }
  | { type: 'resync_result'; requestId: string; ok: boolean; reason?: string; interfaces?: string[]; message?: string }
  | { type: 'write_seat_capability' }
  | import('../core/hmi/connect-write-seat').ConnectWriteSeatMessage
  | import('../core/hmi/connect-write-seat').ConnectWriteSeatResult
  | { type: 'write_refused'; count: number; reason: 'lease' | 'seat' | 'risk_not_accepted' | 'risk_reload_required'; holder?: string; since?: string; generation?: number }
  | { type: 'connect_document'; webDocument: { projectId: string | null; documentId: string } | null; generation: number }
  | { type: 'send_dropped'; count: number; cause: 'gate' | 'socket' }
  | { type: 'document_lease_capability' }
  | { type: 'lease_result'; requestId: string; ok: boolean; leaseId?: string; reason?: string; holder?: string; since?: string;
      webDocument?: WsMessage['webDocument']; configDocument?: WsMessage['webDocument'] }
  | { type: 'open' }
  | { type: 'closed'; reason: string }
  /** Completes every visibility health check after all previously posted messages. */
  | { type: 'visible_checked' }
  | { type: 'error'; error: string }
  | { type: 'delta'; signals: Record<string, SignalValue>; leaseId?: string; chain?: import('./signal-chain-types').SignalChainDelta }
  | {
      type: 'import_answer';
      signals: Record<string, unknown>;
      signalTypes: Record<string, string>;
      /** plan-563: present only from a gateway that tracks the init status (may be empty). */
      uninitialized?: string[];
    }
  | { type: 'import_error'; error: string }
  /** plan-563: the gateway's signal catalog changed (registered / removed / reloaded) — rediscover. */
  | { type: 'catalog_changed' }
  /**
   * A gateway announced a published model. The worker forwards WHAT changed instead of
   * discarding it (plan-365 Phase 2): without the URL the host cannot tell whether the
   * published model is the one on screen, and its only remaining option is the page reload
   * this plan removes.
   *
   * `model`/`url`/`revision` are optional on purpose — a gateway older than plan-365 sends
   * only `message`, from which `url` is recovered; it has no revision at all.
   */
  | {
      type: 'model_changed';
      host: string;
      port: number;
      model?: string;
      url?: string;
      revision?: string;
    };

/** Function that posts a message from the worker to the main thread. */
export type PostFn = (msg: TransportOutboundMessage) => void;

/** Minimal WebSocket surface the transport needs (native or mock). */
export interface WebSocketLike {
  readyState: number;
  onopen: ((ev: unknown) => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
  onclose: ((ev: { code: number; reason: string }) => void) | null;
  onerror: ((ev: unknown) => void) | null;
  send(data: string): void;
  close(code?: number, reason?: string): void;
}

/** Factory that creates a WebSocket-like object for a given URL. */
export type WebSocketFactory = (url: string) => WebSocketLike;

/** Injectable timer functions (worker `self` in production, fakes in tests). */
export interface TransportTimers {
  setInterval: (cb: () => void, ms: number) => number;
  clearInterval: (handle: number) => void;
  setTimeout: (cb: () => void, ms: number) => number;
  clearTimeout: (handle: number) => void;
  now: () => number;
}

/** Options for the SignalTransport (all injectable for testing). */
export interface SignalTransportOptions {
  /** Worker receipt time, used only to reject a queued wake on the host. */
  clockNow?: () => number;
  createSocket: WebSocketFactory;
  post: PostFn;
  timers?: TransportTimers;
  /** Flush interval in ms (default ≈16 ms, one delta per frame). */
  flushIntervalMs?: number;
  /** Heartbeat interval in ms (default 25 000; below CONNECT ZombieTimeout 90 s). */
  heartbeatIntervalMs?: number;
}

// ── Constants ──────────────────────────────────────────────────────────────

const WS_OPEN = 1;
const WS_CONNECTING = 0;
const WS_CLOSING = 2;
const WS_CLOSED = 3;

/** Minimum supported coalescing interval in milliseconds. */
const MIN_FLUSH_INTERVAL_MS = 1;
const DEFAULT_HEARTBEAT_INTERVAL_MS = 25_000;
const EMPTY_TEXT_NAMES: ReadonlySet<string> = new Set();

// ── Default timers (real worker/main-thread globals) ───────────────────────

/** Timer set backed by the real global timer functions. */
export const REAL_TIMERS: TransportTimers = {
  setInterval: (cb, ms) => setInterval(cb, ms) as unknown as number,
  clearInterval: (h) => clearInterval(h),
  setTimeout: (cb, ms) => setTimeout(cb, ms) as unknown as number,
  clearTimeout: (h) => clearTimeout(h),
  now: () => Date.now(),
};

// ── Coalescer ──────────────────────────────────────────────────────────────

/**
 * Coalesces incoming signal updates so that many fast `data` messages collapse
 * into a single delta (last value wins per signal). This is what keeps the
 * render thread from being flooded: instead of one flush per message, the
 * worker flushes at most once per ~16 ms.
 */
export class Coalescer {
  private readonly pending = new Map<string, SignalValue>();

  /** Merge one incoming signal batch — last value wins per name. */
  merge(signals: Record<string, SignalValue>): void {
    for (const name in signals) {
      this.pending.set(name, signals[name]);
    }
  }

  /** Number of distinct signals currently buffered. */
  get size(): number {
    return this.pending.size;
  }

  /**
   * Drain the buffer into a plain object and clear it.
   * Returns null when nothing is pending (so the caller can skip the post).
   */
  drain(): Record<string, SignalValue> | null {
    if (this.pending.size === 0) return null;
    const out: Record<string, SignalValue> = {};
    for (const [name, value] of this.pending) out[name] = value;
    this.pending.clear();
    return out;
  }
}

/**
 * Parse a raw `data`/`snapshot` message's `signals` map into a normalized
 * `{ name: SignalValue }` object. Declared text stays text; other strings keep
 * the numeric/boolean coercion of the old main-thread handler.
 */
export function parseSignalValues(
  signals: Record<string, unknown> | undefined,
  textNames: ReadonlySet<string> = EMPTY_TEXT_NAMES,
): Record<string, SignalValue> {
  const out: Record<string, SignalValue> = {};
  if (!signals) return out;
  for (const name in signals) {
    const value = signals[name];
    if (typeof value === 'boolean' || typeof value === 'number') {
      out[name] = value;
    } else if (typeof value === 'string') {
      if (textNames.size !== 0 && textNames.has(name)) out[name] = clampText(value, SIGNAL_TEXT_HARD_LIMIT).value;
      else if (value === 'true' || value === 'True') out[name] = true;
      else if (value === 'false' || value === 'False') out[name] = false;
      else {
        const num = Number(value);
        if (!isNaN(num)) out[name] = num;
      }
    }
  }
  return out;
}

// Backoff policy shared with the main-thread interfaces (worker-safe module).
import type { SignalValue } from './base-industrial-interface';
import { clampText, SIGNAL_TEXT_HARD_LIMIT } from '../core/engine/rv-signal-text';
import { reconnectDelay } from './reconnect-policy';
export { reconnectDelay } from './reconnect-policy';

// ── SignalTransport ─────────────────────────────────────────────────────────

/**
 * Owns one WebSocket Realtime v2 connection and its lifecycle. Lives inside the
 * Web Worker in production; instantiated directly in tests and in the
 * no-Worker fallback path.
 */
export class SignalTransport {
  private clockIntervalMs: 4 | 0 = 0;
  private tickInFlight = false;
  private tickPending = false;
  private readonly tickMessage = { type: 'tick' as const, seq: 0, postedAtMs: 0 };
  private readonly clockNow: () => number;
  private clockLastAt = -Infinity;
  private clockWatchdog: number | null = null;
  private readonly clockTimeoutMessage = { type: 'clock_timeout' as const };
  private readonly checkClock = () => {
    this.clockWatchdog = null;
    if (this.clockIntervalMs !== 4) return;
    const remaining = 12 - (this.clockNow() - this.clockLastAt);
    if (remaining > 0) this.clockWatchdog = this.timers.setTimeout(this.checkClock, remaining);
    else this.post(this.clockTimeoutMessage);
  };
  private chain: SignalChainWorker | null = null;
  private modelAllowed = true;
  private modelReadable = true;
  private leaseId: string | null = null;
  private modelDocument: WsMessage['webDocument'];
  private announcedDocument: WsMessage['webDocument'];
  private documentGeneration = -1;
  private readonly createSocket: WebSocketFactory;
  private readonly post: PostFn;
  private readonly timers: TransportTimers;
  private flushIntervalMs: number;
  private readonly initialFlushIntervalMs: number;
  private readonly heartbeatIntervalMs: number;

  private ws: WebSocketLike | null = null;
  private reportVisibleClose: (() => void) | null = null;
  private settings: TransportConnectSettings | null = null;

  private readonly coalescer = new Coalescer();
  private textNames: ReadonlySet<string> = EMPTY_TEXT_NAMES;
  private flushHandle: number | null = null;
  private heartbeatHandle: number | null = null;
  private reconnectHandle: number | null = null;
  private reconnectAttempt = 0;
  /** plan-2359: leading-edge posting active. */
  private leadingEdge = false;
  /** plan-2359: transport clock of the last delta post; -Infinity = quiet. */
  private lastPostAt = Number.NEGATIVE_INFINITY;

  /** Set once the host asked to disconnect — suppresses reconnect. */
  private closedByHost = false;
  /** Whether a discovery (import_request) has been requested by the host. */
  private discoverPending = false;

  constructor(opts: SignalTransportOptions) {
    this.clockNow = opts.clockNow ?? (() => performance.timeOrigin + performance.now());
    this.createSocket = opts.createSocket;
    this.post = opts.post;
    this.timers = opts.timers ?? REAL_TIMERS;
    this.initialFlushIntervalMs = this.flushIntervalMs = opts.flushIntervalMs ?? DEFAULT_FLUSH_INTERVAL_MS;
    this.heartbeatIntervalMs = opts.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS;
  }

  /** Dispatch a message received from the main thread. */
  handleInbound(msg: TransportInboundMessage): void {
    switch (msg.type) {
      case 'clock':
        if (msg.intervalMs !== 4 && msg.intervalMs !== 0) break;
        if (this.clockIntervalMs === msg.intervalMs) break;
        this.clockIntervalMs = msg.intervalMs;
        this.tickPending = false;
        this.stopClockWatchdog();
        this.wsSend({ type: 'clock', intervalMs: msg.intervalMs });
        break;
      case 'tick_ack':
        this.tickInFlight = false;
        this.postTick();
        break;
      case 'loop_probe':
        this.chain = msg.probe ? new SignalChainWorker(msg.probe, this.post) : null;
        break;
      case 'resync_request':
        if (!this.modelAllowed) { this.noteDropped(Object.keys(msg.request.signals ?? {}).length, 'gate'); break; }
        this.wsSend({ ...msg.request, ...(this.leaseId ? { leaseId: this.leaseId } : {}) });
        break;
      case 'seat_request':
      case 'lease_request': this.wsSend(msg.request); break;
      case 'model_gate':
        this.chain = null;
        this.coalescer.drain();
        this.lastPostAt = Number.NEGATIVE_INFINITY;
        this.modelAllowed = msg.allowed;
        this.modelReadable = msg.read ?? msg.allowed;
        this.leaseId = msg.leaseId;
        this.modelDocument = msg.document;
        this.blockForeignReader();
        break;
      case 'connect':
        this.connect(msg.settings);
        break;
      case 'disconnect':
        this.disconnect();
        break;
      case 'settings':
        if (msg.leadingEdge !== undefined) {
          this.leadingEdge = msg.leadingEdge === true;
          if (this.settings) this.settings = { ...this.settings, leadingEdge: this.leadingEdge };
        }
        this.setFlushInterval(msg.flushIntervalMs);
        if (msg.textNames !== undefined) this.textNames = new Set(msg.textNames);
        break;
      case 'discover':
        this.requestDiscovery();
        break;
      case 'outgoing':
        this.sendData(msg.signals, msg.chain);
        break;
      case 'init_values':
        if (!this.modelAllowed) this.noteDropped(Object.keys(msg.signals).length, 'gate');
        if (this.modelAllowed && msg.signals && Object.keys(msg.signals).length > 0) {
          this.wsSend({ type: 'init_values', version: 2, signals: msg.signals as Record<string, unknown>, ...(this.leaseId ? { leaseId: this.leaseId } : {}) });
        }
        break;
      case 'visible':
        this.onVisible();
        this.post({ type: 'visible_checked' });
        break;
    }
  }

  // ── Connection lifecycle ──

  private connect(settings: TransportConnectSettings): void {
    this.closedByHost = false;
    this.settings = settings;
    this.leadingEdge = settings.leadingEdge === true;
    this.setFlushInterval(settings.flushIntervalMs ?? this.initialFlushIntervalMs);
    this.openSocket();
  }

  private setFlushInterval(ms: number | undefined): void {
    if (ms === undefined || !Number.isFinite(ms) || ms < MIN_FLUSH_INTERVAL_MS || ms === this.flushIntervalMs) return;
    this.flushIntervalMs = ms;
    if (this.flushHandle !== null) {
      this.stopFlush();
      this.startFlush();
    }
  }

  private openSocket(): void {
    if (!this.settings) return;
    this.teardownSocket();
    this.chain = null;
    this.announcedDocument = undefined;
    this.documentGeneration = -1;

    let ws: WebSocketLike;
    try {
      ws = this.createSocket(this.settings.url);
    } catch (err) {
      this.post({ type: 'error', error: `Failed to create WebSocket: ${err}` });
      this.scheduleReconnect();
      return;
    }
    this.ws = ws;
    let closeReported = false;

    ws.onopen = () => {
      this.reconnectAttempt = 0;
      // v2 handshake: identify the client.
      this.wsSend({ type: 'init', version: 2, name: 'WebViewer', capabilities: { writeReconcile: true } });
      if (this.clockIntervalMs === 4) this.wsSend({ type: 'clock', intervalMs: 4 });
      this.startFlush();
      this.startHeartbeat();
      this.post({ type: 'open' });
      // If the host already asked to discover, kick it off now.
      if (this.discoverPending) {
        this.wsSend({ type: 'import_request', version: 2 });
      }
    };

    ws.onmessage = (ev) => {
      if (this.ws !== ws || this.closedByHost) return;
      this.handleWireMessage(ev.data);
    };

    const onClose = (reason: string): void => {
      if (closeReported) return;
      closeReported = true;
      this.stopClockWatchdog();
      this.tickPending = this.tickInFlight = false;
      this.chain = null;
      this.coalescer.drain();
      this.lastPostAt = Number.NEGATIVE_INFINITY;
      if (this.leaseId) { this.leaseId = null; this.modelAllowed = false; this.modelReadable = false; }
      this.stopFlush();
      this.stopHeartbeat();
      this.post({ type: 'closed', reason });
      if (!this.closedByHost) this.scheduleReconnect();
    };
    ws.onclose = ev => onClose(ev.reason || `WebSocket closed (code ${ev.code})`);
    this.reportVisibleClose = () => onClose('WebSocket closed while hidden');

    ws.onerror = () => {
      // onclose fires afterwards and handles reconnect.
      this.post({ type: 'error', error: 'WebSocket error' });
    };
  }

  private disconnect(): void {
    this.stopClockWatchdog();
    if (this.clockIntervalMs === 4) this.wsSend({ type: 'clock', intervalMs: 0 });
    this.clockIntervalMs = 0;
    this.tickPending = false;
    this.chain = null;
    this.closedByHost = true;
    this.discoverPending = false;
    this.cancelReconnect();
    this.stopFlush();
    this.stopHeartbeat();
    this.coalescer.drain(); // discard buffered
    this.lastPostAt = Number.NEGATIVE_INFINITY;
    this.teardownSocket();
    this.settings = null;
  }

  /** Detach handlers and close the socket without emitting a reconnect. */
  private teardownSocket(): void {
    this.reportVisibleClose = null;
    this.stopClockWatchdog();
    this.tickPending = this.tickInFlight = false;
    const ws = this.ws;
    if (!ws) return;
    ws.onopen = null;
    ws.onmessage = null;
    ws.onclose = null;
    ws.onerror = null;
    if (ws.readyState === WS_OPEN || ws.readyState === WS_CONNECTING) {
      try {
        ws.close(1000, 'Client disconnect');
      } catch {
        /* ignore */
      }
    }
    this.ws = null;
  }

  // ── Discovery ──

  private requestDiscovery(): void {
    this.discoverPending = true;
    if (this.ws && this.ws.readyState === WS_OPEN) {
      this.wsSend({ type: 'import_request', version: 2 });
    }
  }

  // ── Wire message handling (runs off the render thread) ──

  private handleWireMessage(raw: unknown): void {
    if (typeof raw !== 'string') return;
    let msg: WsMessage;
    try {
      msg = JSON.parse(raw) as WsMessage;
    } catch {
      this.post({ type: 'error', error: `Invalid JSON: ${raw.substring(0, 100)}` });
      return;
    }

    // CONNECT page control, never signal data or a capability/ownership update.
    if (msg.type === 'viewer_reload') {
      this.post({ type: 'viewer_reload' });
      return;
    }

    if (msg.capabilities?.writeSeats === true) this.post({ type: 'write_seat_capability' });
    if (msg.capabilities?.documentLease === true) this.post({ type: 'document_lease_capability' });
    if (msg.capabilities?.writeReconcile === true) this.post({ type: 'write_reconcile_capability' });

    switch (msg.type) {
      case 'tick':
        if (this.clockIntervalMs !== 4 || !Number.isInteger(msg.seq) || msg.seq! < 0 || msg.seq! > 0xffff_ffff) break;
        this.tickMessage.seq = msg.seq!;
        this.tickMessage.postedAtMs = this.clockNow();
        this.clockLastAt = this.tickMessage.postedAtMs;
        if (this.clockWatchdog === null) this.clockWatchdog = this.timers.setTimeout(this.checkClock, 12);
        this.tickPending = true;
        this.postTick();
        break;
      case 'resync_ready':
      case 'resync_result':
        if (typeof msg.requestId === 'string') this.post({ type: msg.type, requestId: msg.requestId,
          ok: msg.ok === true, reason: msg.reason,
          ...(msg.type === 'resync_ready' && Array.isArray(msg.signals) ? { signals: msg.signals } : {}),
          ...(msg.type === 'resync_result' ? { interfaces: msg.interfaces, message: msg.message } : {}) });
        break;
      case 'connect_document':
        if (msg.generation === undefined || msg.generation < this.documentGeneration) break;
        this.documentGeneration = msg.generation;
        this.announcedDocument = msg.webDocument ?? null;
        // Close the worker/main-thread window before another socket frame can be parsed.
        this.blockForeignReader();
        this.post({ type: 'connect_document', webDocument: this.announcedDocument, generation: msg.generation });
        break;
      case 'write_seat':
        this.post({ type: 'write_seat', max: msg.max ?? 0, used: msg.used ?? 0, mine: msg.mine === true,
          holder: msg.holder, since: msg.since, ...(msg.generation !== undefined ? { generation: msg.generation } : {}), reason: msg.reason });
        break;
      case 'write_seat_takeover_result':
        if (typeof msg.requestId === 'string') this.post({ type: 'write_seat_takeover_result', requestId: msg.requestId,
          ok: msg.ok === true, reason: msg.reason, leaseId: msg.leaseId, webDocument: msg.webDocument,
          ...(msg.retryAfterMs !== undefined ? { retryAfterMs: msg.retryAfterMs } : {}),
          ...(msg.takenOverAgoMs !== undefined ? { takenOverAgoMs: msg.takenOverAgoMs } : {}),
          ...(msg.generation !== undefined ? { generation: msg.generation } : {}) });
        break;
      case 'write_refused':
        this.post({ type: 'write_refused', count: msg.count ?? 0, reason: msg.reason === 'seat' || msg.reason === 'risk_not_accepted' || msg.reason === 'risk_reload_required' ? msg.reason : 'lease',
          holder: msg.holder, since: msg.since, ...(msg.generation !== undefined ? { generation: msg.generation } : {}) });
        break;
      case 'lease_result':
        if (typeof msg.requestId !== 'string') break;
        if (msg.ok === false && msg.configDocument !== undefined && (msg.reason === 'held-by-other' || msg.reason === 'seat')) {
          // A refusal is newer than the holder announcement. Close stale reads before the next frame.
          this.announcedDocument = msg.configDocument ?? msg.webDocument ?? null;
          this.blockForeignReader();
        }
        this.post({ type: 'lease_result', requestId: msg.requestId,
          ok: msg.ok === true, leaseId: msg.leaseId, reason: msg.reason, webDocument: msg.webDocument,
          configDocument: msg.configDocument, holder: msg.holder, since: msg.since });
        break;
      case 'import_answer': {
        this.discoverPending = false;
        // Apply wire types before subscribing: a snapshot can arrive before the
        // host's per-signal settings message makes the round trip to the worker.
        this.textNames = new Set(Object.keys(msg.signalTypes ?? {}).filter(name => {
          const type = msg.signalTypes![name].toLowerCase();
          return type.includes('text') && !type.includes('bool') && !type.includes('int');
        }));
        this.post({
          type: 'import_answer',
          signals: msg.signals ?? {},
          signalTypes: msg.signalTypes ?? {},
          // plan-563: forwarded only when the gateway sent it — its absence is how the viewer
          // recognises an older CONNECT (and then offers nothing).
          ...(Array.isArray(msg.uninitialized)
            ? { uninitialized: msg.uninitialized.filter((n): n is string => typeof n === 'string') }
            : {}),
        });
        // Subscribe to everything the server offered.
        this.wsSend({ type: 'subscribe', version: 2, subscribe: Object.keys(msg.signals ?? {}) });
        if (!this.admitsIncoming(msg)) break;
        // Values arrive once per socket; a closed gate drops the baseline. The re-read's
        // import_answer is the only remaining carrier (contract-signals rule 5).
        const values = parseSignalValues(msg.signals, this.textNames);
        for (const name of msg.uninitialized ?? []) delete values[name];
        this.coalescer.merge(values);
        break;
      }

      case 'snapshot':
      case 'data': {
        if (!this.admitsIncoming(msg)) break;
        // Coalesce into the map — do NOT post per message. A background-tab
        // worker keeps parsing; the flush interval bounds how often we post.
        const values = parseSignalValues(msg.signals, this.textNames);
        if (this.chain) this.chain.receive(values);
        if (Object.keys(values).length === 0) break;
        // plan-2359 leading edge: quiet buffer + a full interval since the last post -> post now.
        // A snapshot never takes this path and, sharing the map, can never be overtaken.
        if (this.leadingEdge && msg.type === 'data' && this.coalescer.size === 0
            && this.timers.now() - this.lastPostAt >= this.flushIntervalMs) {
          this.lastPostAt = this.timers.now();
          this.postDelta(values);
          break;
        }
        this.coalescer.merge(values);
        break;
      }

      case 'model_changed':
        if (this.settings) {
          // Backwards compatible: pre-plan-365 gateways put the URL in `message` and send
          // nothing else, so `url` falls back to it and `revision` simply stays undefined.
          const url = msg.url ?? msg.message;
          this.post({
            type: 'model_changed',
            host: this.settings.host,
            port: this.settings.port,
            ...(msg.model !== undefined ? { model: msg.model } : {}),
            ...(url !== undefined ? { url } : {}),
            ...(msg.revision !== undefined ? { revision: msg.revision } : {}),
          });
        }
        break;

      case 'catalog_changed':
        this.post({ type: 'catalog_changed' });
        break;

      case 'config_answer':
      case 'config_result':
      default:
        // Not used / unknown — ignore.
        break;
    }
  }

  private admitsIncoming(msg: WsMessage): boolean {
    // CONNECT broadcasts untagged values; the document-switch gate still isolates models.
    return this.modelReadable && !(this.leaseId && msg.leaseId != null && msg.leaseId !== this.leaseId);
  }

  /** At most one tick in the host queue. ACK releases only the latest receipt;
   * signal coalescing and its ordering never wait for the clock. postMessage
   * clones this reused object; the inline port consumes it synchronously. */
  private postTick(): void {
    if (!this.tickPending || this.tickInFlight || this.clockIntervalMs !== 4) return;
    this.tickPending = false;
    this.tickInFlight = true;
    this.post(this.tickMessage);
  }

  private stopClockWatchdog(): void {
    if (this.clockWatchdog !== null) this.timers.clearTimeout(this.clockWatchdog);
    this.clockWatchdog = null;
  }

  // ── Outgoing (viewer → PLC) ──

  private blockForeignReader(): void {
    if (this.leaseId || this.modelDocument === undefined || this.announcedDocument === undefined) return;
    if (this.announcedDocument === this.modelDocument || (this.announcedDocument && this.modelDocument
      && this.announcedDocument.projectId === this.modelDocument.projectId
      && this.announcedDocument.documentId === this.modelDocument.documentId)) return;
    this.modelReadable = false;
    this.coalescer.drain();
  }

  private sendData(signals: Record<string, SignalValue>, chain?: SignalChainStamp): void {
    if (!this.modelAllowed) { this.noteDropped(Object.keys(signals).length, 'gate'); return; }
    if (!signals || Object.keys(signals).length === 0) return;
    const sent = this.wsSend({ type: 'data', version: 2, signals: signals as Record<string, unknown>, ...(this.leaseId ? { leaseId: this.leaseId } : {}) });
    if (this.chain && sent) this.chain.sent(signals, chain);
  }

  private postDelta(signals: Record<string, SignalValue>): void {
    const msg: Extract<TransportOutboundMessage, { type: 'delta' }> = {
      type: 'delta', signals, ...(this.leaseId ? { leaseId: this.leaseId } : {}),
    };
    if (this.chain) msg.chain = this.chain.drain(signals);
    this.post(msg);
  }

  private wsSend(msg: WsMessage): boolean {
    if (!this.ws || this.ws.readyState !== WS_OPEN) { this.noteDropped(Object.keys(msg.signals ?? {}).length, 'socket'); return false; }
    try {
      this.ws.send(JSON.stringify(msg));
      return true;
    } catch {
      // The next full reconciliation repairs dropped levels.
      this.noteDropped(Object.keys(msg.signals ?? {}).length, 'socket');
      return false;
    }
  }

  private readonly dropped = { gate: 0, socket: 0 };
  private droppedTimer: number | null = null;
  private noteDropped(count: number, cause: 'gate' | 'socket'): void {
    if (!count) return;
    this.dropped[cause] += count;
    if (this.droppedTimer !== null) return;
    this.droppedTimer = this.timers.setTimeout(() => {
      this.droppedTimer = null;
      for (const kind of ['gate', 'socket'] as const) {
        if (this.dropped[kind]) this.post({ type: 'send_dropped', count: this.dropped[kind], cause: kind });
        this.dropped[kind] = 0;
      }
    }, 1000);
  }

  // ── Flush loop (coalesced delta → main thread, ~1×/frame) ──

  private startFlush(): void {
    if (this.flushHandle !== null) return;
    this.flushHandle = this.timers.setInterval(() => this.flush(), this.flushIntervalMs);
  }

  private stopFlush(): void {
    if (this.flushHandle !== null) {
      this.timers.clearInterval(this.flushHandle);
      this.flushHandle = null;
    }
  }

  /** Drain the coalesced buffer and post a single delta if non-empty. */
  flush(): void {
    // plan-2359: with leading edge the minimum gap between two posts is one flush interval; a
    // too-early tick leaves the buffer untouched (the last value goes out with the next tick).
    if (this.leadingEdge && this.timers.now() - this.lastPostAt < this.flushIntervalMs) return;
    const delta = this.coalescer.drain();
    if (delta && this.modelReadable) {
      this.lastPostAt = this.timers.now();
      this.postDelta(delta);
    }
  }

  // ── Heartbeat (keeps background-tab socket alive; avoids Zombie kill) ──

  private startHeartbeat(): void {
    if (this.heartbeatHandle !== null) return;
    this.heartbeatHandle = this.timers.setInterval(() => this.sendHeartbeat(), this.heartbeatIntervalMs);
  }

  private stopHeartbeat(): void {
    if (this.heartbeatHandle !== null) {
      this.timers.clearInterval(this.heartbeatHandle);
      this.heartbeatHandle = null;
    }
  }

  private sendHeartbeat(): void {
    // A lightweight init keeps the server-side ZombieTimeout from tripping.
    // The server ignores repeated inits; it only needs traffic on the socket.
    this.wsSend({ type: 'init', version: 2, name: 'WebViewer' });
  }

  // ── Resync on visibility (F10) ──

  /**
   * Called when the tab becomes visible again. If the socket looks dead,
   * reconnect immediately instead of waiting for the TCP timeout. CONNECT
   * sends a full snapshot on (re)connect so the stale state is healed.
   */
  private onVisible(): void {
    if (!this.settings || this.closedByHost) return;
    if (this.ws?.readyState === WS_CONNECTING) return;
    if (this.settings.foregroundRecovery === 'facade') {
      // A facade-owned session must recover through connect()/discovery/initial sync.
      // Report a missed close once, including the normal transport cleanup, and leave
      // CONNECTING untouched. A later native close event is deduplicated by onclose.
      if (this.ws?.readyState === WS_CLOSING || this.ws?.readyState === WS_CLOSED) {
        this.reportVisibleClose?.();
      }
      return;
    }
    if (!this.ws || this.ws.readyState !== WS_OPEN) {
      this.cancelReconnect();
      this.reconnectAttempt = 0;
      this.openSocket();
    }
  }

  // ── Reconnect ──

  private scheduleReconnect(): void {
    if (!this.settings || !this.settings.autoReconnect || this.closedByHost) return;
    this.cancelReconnect();
    const delay = reconnectDelay(this.reconnectAttempt);
    this.reconnectAttempt++;
    this.reconnectHandle = this.timers.setTimeout(() => {
      this.reconnectHandle = null;
      if (this.closedByHost) return;
      this.openSocket();
    }, delay);
  }

  private cancelReconnect(): void {
    if (this.reconnectHandle !== null) {
      this.timers.clearTimeout(this.reconnectHandle);
      this.reconnectHandle = null;
    }
  }
}
