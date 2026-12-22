// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * WebSocketRealtimeInterface — WebSocket Realtime v2 protocol implementation.
 *
 * Connects to the realvirtual WebSocket Realtime server (Unity/CONNECT-side)
 * using the v2 flat-JSON protocol:
 *   1. init    → identify client
 *   2. import_request / import_answer → signal discovery
 *   3. subscribe → request signal updates
 *   4. snapshot  → initial values after subscribe
 *   5. data     → bidirectional delta updates
 *
 * Transport lives in a Web Worker (Plan 235, Phase B4). The worker owns the
 * WebSocket, the v2 handshake, the heartbeat and the incoming coalescing —
 * JSON.parse and GC therefore happen off the render thread, and the connection
 * (plus heartbeat) keeps running in a background tab where a rAF-driven loop
 * would freeze. This class is the MAIN-THREAD facade: it starts the worker,
 * forwards outgoing signals into it and turns the worker's coalesced `delta`
 * posts into the existing `bufferIncoming()` buffer/flush path — so
 * base-industrial-interface.ts (onFixedUpdatePre/Post, dirtyOutgoing, echo
 * guard) is unchanged.
 *
 * Reconnect is owned by the base class (`scheduleReconnect` → `connect()` →
 * fresh worker); the worker's own reconnect is disabled so the two engines do
 * not fight. A resync-on-`visibilitychange` handler (F10) nudges the worker to
 * reconnect immediately when the tab returns to the foreground.
 * The worker nudge checks health only; foreground recovery itself uses this
 * facade's normal connect/discovery/initial-sync lifecycle.
 *
 * Also used as base class for ctrlX (same protocol, different auth/URL).
 */

import { connectRiskMessage } from './connect-risk-reason';
import { isFollowerModeActive } from '../core/engine/rv-follower-flag';
import { reloadViewer } from '../core/hmi/viewer-reload';
import type { SignalValue } from './base-industrial-interface';
import { randomUuid } from '../core/engine/rv-random-uuid';
import {
  BaseIndustrialInterface,
  parseSignalType,
  defaultValueForType,
  type SignalDescriptor,
} from './base-industrial-interface';
import type { InterfaceSettings } from './interface-settings-store';
import { CONNECTION_CANCELLED, type ConnectAttempt } from './connect-attempt';
import { clampText, SIGNAL_TEXT_HARD_LIMIT } from '../core/engine/rv-signal-text';
import type { ConnectWriteResyncResult } from '../core/hmi/connect-types';
import { connectLeaseSocketClosed, connectLeaseSocketOpened, getConnectLease,
  announceConnectDocument, connectModelValuesAllowed,
  connectModelValuesReadable, sameConnectDocument,
  noteConnectLeaseHolder, revokeConnectDocumentLease, type ConnectLeaseResult, type LeaseTransport } from '../core/hmi/connect-document-lease';
import { configureConnectWriteSeat, connectSeatSocketClosed, getConnectWriteSeat, refuseConnectWriteSeat, noteConnectRiskRefusal,
  setConnectSeatTransport, staleConnectSeatMessage, updateConnectWriteSeat, type ConnectWriteSeatResult, type SeatTransport } from '../core/hmi/connect-write-seat';
import { emitModelChanged } from '../core/rv-model-update-coordinator';
import { viewerService } from '../core/hmi/usage-gate';
import type {
  TransportInboundMessage,
  TransportOutboundMessage,
  TransportConnectSettings,
} from './signal-transport-core';

/**
 * Minimal port surface shared by a real `Worker` and the in-thread fallback.
 * The facade only ever posts inbound messages and receives outbound ones.
 */
export interface TransportPort {
  postMessage(msg: TransportInboundMessage): void;
  terminate(): void;
  onMessage(cb: (msg: TransportOutboundMessage) => void): void;
}

/** The page location a same-origin comparison is made against (injectable for tests). */
export interface WsOriginLocation {
  /** `window.location.protocol`, e.g. `'https:'`. */
  protocol: string;
  /** `window.location.hostname` — host WITHOUT port. */
  hostname: string;
  /** `window.location.port` — empty string for the scheme's default port. */
  port: string;
}

/**
 * True when a WebSocket target is the very origin that served this page — the
 * only case in which the browser attaches CONNECT's `SameSite=Strict` session
 * cookie to the handshake (plan-366 Phase 3).
 *
 * Deliberately strict: it compares scheme, host AND port, because a cookie is
 * not the point here, being *provably* same-origin is. Cookies are in fact not
 * port-isolated (RFC 6265 §8.5), so a looser check would sometimes work — and
 * silently not work the rest of the time, which is the worse failure.
 */
export function isSameOriginWsTarget(
  scheme: string,
  address: string,
  port: number,
  location: WsOriginLocation | undefined =
    typeof window === 'undefined' ? undefined : window.location,
): boolean {
  if (!location) return false;
  const expectedProtocol = scheme === 'wss' ? 'https:' : 'http:';
  if (location.protocol !== expectedProtocol) return false;
  if (location.hostname.toLowerCase() !== address.toLowerCase()) return false;
  const pagePort = location.port !== '' ? Number(location.port)
    : location.protocol === 'https:' ? 443 : 80;
  return pagePort === port;
}

/**
 * Read scheme, host and port back out of a fully built WebSocket URL, falling
 * back to the requested values when it cannot be parsed. Subclasses are free to
 * rewrite the URL (ctrlX does), and the same-origin check has to judge the
 * address that is really being dialled.
 */
export function parseWsTarget(
  url: string,
  fallbackScheme: string,
  fallbackHost: string,
  fallbackPort: number,
): { scheme: string; host: string; port: number } {
  try {
    const parsed = new URL(url);
    const scheme = parsed.protocol.replace(/:$/, '');
    const port = parsed.port !== ''
      ? Number(parsed.port)
      : scheme === 'wss' || scheme === 'https' ? 443 : 80;
    return { scheme, host: parsed.hostname, port };
  } catch {
    return { scheme: fallbackScheme, host: fallbackHost, port: fallbackPort };
  }
}

export class WebSocketRealtimeInterface extends BaseIndustrialInterface {
  clockTicks: import('./connect-clock-tick').ConnectClockTickChannel | null = null;
  protected writeRuntime: typeof import('./write-reconcile') | null = null;
  private connectAttempt: ConnectAttempt | null = null;
  private connectOwned = false;
  override setProviderProvenanceEnabled(enabled: boolean): void {
    super.setProviderProvenanceEnabled(enabled);
    this.connectOwned = !enabled;
  }
  private writeReconcile = false;
  private resyncGeneration = 0;
  private writeInterfaces = '';
  private resyncSequence = Promise.resolve();
  private resyncRequests: import('./write-reconcile').WriteResyncRequests | null = null;

  get writeResyncAvailable(): boolean { return this.isConnected && this.modelValuesAllowed && this.writeReconcile; }

  setWriteResyncInterfaces(key: string): void {
    if (key === this.writeInterfaces) return;
    this.writeInterfaces = key;
    if (this.resyncRequests?.interfacesChanged()) this._reconcilePending = true;
  }

  async requestWriteResync(interfaceId?: string, manual = true): Promise<ConnectWriteResyncResult> {
    if (!this.writeResyncAvailable) throw new Error('CONNECT write reconciliation is unavailable.');
    const generation = this.resyncGeneration;
    const run = this.resyncSequence.then(() => {
      if (generation !== this.resyncGeneration) throw new Error('CONNECT connection or document lease changed.');
      return this.performWriteResync(interfaceId, manual);
    });
    this.resyncSequence = run.then(() => {}, () => {});
    return run;
  }

  private async performWriteResync(interfaceId?: string, manual = true): Promise<ConnectWriteResyncResult> {
    const discoveryVersion = this.writeDiscoveryVersion;
    return this.writeRuntime!.performWriteResync({
      available: () => this.writeResyncAvailable,
      generation: () => this.resyncGeneration,
      exchange: request => this.resyncRequests!.exchange(request),
      levels: () => this.collectOutgoingLevels(),
      complete: () => this.writeReconcileReady && discoveryVersion === this.writeDiscoveryVersion,
      send: signals => {
        this.rememberSent(signals.values);
        this._port?.postMessage({ type: 'resync_request', request: signals.request });
      },
    }, interfaceId, manual);
  }

  protected override reconcileOutgoing(reason: string): void | Promise<void> {
    if (!this.modelValuesAllowed) { this._reconcilePending = true; return; }
    if (!this.writeReconcile) { super.reconcileOutgoing(reason); return; }
    return this.resyncRequests!.automatic({
      generation: () => this.resyncGeneration,
      request: () => this.requestWriteResync(undefined, false),
      ready: () => this.writeReconcileReady,
      setPending: pending => { this._reconcilePending = pending; },
    });
  }

  private cancelResyncRequests(resetCapability = true): void {
    this.resyncGeneration++;
    if (resetCapability) this.writeReconcile = false;
    this.resyncRequests?.cancel();
    this._reconcilePending = true;
  }
  onDocumentLeaseCapability: (() => void) | null = null;
  private documentLeaseManaged = false;
  private modelValuesAllowed = true;
  private modelValuesReadable = true;
  private modelLeaseId: string | null = null;
  private leaseSocketOpen = false;
  private transportCloseError: Error | null = null;
  private leaseRequests = new Map<string, { resolve: (result: ConnectLeaseResult) => void; timer: ReturnType<typeof setTimeout> }>();
  private seatRequests = new Map<string, { resolve: (result: ConnectWriteSeatResult) => void; timer: ReturnType<typeof setTimeout> }>();
  private seatTransport: SeatTransport = request => new Promise((resolve, reject) => {
    const requestId = randomUuid();
    const timer = setTimeout(() => { this.seatRequests.delete(requestId); reject(new Error('CONNECT write seat request timed out.')); }, 10_000);
    this.seatRequests.set(requestId, { resolve, timer });
    this._port?.postMessage({ type: 'seat_request', request: { ...request, requestId } });
  });
  private closeSeatTransport(): void {
    connectSeatSocketClosed(this.seatTransport);
    for (const [requestId, pending] of this.seatRequests) {
      clearTimeout(pending.timer);
      pending.resolve({ type: 'write_seat_takeover_result', requestId, ok: false, reason: 'socket-closed' });
    }
    this.seatRequests.clear();
  }
  private discoveryGate: Array<() => void> = [];
  private leaseTransport: LeaseTransport = request => new Promise((resolve, reject) => {
    const requestId = randomUuid();
    const timer = setTimeout(() => { this.leaseRequests.delete(requestId); reject(new Error('CONNECT lease request timed out.')); }, 10_000);
    this.leaseRequests.set(requestId, { resolve, timer });
    this._port?.postMessage({ type: 'lease_request', request: { ...request, requestId } });
  });

  // The worker matches readers against the running configuration, including null for a host.
  private postModelGate(): void {
    const lease = getConnectLease();
    this._port?.postMessage({ type: 'model_gate', allowed: this.modelValuesAllowed, read: this.modelValuesReadable,
      leaseId: this.modelLeaseId, ...(this.documentLeaseManaged
        ? { document: lease.refusal ? lease.webDocument : lease.document } : {}) });
  }

  /** The socket remains available for lease messages while model reads and writes are blocked. */
  setDocumentLeaseGate(managed: boolean, allowed: boolean, leaseId: string | null, readable = allowed): void {
    if (isFollowerModeActive()) { managed = true; allowed = false; readable = true; }
    const becameManaged = managed && !this.documentLeaseManaged;
    this.documentLeaseManaged = managed;
    if (becameManaged && this.leaseSocketOpen) connectLeaseSocketOpened(this.leaseTransport);
    const changed = this.modelValuesAllowed !== allowed || this.modelValuesReadable !== readable || this.modelLeaseId !== leaseId;
    this.modelValuesAllowed = allowed;
    this.modelValuesReadable = readable;
    this.modelLeaseId = leaseId;
    if (!changed) return;
    this.signalChain?.stop('document changed');
    // Gate the worker before callbacks, rediscovery or reconciliation can process more data.
    this.postModelGate();
    this.resetFeedbackWait();
    this.invalidateWriteDiscovery();
    this.cancelResyncRequests(false);
    this.pendingIncoming.clear();
    this.writeRuntime?.reportConnectWriteDrop(this.dirtyOutgoing.size, 'gate');
    this.dirtyOutgoing.clear();
    if (readable) {
      const discoveryWaiting = this.discoveryGate.length > 0;
      this.discoveryGate.splice(0).forEach(fn => fn());
      if (this.isConnected && !discoveryWaiting) this.requestRediscovery('catalog');
    }
  }

  override onFixedUpdatePre(dt: number): void { if (this.modelValuesReadable) super.onFixedUpdatePre(dt); }
  override onFixedUpdatePost(dt: number): void {
    // The base POST also completes initial sync and local replay. Keep it running for readers;
    // sendSignals/sendInitValues/reconcileOutgoing enforce outbound admission below.
    if (this.modelValuesReadable) super.onFixedUpdatePost(dt);
  }
  private readonly readerLevels = new Map<string, SignalValue>();
  protected override collectOutgoingLevels(storeBacked?: Set<string>): Map<string, SignalValue> {
    // A reader must not protect its local PLC-input levels from the controller snapshot.
    return this.modelValuesAllowed ? super.collectOutgoingLevels(storeBacked) : this.readerLevels;
  }
  readonly id: string = 'websocket-realtime';
  readonly protocolName: string = 'WebSocket Realtime';
  // CONNECT adds signals at runtime (new interface, PLC auto-map → Apply) and only
  // broadcasts their values — re-read the list so viewer writes reach them too.
  protected override rediscoverOnUnknownSignal = true;
  /** import_answer lists the gateway's whole catalog. */
  protected override readonly discoveryIsCatalog = true;

  private _port: TransportPort | null = null;
  private _openResolve: (() => void) | null = null;
  private _openReject: ((err: Error) => void) | null = null;
  private _connectTimeout: ReturnType<typeof setTimeout> | null = null;

  private _importResolve: ((signals: SignalDescriptor[]) => void) | null = null;
  private _importReject: ((err: Error) => void) | null = null;
  private _importTimeout: ReturnType<typeof setTimeout> | null = null;

  // Target of the current connection, for the same-origin check on `model_changed`.
  // Read back from the URL that was actually built, not from the settings: a
  // subclass may rewrite scheme, host and port (CtrlXInterface pins 443 / 8080),
  // and comparing the settings against the page origin would then be comparing
  // against an address nothing ever connected to.
  private _wsScheme = 'ws';
  private _wsHost = '';
  private _wsPort = 0;

  // Cookie-preferred auth (plan-366 Phase 3). `_usedCookieAuth` describes the
  // attempt in flight, `_cookieAuthFailed` is the latch that puts the query key
  // back for good once a cookie-only handshake did not come up.
  private _usedCookieAuth = false;
  private _cookieAuthFailed = false;

  private _visibilityHandler: (() => void) | null = null;
  /** Foreground recovery belongs to a session that opened and was not deliberately disconnected. */
  private _recoveryEligible = false;
  /** Keep queued native closes eligible until every foreground health check is acknowledged. */
  private _pendingVisibilityChecks = 0;
  /** The URL of the attempt in flight — becomes `connectedEndpoint` on open (plan-498). */
  private _pendingEndpoint: string | null = null;
  private _performanceUnsub: (() => void) | null = null;
  private _chainUnsub: (() => void) | null = null;

  // ── Protocol Implementation ──

  protected async doConnect(settings: InterfaceSettings): Promise<void> {
    this._pendingVisibilityChecks = 0;
    if (this.connectAttempt) this.doDisconnect();
    // Load before opening a socket: no snapshot or handshake can outrun its handlers.
    const attempt = this.connectAttempt = this.captureConnectionAttempt();
    if (!this.writeRuntime) {
      const runtime = await attempt.race(import('./write-reconcile'));
      attempt.assertOwned();
      this.writeRuntime = runtime;
    }
    attempt.assertOwned();
    this.resyncRequests ??= new this.writeRuntime.WriteResyncRequests(request => this._port?.postMessage({ type: 'resync_request', request }));
    this.transportCloseError = null;
    const scheme = settings.wsUseSSL ? 'wss' : 'ws';
    const path = settings.wsPath.startsWith('/') ? settings.wsPath : '/' + settings.wsPath;
    const url = this.buildUrl(scheme, settings.wsAddress, settings.wsPort, path, settings);
    const target = parseWsTarget(url, scheme, settings.wsAddress, settings.wsPort);
    this._wsScheme = target.scheme;
    this._wsHost = target.host;
    this._wsPort = target.port;
    // A configured token that is NOT in the URL means this attempt rides on the
    // session cookie — which is what a failure below has to fall back from.
    this._usedCookieAuth = !!settings.wsAuthToken && !url.includes('apikey=');
    this._pendingEndpoint = url;
    this.setConnectedEndpoint(null);

    const transportSettings: TransportConnectSettings = {
      url,
      host: settings.wsAddress,
      port: settings.wsPort,
      // Reconnect is owned by the base class — the worker must not run a second
      // reconnect engine, or two workers would race.
      autoReconnect: false,
      foregroundRecovery: 'facade',
      leadingEdge: this.writeRuntime.connectLeadingEdge(),
      flushIntervalMs: this._flushIntervalMs,
    };

    await new Promise<void>((resolve, reject) => {
      this._openResolve = resolve;
      this._openReject = reject;

      try {
        this._port = this.createPort();
      } catch (err) {
        this._openResolve = null;
        this._openReject = null;
        reject(new Error(`Failed to start signal transport: ${err}`));
        return;
      }

      const port = this._port;
      const ownsPort = () => attempt.owns(() => this._port === port);
      this.clockTicks?.disable();
      this.clockTicks = this.writeRuntime!.attachClockTicks(port, msg => {
        if (ownsPort()) this.handleTransportMessage(msg);
      });
      this.postModelGate();

      this._connectTimeout = setTimeout(() => {
        if (!ownsPort() || !this._openReject) return;
        this._connectTimeout = null;
        const rej = this._openReject;
        this._openResolve = null;
        this._openReject = null;
        this.teardownPort();
        this.noteConnectFailed();
        rej?.(new Error(`Connection to ${url} timed out (5s)`));
      }, 5000);

      port.postMessage({ type: 'connect', settings: transportSettings });
      if (this.connectOwned) this._chainUnsub = this.writeRuntime!.watchSignalChain(
        hooks => { if (ownsPort()) this.signalChain = hooks; }, msg => { if (ownsPort()) port.postMessage(msg); });
      this._performanceUnsub?.();
      this._performanceUnsub = this.writeRuntime!.watchTransportPerformance(
        msg => { if (ownsPort()) port.postMessage(msg); }, transportSettings.leadingEdge === true);
    });

    attempt.assertOwned();
    if (this.documentLeaseManaged && !this.modelValuesReadable) {
      await new Promise<void>(resolve => this.discoveryGate.push(resolve));
    }
    attempt.assertOwned();
    if (this.transportCloseError) throw this.transportCloseError;

    // A managed connection also waits for permission to apply this model's values.
  }

  protected doDisconnect(): void {
    this._pendingVisibilityChecks = 0;
    (this.connectAttempt ??= this.captureConnectionAttempt()).cancel();
    this.cancelResyncRequests();
    this.leaseSocketOpen = false;
    this.closeSeatTransport();
    this.transportCloseError = new Error(CONNECTION_CANCELLED);
    if (this.documentLeaseManaged) connectLeaseSocketClosed(this.leaseTransport);
    for (const [requestId, pending] of this.leaseRequests) {
      clearTimeout(pending.timer);
      pending.resolve({ type: 'lease_result', requestId, ok: false, reason: 'socket-closed' });
    }
    this.leaseRequests.clear();
    this.discoveryGate.splice(0).forEach(fn => fn());
    if (this._connectTimeout) {
      clearTimeout(this._connectTimeout);
      this._connectTimeout = null;
    }
    this.clearImportPromise();
    const reject = this._openReject;
    this._openResolve = null;
    this._openReject = null;
    reject?.(new Error(CONNECTION_CANCELLED));
    this.teardownPort();
  }

  override disconnect(): void {
    this._recoveryEligible = false;
    this._pendingVisibilityChecks = 0;
    this.removeVisibilityHandler();
    this.writeRuntime?.reportConnectWriteDrop(this.dirtyOutgoing.size, 'socket');
    super.disconnect();
  }

  protected async doDiscoverSignals(): Promise<SignalDescriptor[]> {
    if (this.documentLeaseManaged && !this.modelValuesReadable) {
      await new Promise<void>(resolve => this.discoveryGate.push(resolve));
      if (!this.modelValuesReadable) return [];
    }
    return new Promise<SignalDescriptor[]>((resolve, reject) => {
      this._importResolve = resolve;
      this._importReject = reject;

      // Timeout for discovery — null out _importReject first so clearImportPromise
      // doesn't reject with 'Discovery cancelled' before our explicit timeout error
      this._importTimeout = setTimeout(() => {
        this._importReject = null;
        this.clearImportPromise();
        reject(new Error('Signal discovery timed out (10s)'));
      }, 10_000);

      this._port?.postMessage({ type: 'discover' });
    });
  }

  protected sendSignals(signals: Record<string, SignalValue>): void {
    if (isFollowerModeActive()) return;
    if (!this._port || !this.modelValuesAllowed) {
      this.writeRuntime?.reportConnectWriteDrop(Object.keys(signals).length, this.modelValuesAllowed ? 'socket' : 'gate');
      this._reconcilePending = true;
      return;
    }
    if (this.signalChain) this.signalChain.outgoing(signals);
    else this._port.postMessage({ type: 'outgoing', signals });
  }

  /** plan-563 F7: `init_values` — CONNECT takes each value only while the input is still unset. */
  protected override sendInitValues(signals: Record<string, SignalValue>): void {
    if (isFollowerModeActive()) return;
    if (!this._port || !this.modelValuesAllowed) {
      this.writeRuntime?.reportConnectWriteDrop(Object.keys(signals).length, this.modelValuesAllowed ? 'socket' : 'gate');
      this._reconcilePending = true;
      return;
    }
    this._port.postMessage({ type: 'init_values', signals });
  }

  // ── Transport (worker) message handling ──

  private handleTransportMessage(msg: TransportOutboundMessage): void {
    if ('reason' in msg && ['write_refused', 'lease_result', 'write_seat_takeover_result', 'resync_result'].includes(msg.type)) {
      const riskMessage = connectRiskMessage(msg.reason, this.lastConnectionSettings?.wsPort);
      if (riskMessage) {
        noteConnectRiskRefusal(msg.reason!, riskMessage);
        this.onProtocolError(riskMessage);
      }
    }
    switch (msg.type) {
      case 'viewer_reload':
        // plan-2558: tray "Reload window" of the CONNECT that owns this page's realtime stream (connect plugin).
        // A user-configured realtime interface (Unity, a custom bridge) can never reload the page. Page
        // navigation only - no signal write, no replay, no ownership change; beforeunload guards decide.
        if (this.connectOwned) reloadViewer();
        break;
      case 'chain_sent': this.writeRuntime?.recordSignalChainSample(msg.stamp); break;
      case 'write_reconcile_capability': this.writeReconcile = true; break;
      case 'write_seat_capability':
        if (this.connectOwned) { setConnectSeatTransport(this.seatTransport); configureConnectWriteSeat(); }
        break;
      case 'connect_document':
        if (this.connectOwned && !staleConnectSeatMessage(msg)) {
          const lease = getConnectLease();
          if (this.documentLeaseManaged && !lease.leaseId && !sameConnectDocument(lease.webDocument, msg.webDocument)) {
            this.setDocumentLeaseGate(true, false, null, false);
          }
          announceConnectDocument(msg.webDocument);
          if (this.documentLeaseManaged && !getConnectLease().leaseId) {
            const seat = getConnectWriteSeat();
            const seatElsewhere = seat.supported && !seat.mine
              && (seat.failClosed || (!!seat.holder && seat.holder !== 'host'));
            this.setDocumentLeaseGate(true, connectModelValuesAllowed() && !seatElsewhere, null, connectModelValuesReadable());
          }
        }
        break;
      case 'write_seat':
        if (staleConnectSeatMessage(msg)) break;
        if (this.connectOwned) {
          setConnectSeatTransport(this.seatTransport);
          updateConnectWriteSeat(msg);
          if (!getConnectWriteSeat().mine) revokeConnectDocumentLease();
        }
        break;
      case 'write_seat_takeover_result': {
        const pending = this.seatRequests.get(msg.requestId);
        if (pending) { clearTimeout(pending.timer); this.seatRequests.delete(msg.requestId); pending.resolve(msg); }
        break;
      }
      case 'write_refused':
        if (staleConnectSeatMessage(msg)) break;
        if (this.connectOwned && msg.reason === 'lease') {
          noteConnectLeaseHolder(msg.holder, msg.since);
          // Without write seats CONNECT does not tell a displaced owner; its next refused write does.
          if (getConnectLease().leaseId) revokeConnectDocumentLease();
        }
        if (this.connectOwned && msg.reason === 'seat') { refuseConnectWriteSeat(msg); revokeConnectDocumentLease(); }
        this.writeRuntime?.reportConnectWriteDrop(msg.count, 'gate'); this._reconcilePending = true; break;
      case 'send_dropped': this.writeRuntime?.reportConnectWriteDrop(msg.count, msg.cause); this._reconcilePending = true; break;
      case 'resync_ready':
      case 'resync_result': {
        this.resyncRequests?.deliver(msg);
        break;
      }
      case 'document_lease_capability':
        this.onDocumentLeaseCapability?.();
        break;
      case 'lease_result': {
        const pending = this.leaseRequests.get(msg.requestId);
        if (pending && this.connectOwned && !msg.ok && (msg.reason === 'seat'
          || (msg.reason === 'held-by-other' && getConnectWriteSeat().supported && !getConnectWriteSeat().mine))) {
          refuseConnectWriteSeat({ ...msg, reason: 'seat' });
        }
        if (pending) { clearTimeout(pending.timer); this.leaseRequests.delete(msg.requestId); pending.resolve(msg); }
        break;
      }
      case 'open':
        this.onTransportOpen();
        break;

      case 'closed':
        this.onTransportClosed(msg.reason);
        // A worker health-check response can arrive after the visibility handler returned.
        // Native closes already queued before the check belong to the same recovery window.
        if (this._pendingVisibilityChecks > 0) this.recoverInForeground();
        break;

      case 'visible_checked':
        this._pendingVisibilityChecks = Math.max(0, this._pendingVisibilityChecks - 1);
        break;

      case 'error':
        // Transport-level error — surfaced only if we're still connecting;
        // otherwise the following `closed` drives reconnect via the base class.
        this.onProtocolError(msg.error);
        if (this._openReject) {
          this.onTransportClosed(msg.error);
          this.teardownPort();
        }
        break;

      case 'delta':
        // The worker stamps even untagged gateway values with its current lease before posting.
        if (!this.modelValuesReadable || (this.modelLeaseId && msg.leaseId !== this.modelLeaseId)) break;
        if (this.signalChain) this.signalChain.delta(msg.chain);
        // Already coalesced by the worker — feed the existing buffer/flush path.
        if (Object.keys(msg.signals).length > 0) {
          // plan-2359 stamps the announced pair in the worker before coalescing.
          // The plan-465 development hook still measures main-thread arrival only.
          if (import.meta.env.DEV) {
            const stamp = (globalThis as {
              __rvDeltaArrival?: (signals: Record<string, SignalValue>, tRecvMs: number) => void;
            }).__rvDeltaArrival;
            if (stamp) stamp(msg.signals, performance.now());
          }
          this.bufferIncoming(msg.signals);
        }
        break;

      case 'import_answer':
        if (!this.modelValuesReadable) {
          // A handshake can announce leases after discovery started. Complete that old request
          // without values; opening the gate schedules discovery against the acquired lease.
          this.handleImportAnswer({}, {});
          break;
        }
        this.handleImportAnswer(msg.signals, msg.signalTypes, msg.uninitialized);
        break;

      case 'import_error':
        this.handleImportError(msg.error);
        break;

      case 'catalog_changed':
        // plan-563 F6/F8: the gateway's list changed (an interface apply added inputs that move
        // no value). The shared discovery scheduler re-reads it and offers model values.
        this.requestRediscovery('catalog');
        break;

      case 'model_changed':
        this.handleModelChanged(msg.host, msg.port, {
          ...(msg.model !== undefined ? { model: msg.model } : {}),
          ...(msg.url !== undefined ? { url: msg.url } : {}),
          ...(msg.revision !== undefined ? { revision: msg.revision } : {}),
        });
        break;
    }
  }

  private onTransportOpen(): void {
    this._recoveryEligible = true;
    if (this.connectOwned && this.viewer) this.writeRuntime!.setConnectWriteResyncTransport(this.viewer, this);
    this.leaseSocketOpen = true;
    if (this.connectOwned) setConnectSeatTransport(this.seatTransport);
    if (this.documentLeaseManaged) connectLeaseSocketOpened(this.leaseTransport);
    if (this._connectTimeout) {
      clearTimeout(this._connectTimeout);
      this._connectTimeout = null;
    }
    const resolve = this._openResolve;
    this._openResolve = null;
    this._openReject = null;
    // plan-498: the target this socket really reached, not the settings.
    this.setConnectedEndpoint(this._pendingEndpoint);
    this.installVisibilityHandler();
    resolve?.();
  }

  private onTransportClosed(reason: string): void {
    this._chainUnsub?.(); this._chainUnsub = null;
    this.cancelResyncRequests();
    this.leaseSocketOpen = false;
    this.closeSeatTransport();
    this.transportCloseError = new Error(reason);
    this.discoveryGate.splice(0).forEach(fn => fn());
    for (const [requestId, pending] of this.leaseRequests) {
      clearTimeout(pending.timer);
      pending.resolve({ type: 'lease_result', requestId, ok: false, reason: 'socket-closed' });
    }
    this.leaseRequests.clear();
    if (this.documentLeaseManaged) {
      connectLeaseSocketClosed(this.leaseTransport);
      this.setDocumentLeaseGate(true, false, null);
    }
    // If we were still waiting on the initial open, reject that promise so the
    // base class treats it as a failed connect (and schedules a reconnect).
    if (this._openReject) {
      if (this._connectTimeout) {
        clearTimeout(this._connectTimeout);
        this._connectTimeout = null;
      }
      const rej = this._openReject;
      this._openResolve = null;
      this._openReject = null;
      // A handshake CONNECT refused (401) closes without ever opening — that is
      // exactly the shape an expired session cookie produces, so the next
      // attempt carries the query key again.
      this.noteConnectFailed();
      rej(new Error(reason));
      return;
    }
    // Established connection dropped — let the base class reconnect.
    if (this.isConnected) {
      this.onConnectionLost(reason);
    }
  }

  // ── Message payload handling ──

  private handleImportAnswer(
    values: Record<string, unknown>,
    types: Record<string, string>,
    uninitialized?: string[],
  ): void {
    if (!this._importResolve) return;

    // plan-563 F5: names CONNECT has never received a value for. Their entry in `values` is only
    // the type default — kept for discovery, flagged so the base class offers the model value.
    const unset = new Set(uninitialized ?? []);
    const signals: SignalDescriptor[] = [];

    for (const name in values) {
      // Default unknown-typed signals to a PLC output (PLC writes, viewer reads = display-only).
      const plcType = types[name] ?? 'PLCOutputFloat';
      const { type, direction } = parseSignalType(plcType);
      const rawValue = values[name];

      let initialValue: SignalValue;
      if (typeof rawValue === 'boolean') {
        initialValue = rawValue;
      } else if (typeof rawValue === 'number') {
        initialValue = rawValue;
      } else if (typeof rawValue === 'string' && type === 'text') {
        initialValue = clampText(rawValue, SIGNAL_TEXT_HARD_LIMIT).value;
      } else {
        initialValue = defaultValueForType(type);
      }

      signals.push(unset.has(name)
        ? { name, type, direction, initialValue, uninitialized: true }
        : { name, type, direction, initialValue });
    }

    this._port?.postMessage({ type: 'settings', textNames: signals.filter(s => s.type === 'text').map(s => s.name) });

    // Resolve the discovery promise — null out reject first to prevent
    // clearImportPromise from rejecting a successfully resolved discovery
    const resolve = this._importResolve;
    this._importReject = null;
    this.clearImportPromise();
    resolve(signals);
    // (The worker sends the `subscribe` message itself after import_answer.)
  }

  private handleImportError(error: string): void {
    if (!this._importReject) return;
    const reject = this._importReject;
    this._importResolve = null;
    this.clearImportPromise();
    reject(new Error(error));
  }

  /**
   * Report a model the serving gateway just published (plan-365 Phase 3).
   *
   * This used to reload the whole page, which threw away the camera, the mode
   * and any unsaved work — and did so no matter which model had been published.
   * The transport now only says *what* changed; a single viewer-side coordinator
   * decides whether anything happens at all, and deduplicates the same
   * announcement arriving over the two-or-three sockets a page can hold.
   *
   * The origin check stays, because a foreign gateway has no business steering
   * this page's model. It uses `isSameOriginWsTarget`, which compares scheme,
   * host and port including the implicit ones — the previous inline comparison
   * looked at `location.port`, which is empty on HTTPS/443, and never at the
   * scheme at all.
   */
  private handleModelChanged(_host: number | string, _port: number, payload?: {
    model?: string;
    url?: string;
    revision?: string;
  }): void {
    if (!isSameOriginWsTarget(this._wsScheme, this._wsHost, this._wsPort)) return;
    emitModelChanged({
      ...(payload?.model !== undefined ? { name: payload.model } : {}),
      ...(payload?.url !== undefined ? { url: payload.url } : {}),
      ...(payload?.revision !== undefined ? { revision: payload.revision } : {}),
      source: this.id,
    });
  }

  // ── Resync on visibilitychange (F10) ──

  private installVisibilityHandler(): void {
    if (typeof document === 'undefined' || this._visibilityHandler) return;
    this._visibilityHandler = () => {
      if (document.hidden || !this._recoveryEligible || this.connectionState === 'connecting') return;
      if (this.isConnected) {
        // Nudge the worker to verify the socket and reconnect if it is dead —
        // don't wait for the TCP timeout. CONNECT re-sends a full snapshot.
        // The worker only reports a dead socket; this facade owns the reconnect lifecycle.
        this._pendingVisibilityChecks++;
        this._port?.postMessage({ type: 'visible' });
      }
      this.recoverInForeground();
    };
    document.addEventListener('visibilitychange', this._visibilityHandler);
  }

  private recoverInForeground(): void {
    if (typeof document === 'undefined' || document.hidden || !this._recoveryEligible) return;
    if ((this.connectionState === 'disconnected' || this.connectionState === 'error') && this.lastConnectionSettings) {
      // connect() cancels the base retry timer and owns discovery and initial sync.
      void this.connect(this.lastConnectionSettings).catch(() => {});
    }
  }

  private removeVisibilityHandler(): void {
    if (typeof document === 'undefined' || !this._visibilityHandler) return;
    document.removeEventListener('visibilitychange', this._visibilityHandler);
    this._visibilityHandler = null;
  }

  // ── Port / worker management ──

  /**
   * Create the transport port. Uses a real Web Worker when available; falls
   * back to an in-thread SignalTransport (same protocol) when Workers are not
   * available (SSR, restricted CSP, unit tests). Overridable in tests.
   */
  protected createPort(): TransportPort {
    if (typeof Worker !== 'undefined') {
      try {
        return this.createWorkerPort();
      } catch {
        // Fall through to the in-thread fallback below.
      }
    }
    return this.createInlinePort();
  }

  /** Real Web Worker port. */
  private createWorkerPort(): TransportPort {
    const worker = new Worker(
      new URL('./signal-transport.worker.ts', import.meta.url),
      { type: 'module' },
    );
    let handler: ((msg: TransportOutboundMessage) => void) | null = null;
    worker.onmessage = (ev: MessageEvent) => handler?.(ev.data as TransportOutboundMessage);
    return {
      postMessage: (msg) => worker.postMessage(msg),
      terminate: () => {
        worker.onmessage = null;
        worker.terminate();
      },
      onMessage: (cb) => { handler = cb; },
    };
  }

  /** In-thread fallback port — a SignalTransport driven on the main thread. */
  private createInlinePort(): TransportPort {
    return this.writeRuntime!.createInlinePort();
  }

  private _flushIntervalMs: number | undefined;

  setFlushIntervalMs(ms: number): void {
    if (ms === this._flushIntervalMs) return;
    this._flushIntervalMs = ms;
    this._port?.postMessage({ type: 'settings', flushIntervalMs: ms });
  }

  private teardownPort(): void {
    const port = this._port;
    this._port = null;
    this.clockTicks?.disable(); this.clockTicks = null;
    this._chainUnsub?.(); this._chainUnsub = null;
    this.signalChain = null;
    this._performanceUnsub?.();
    this._performanceUnsub = null;
    if (port) {
      try {
        port.postMessage({ type: 'disconnect' });
      } catch {
        /* ignore */
      }
      try {
        port.terminate();
      } catch {
        /* ignore */
      }
    }
  }

  // ── Helpers ──

  /**
   * Build the WebSocket URL. Override in subclasses for custom URL schemes.
   * When an auth token is configured it is appended as `?apikey=` — matching
   * the CONNECT `/ws` auth gate (Plan 235, Phase A0).
   *
   * Since plan-366 the key is **left out for a same-origin target**: CONNECT
   * hands the browser an httpOnly session cookie when the gateway is opened
   * once with `?apikey=`, and that cookie travels with the handshake by itself.
   * Keeping a credential in a URL that lands in every proxy and server log is
   * worth avoiding where something else already proves the request.
   *
   * The query key is **not** removed, only skipped: cross-origin it is the sole
   * workable proof (a browser cannot set headers on a handshake and a
   * `SameSite=Strict` cookie is not sent cross-site), and same-origin it comes
   * back the moment a cookie-only attempt fails — an expired cookie must not
   * strand a running HMI.
   */
  protected buildUrl(
    scheme: string,
    address: string,
    port: number,
    path: string,
    settings: InterfaceSettings,
  ): string {
    let base = `${scheme}://${address}:${port}${path}`;
    // plan-2335: the viewer-service tab binds its /ws (document lease) to the attested session.
    if (viewerService.sessionId) base += `${base.includes('?') ? '&' : '?'}serviceSession=${encodeURIComponent(viewerService.sessionId)}`;
    if (!settings.wsAuthToken) return base;
    if (!this._cookieAuthFailed && isSameOriginWsTarget(scheme, address, port)) return base;
    const sep = base.includes('?') ? '&' : '?';
    return `${base}${sep}apikey=${encodeURIComponent(settings.wsAuthToken)}`;
  }

  /**
   * Remember that a connection attempt which relied on the session cookie did
   * not come up, so every later attempt carries the query key again. Not reset
   * on success: once the cookie has been shown to be insufficient, the key is
   * the cheaper certainty for the rest of the session.
   */
  private noteConnectFailed(): void {
    if (this._usedCookieAuth) this._cookieAuthFailed = true;
  }

  private clearImportPromise(): void {
    if (this._importTimeout) {
      clearTimeout(this._importTimeout);
      this._importTimeout = null;
    }
    // Reject any pending discovery promise before clearing.
    if (this._importReject) {
      this._importReject(new Error('Discovery cancelled'));
    }
    this._importResolve = null;
    this._importReject = null;
  }
}
