// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * Protocol base: buffer PLC input in pendingIncoming, flush before fixed-update
 * physics (max 60 Hz), and send dirtyOutgoing after it. Subclasses implement
 * doConnect(), doDisconnect() and sendSignals() for their protocol.
 */

import { bootSkips } from '../core/engine/rv-follower-flag';
import { isUsageLocked, whenUsageGranted } from '../core/hmi/usage-gate';
import type { RVViewerPlugin } from '../core/rv-plugin';
import type { RVViewer } from '../core/rv-viewer';
import type { LoadResult } from '../core/engine/rv-scene-loader';
import {
  createSignalWriter,
  IFACE_PATH_PREFIX,
  type SignalStore,
  type SignalWriter,
} from '../core/engine/rv-signal-store';
import type { InterfaceSettings } from './interface-settings-store';
import { debug } from '../core/engine/rv-debug';
import { reconnectDelay } from './reconnect-policy';
import { ConnectAttempt } from './connect-attempt';
import { slotsForChannel, type SignalChannelId } from '../core/engine/rv-slot-authority';
import { setPlacementInterfaceSignals } from '../core/engine/rv-signal-placement-problems';
import { isReleased } from '../core/rv-release-gate';

// ── Public Types ─────────────────────────────────────────────────────────

/**
 * Signal direction from the PLC's perspective (same nomenclature as Unity/realvirtual):
 *   'input'  = a PLC input  → the PLC reads it  → the viewer WRITES it (sent to PLC).
 *   'output' = a PLC output → the PLC writes it → the viewer READS it (display only).
 */
export type SignalDirection = 'input' | 'output';

/** Signal type matching Unity PLC signal types. */
export type SignalType = 'bool' | 'int' | 'float' | 'text';

/** Value carried by any PLC signal. */
import type { SignalValue } from '../core/engine/rv-signal-value';
export type { SignalValue };

/** Describes a single discovered signal. */
export interface SignalDescriptor {
  /** Signal name (key in SignalStore). */
  name: string;
  /** Data type. */
  type: SignalType;
  /** Direction (PLC perspective): 'input' = PLC reads it (viewer writes/sends), 'output' = PLC writes it (viewer reads). */
  direction: SignalDirection;
  /** Initial value at discovery time. */
  initialValue: SignalValue;
  /** Optional protocol sub-source; part of provider identity (for example an MQTT topic). */
  topic?: string;
  /**
   * plan-563: the remote has never received a real value for this PLC input — `initialValue` is
   * only its type default. The interface offers the model value instead (`sendInitValues`).
   */
  uninitialized?: boolean;
}

/** Convert a discovered signal descriptor to the canonical SignalStore PLC type. */
export function plcTypeForSignalDescriptor(signal: Pick<SignalDescriptor, 'type' | 'direction'>): string {
  const direction = signal.direction === 'input' ? 'PLCInput' : 'PLCOutput';
  const primitive = signal.type === 'bool' ? 'Bool' : signal.type === 'int' ? 'Int' : signal.type === 'text' ? 'Text' : 'Float';
  return `${direction}${primitive}`;
}

/** Connection state of an interface. */
export type InterfaceConnectionState = 'disconnected' | 'connecting' | 'connected' | 'error';

/** Event payload emitted on state changes. */
export interface InterfaceStateChange {
  interfaceId: string;
  state: InterfaceConnectionState;
  error?: string;
}

// ── Abstract Base Class ──────────────────────────────────────────────────

export abstract class BaseIndustrialInterface implements RVViewerPlugin {
  /** Unique plugin ID (e.g. 'websocket-realtime', 'mqtt'). */
  abstract readonly id: string;

  /** Human-readable protocol name for UI display. */
  abstract readonly protocolName: string;

  /** Sort order — interface plugins run early to provide signal values before drive physics. */
  readonly order = 10;

  // ── State ──

  protected viewer: RVViewer | null = null;
  /** plan-539 F15: true while this interface is registered with the viewer's Simulation / PLC mode. */
  private _holdsConnectionMode = false;
  /**
   * Last value this interface received per signal — also while the user holds Simulation and
   * the value is dropped, and across a model reload (the remote's state does not change with
   * the model). Remotes send changes only, so when the model returns to PLC these are the
   * controller's current levels; the model outputs among them are applied again (field report
   * 2026-11-20: a static output stayed on the virtual PLC's start value after SIM → PLC).
   */
  private readonly _lastIncoming = new Map<string, SignalValue>();
  /** Whether the model was in PLC mode and not held in Simulation at the last mode change. */
  private _plcOpen = false;
  private _offConnectionMode: (() => void) | null = null;
  /** True while onFixedUpdatePre hands a batch to the connection mode (its own takeover). */
  private _committingTakeover = false;
  protected signalStore: SignalStore | null = null;
  protected signalWriter: SignalWriter | null = null;
  private _connectionState: InterfaceConnectionState = 'disconnected';
  private _discoveredSignals: SignalDescriptor[] = [];
  private _reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private _reconnectAttempt = 0;
  private _settings: InterfaceSettings | null = null;
  protected get lastConnectionSettings(): InterfaceSettings | null { return this._settings; }
  private _outgoingSubscriptions: (() => void)[] = [];
  /** Unsubscribe handle of {@link subscribeToCatalog} (plan-589). */
  private _catalogUnsub: (() => void) | null = null;
  /** Unsubscribe handle of the rename-end listener (plan-590). */
  private _renameEndUnsub: (() => void) | null = null;
  /**
   * A discovery answer that arrived while a signal rename was open (plan-590
   * Rename-/Sync-Vertrag (c)): applied only after `endRename`, so the gateway's
   * new name never races the viewer store's own rename.
   */
  private _deferredDiscovery: SignalDescriptor[] | null = null;
  /**
   * The next applied discovery is the first of a connection: it seeds the model PLC input levels
   * (see seedModelInputLevels). A later re-discovery — a catalog change, the deferred answer after a
   * rename — never seeds again: the seed is an initial value, a value the remote sends afterwards
   * for a name without a known level wins (plan-590 rename contract, live overrides local).
   */
  private _seedOnDiscovery = false;
  private _providerProvenanceEnabled = true;
  /** The target the current connection ACTUALLY reached (plan-498) — see {@link connectedEndpoint}. */
  private _connectedEndpoint: URL | null = null;

  // ── Initial-sync marker (plan-427 F2) ──
  //
  // `setConnectionState('connected')` fires BEFORE discovery, and the values
  // discovery brings in land in `pendingIncoming` — the SignalStore only sees
  // them at the next flush. The moment a re-apply of signal LEVELS onto
  // components is safe is therefore "first incoming snapshot committed", not
  // "connected". This flag marks the window between the two.
  private _awaitingInitialSync = false;
  private _initialReconcileInFlight = false;
  private _initialReconcilePending = false;
  /** Keep snapshot edges suppressed through the binding relay's PRE-stage flush. */
  private _initialSyncCommitPending = false;
  /** Covers a silent PLC that sends nothing at all after connecting. */
  private _initialSyncTimer: ReturnType<typeof setTimeout> | null = null;
  /** How long to wait for a first message before declaring the store in sync. */
  private static readonly INITIAL_SYNC_TIMEOUT_MS = 2000;

  // ── Incoming buffer (WS callback → Map → flush in onFixedUpdatePre) ──

  /**
   * Buffer for incoming signal updates received from the protocol callback.
   * Written asynchronously from WebSocket/MQTT onMessage handlers.
   * Flushed synchronously in onFixedUpdatePre.
   * Map ensures automatic dedup — last value wins if multiple updates
   * arrive between two ticks.
   */
  protected readonly pendingIncoming = new Map<string, SignalValue>();
  protected signalChain: import('./signal-chain-types').SignalChainHooks | null = null;
  /**
   * The batch onFixedUpdatePre is committing right now (null outside the commit) —
   * the echo guard of the outgoing subscriptions. Only a notification carrying the
   * batch value of its name is an echo; a component that answers synchronously
   * during the commit with another value is a real write and must go out (plan-2359).
   */
  private _applyingIncoming: Record<string, SignalValue> | null = null;

  /**
   * Buffer for outgoing signal values that have changed in the Viewer.
   * Populated by SignalStore subscriptions on signals the viewer writes
   * (direction 'input' = PLC inputs). Drained and sent via sendSignals() in onFixedUpdatePost.
   */
  protected readonly dirtyOutgoing = new Map<string, SignalValue>();
  private readonly _legacyLocal = new Map<string, SignalValue>();
  /**
   * Model PLC input levels seeded at the connect (seedModelInputLevels): a local initial value, not
   * an outgoing write. They protect the signal against the first incoming snapshot only; a seed the
   * snapshot contradicts becomes a local level (and is sent with the reconciliation), every other
   * seed is dropped when the initial sync completes — nothing extra is sent, later values win.
   */
  private readonly _seededLevels = new Map<string, SignalValue>();
  private readonly _sentAwaitingEcho = new Map<string, SignalValue>();
  private readonly _sentAt = new Map<string, number>();
  protected _reconcilePending = true;
  private readonly _inputSignalNames = new Set<string>();
  private readonly _snapshotProtectedLevels = new Set<string>();
  private _writeDiscoveryApplied = false;
  private _feedbackWaitStartedAt: number | null = null;
  private _writeDiscoveryAppliedAt: number | null = null;
  /** CONNECT owns provider provenance independently of this stream's reconnects. */
  providerSnapshotApplied: (() => boolean) | null = null;
  private readonly _outgoingLevels = new Map<string, SignalValue>();
  protected writeDiscoveryVersion = 0;
  private _feedbackEvaluationAtDiscovery = 0;
  private _feedbackLiveVersion = 0;

  protected invalidateWriteDiscovery(): void {
    this._writeDiscoveryApplied = false;
    this.writeDiscoveryVersion++;
  }

  private get writeDiscoveryEvaluated(): boolean {
    const manager = this.viewer?.signalBindingManager;
    return this._writeDiscoveryApplied && (!manager
      || manager.feedbackEvaluationVersion > this._feedbackEvaluationAtDiscovery);
  }

  protected get writeReconcileReady(): boolean {
    if (this.providerSnapshotApplied) {
      if (this.providerSnapshotApplied()) this.markFeedbackProviderSnapshotApplied();
      else this._feedbackWaitStartedAt = null;
    }
    return this.writeDiscoveryEvaluated && ((this.viewer?.signalBindingManager?.feedbackReconcileReady ?? true)
      || (this._feedbackWaitStartedAt !== null && Date.now() - this._feedbackWaitStartedAt >= 2500)
      || (this._writeDiscoveryAppliedAt !== null && Date.now() - this._writeDiscoveryAppliedAt >= 30_000));
  }

  /** An applied provider snapshot starts the grace period, including an empty snapshot. */
  markFeedbackProviderSnapshotApplied(): void { this._feedbackWaitStartedAt ??= Date.now(); }

  protected resetFeedbackWait(): void { this._feedbackWaitStartedAt = this._writeDiscoveryAppliedAt = null; }

  protected collectOutgoingLevels(storeBacked?: Set<string>): Map<string, SignalValue> {
    const levels = this._outgoingLevels;
    levels.clear();
    this.viewer?.signalBindingManager?.collectFeedbackLevels(levels, storeBacked);
    for (const [name, value] of this._legacyLocal) {
      if (slotsForChannel(name as SignalChannelId).length > 0) {
        this._legacyLocal.delete(name);
      } else if (!levels.has(name)) {
        // Legacy local samples are already effective store levels. A timed
        // transformation may have advanced since this sample was remembered.
        levels.set(name, this.signalStore?.isScenarioFaulted(name)
          ? this.signalStore.get(name) ?? value : value);
        storeBacked?.add(name);
      }
    }
    for (const [name, value] of this._seededLevels) {
      if (!levels.has(name) && slotsForChannel(name as SignalChannelId).length === 0) {
        levels.set(name, value);
        storeBacked?.add(name);
      }
    }
    for (const name of levels.keys()) if (!this._inputSignalNames.has(name)) { levels.delete(name); storeBacked?.delete(name); }
    if (storeBacked) for (const name of storeBacked) if (!this._inputSignalNames.has(name)) storeBacked.delete(name);
    return levels;
  }

  protected rememberSent(signals: Record<string, SignalValue>): void {
    const at = Date.now();
    for (const name in signals) {
      this._sentAwaitingEcho.set(name, signals[name]);
      this._sentAt.set(name, at);
    }
  }

  /** Full levels, independent of edge notifications. Subclasses may add a handshake. */
  protected reconcileOutgoing(_reason: string): void | Promise<void> {
    if (!this.isConnected) { this._reconcilePending = true; return; }
    this._reconcilePending = false;
    const entries = [...this.collectOutgoingLevels()];
    for (let i = 0; i < entries.length; i += 500) {
      const signals = Object.fromEntries(entries.slice(i, i + 500));
      this.rememberSent(signals);
      this.sendSignals(signals);
    }
  }

  // ── Public Getters ──

  get connectionState(): InterfaceConnectionState { return this._connectionState; }

  /**
   * The endpoint the CURRENT connection actually uses (plan-498 "Transport-
   * Erkennung"): set by the subclass from the target it really opened (after
   * redirects / fallbacks), without credentials or query. `null` whenever the
   * interface is not `connected` — a configured-but-unreached address is never
   * reported, so a caller cannot provision against a host it is not talking to.
   */
  get connectedEndpoint(): URL | null {
    return this._connectionState === 'connected' ? this._connectedEndpoint : null;
  }
  get discoveredSignals(): ReadonlyArray<SignalDescriptor> { return this._discoveredSignals; }
  get isConnected(): boolean { return this._connectionState === 'connected'; }

  /** Let an embedding owner provide finer-grained provider keys itself. */
  setProviderProvenanceEnabled(enabled: boolean): void {
    this._providerProvenanceEnabled = enabled;
  }

  // ── Abstract Methods (protocol-specific) ──

  /**
   * Establish the protocol connection.
   * Called by `connect()` after state transitions.
   * Must resolve when the connection is established (or reject on failure).
   */
  protected abstract doConnect(settings: InterfaceSettings): Promise<void>;

  /**
   * Tear down the protocol connection.
   * Called by `disconnect()`. Must be synchronous and idempotent.
   */
  protected abstract doDisconnect(): void;

  /**
   * Send outgoing signal values to the PLC/controller.
   * Called from `onFixedUpdatePost` with all signals that changed since last tick.
   * @param signals Map of signal name → new value
   */
  protected abstract sendSignals(signals: Record<string, SignalValue>): void;

  /**
   * Request signal discovery from the remote endpoint.
   * Called after successful connection. Must resolve with the list of available signals.
   * For WebSocket Realtime this sends `import_request` and waits for `import_answer`.
   * For MQTT this subscribes to wildcard and waits for retained messages.
   */
  protected abstract doDiscoverSignals(): Promise<SignalDescriptor[]>;

  /**
   * Offer start values for PLC inputs the remote listed as never set (plan-563 F8). The remote
   * takes each value only while the input is still unset — the first real value wins. Protocols
   * without such a message keep this no-op.
   */
  protected sendInitValues(_signals: Record<string, SignalValue>): void {
    // default: protocol has no init-status support
  }

  // ── RVViewerPlugin Lifecycle ──

  onModelLoaded(_result: LoadResult, viewer: RVViewer): void {
    this._legacyLocal.clear();
    this._seededLevels.clear();
    this._sentAwaitingEcho.clear();
    this._sentAt.clear();
    this._reconcilePending = true;
    this.unsubscribeFromOutgoingSignals();
    this.unsubscribeFromCatalog();
    if (isReleased('signals.placementLocal') && this.signalStore) setPlacementInterfaceSignals(this.signalStore, this, []);
    this.viewer = viewer;
    this._feedbackEvaluationAtDiscovery = viewer.signalBindingManager?.feedbackEvaluationVersion ?? 0;
    this.signalStore = viewer.signalStore ?? null;
    this.signalStore?.setInterfaceSynchronized(this.id,
      this.isConnected && !this._awaitingInitialSync && !this._initialSyncCommitPending);
    this.signalWriter = this.signalStore
      ? createSignalWriter(this.signalStore, `interface:${this.id}`, 'interface')
      : null;
    this.subscribeToCatalog();

    // A model reload replaces the SignalStore. Preserve the independent
    // interface connection while rebuilding discovery, metadata and outgoing
    // subscriptions against the new store.
    if (this._discoveredSignals.length > 0) {
      this.registerDiscoveredSignals(this._discoveredSignals);
      this.subscribeToOutgoingSignals(this._discoveredSignals);
      this.seedModelInputLevels(this._discoveredSignals);
      // plan-563: a model loaded after the discovery now has the values the remote still lacks.
      if (this.isConnected) this.offerInitialValues(this._discoveredSignals);
    }
    // A model loaded while the mode stays PLC has no reopening edge: its outputs start on the new
    // store's defaults, and the remote sends changes only — give it the controller's last levels.
    const mode = this._holdsConnectionMode ? viewer.connectionMode : undefined;
    if (mode && this._plcOpen) this.replayLastIncoming(mode);

    // Auto-connect if settings say so and we're not already connected
    if (this._settings?.autoConnect && this._connectionState === 'disconnected') {
      const settings = this._settings;
      const generation = this._connectionGeneration;
      void whenUsageGranted().then(() => {
        if (generation !== this._connectionGeneration || this._settings !== settings || this._connectionState !== 'disconnected') return;
        return this.connect(settings);
      }).catch(() => {});
    }
  }

  onModelCleared(): void {
    if (isReleased('signals.placementLocal') && this.signalStore) setPlacementInterfaceSignals(this.signalStore, this, []);
    this.signalChain?.stop('model changed');
    this._legacyLocal.clear();
    this._seededLevels.clear();
    this._sentAwaitingEcho.clear();
    this._sentAt.clear();
    this._reconcilePending = true;
    // Don't disconnect on model clear — interface connection is independent
  }

  /**
   * Flush incoming buffer → SignalStore (synchronous with drive physics).
   * Called at 60Hz BEFORE drive physics computation.
   */
  onFixedUpdatePre(_dt: number): void {
    if (this.pendingIncoming.size === 0 || !this.signalStore) return;
    // Preserve store-backed feedback until its authority has been evaluated.
    if (this._awaitingInitialSync && !this.writeDiscoveryEvaluated) {
      // The following binding tick can replace the last buffered snapshot value
      // with local feedback. Remember the sync work independently of that buffer.
      this._initialReconcilePending = true;
      if (!this._writeDiscoveryApplied) return;
      // Only PLC inputs need feedback-authority evaluation before the commit.
      // An output-only snapshot must reach the binding PRE tick now, while the
      // interface is still unsynchronized, rather than relay an old store level.
      for (const name of this.pendingIncoming.keys()) {
        if (this._inputSignalNames.has(name)) return;
      }
    }

    const store = this.signalStore;
    const renaming = store.hasPendingRename;
    const batch: Record<string, SignalValue> = {};
    const protectedLevels = this._snapshotProtectedLevels;
    protectedLevels.clear();
    if (this._awaitingInitialSync || this._initialReconcileInFlight || this._reconcilePending) {
      for (const name of this.pendingIncoming.keys()) {
        if (!this._inputSignalNames.has(name)) continue;
        this.collectOutgoingLevels(protectedLevels);
        break;
      }
    }
    for (const [name, value] of this.pendingIncoming) {
      // PLC input snapshots/echoes carry the effective outgoing level, never
      // a fresh field sample. Protect raw even after initial reconciliation.
      if (this._inputSignalNames.has(name) && store.isScenarioFaulted(name)) continue;
      if (protectedLevels.has(name)) {
        // A seed the first snapshot contradicts is the model's level: keep it and correct the remote.
        const seed = this._seededLevels.get(name);
        if (seed !== undefined && seed !== value && !this._legacyLocal.has(name)) this._legacyLocal.set(name, seed);
        continue;
      }
      // plan-590: a value for a name the open rename already moved away would
      // re-create the old name (the store registers on set) — drop it.
      if (renaming && store.pendingRenameOf(name) !== undefined && store.get(name) === undefined) continue;
      batch[name] = value;
    }
    this.pendingIncoming.clear();
    // plan-539 F15b: the first write to a model PLC output takes the
    // Simulation / PLC mode over — the virtual PLC is switched off BEFORE this
    // batch lands, so its deactivation cannot overwrite the PLC's values.
    const connectionMode = this._holdsConnectionMode ? this.viewer?.connectionMode : undefined;
    if (connectionMode) for (const name in batch) this._lastIncoming.set(name, batch[name]);
    // The user holds Simulation against this interface: its values for the model outputs are
    // dropped, so the virtual PLC and the interface never write the same output.
    if (connectionMode?.simulationHeld) {
      for (const name of connectionMode.modelOutputs) delete batch[name];
    }
    this._committingTakeover = true;
    try {
      connectionMode?.interfaceWrites(this.id, Object.keys(batch));
    } finally {
      this._committingTakeover = false;
    }
    // The store notifies synchronously, and pendingIncoming is already empty here —
    // without this guard the outgoing subscription saw every received PLC input as a
    // local change and echoed it straight back to the remote. The guard drops only
    // notifications equal to this batch's value for the name: a component answering
    // inside the commit (e.g. a SignalConnector Out -> In) is sent this tick (plan-2359).
    this._applyingIncoming = batch;
    try {
      if (this.signalChain && this.signalWriter) this.signalChain.commit(batch);
      this.signalWriter?.setMany(batch);
    } finally {
      this._applyingIncoming = null;
    }

    // plan-427 F2: this was the FIRST commit after a (re)connect — the store now
    // holds the remote's current state, including anything that changed while we
    // were away. Only now may the viewer re-apply signal levels onto components.
    this.completeInitialSync();
  }

  /**
   * Collect dirty outgoing signals and send them.
   * Called at 60Hz AFTER drive physics + transport.
   */
  onFixedUpdatePost(_dt: number): void {
    const liveVersion = this.viewer?.signalBindingManager?.feedbackLiveVersion ?? 0;
    if (liveVersion !== this._feedbackLiveVersion) {
      this._feedbackLiveVersion = liveVersion;
      this._reconcilePending = true;
    }
    if (this._initialReconcilePending && this.pendingIncoming.size === 0 && this.writeDiscoveryEvaluated) {
      this.completeInitialSync();
    }
    if (this._reconcilePending && !this._awaitingInitialSync && !this._initialReconcileInFlight
      && this.writeReconcileReady && this.isConnected) {
      const result = this.reconcileOutgoing('discovery');
      if (result) void result.catch(error => console.warn(`[${this.id}] Write reconciliation:`, error));
    }
    if (this._initialSyncCommitPending) {
      this._initialSyncCommitPending = false;
      this.signalStore?.setInterfaceSynchronized(this.id, this.isConnected);
    }
    if (this.dirtyOutgoing.size === 0 || !this.isConnected) return;

    const outgoing: Record<string, SignalValue> = {};
    for (const [name, value] of this.dirtyOutgoing) {
      outgoing[name] = value;
    }
    this.dirtyOutgoing.clear();

    try {
      this.rememberSent(outgoing);
      this.sendSignals(outgoing);
    } catch (err) {
      this._reconcilePending = true;
      console.warn(`[${this.id}] sendSignals error:`, err);
    }
  }

  dispose(): void {
    this.disconnect();
    this.unsubscribeFromCatalog();
    this.viewer = null;
    this.signalStore = null;
    this.signalWriter = null;
  }

  // ── Editor catalog changes (plan-589) ──

  /**
   * Rebuild registrations and outgoing subscriptions from _discoveredSignals on
   * catalog edits, as on model load. Purge removed names from both buffers so a
   * later flush neither recreates a deleted signal nor sends its obsolete value.
   */
  private subscribeToCatalog(): void {
    const store = this.signalStore;
    if (!store) return;
    // plan-590: a discovery deferred during a rename runs once the rename ends;
    // without one, a rename of a name this interface lists asks the remote for
    // its list again (the gateway renamed it first, so the answer carries the
    // new name and drops the old one — see applyDiscovery).
    this._renameEndUnsub = store.onRenameEnded((end) => {
      if (store.hasPendingRename) return;
      const deferred = this._deferredDiscovery;
      if (deferred) {
        this._deferredDiscovery = null;
        if (this.isConnected) this.applyDiscovery(deferred);
        return;
      }
      if (this._knownSignalNames.has(end.oldName) || this._knownSignalNames.has(end.newName)) {
        if (this.isConnected) this.requestRediscovery('catalog');
      }
    });
    this._catalogUnsub = store.onCatalogChanged((change) => {
      // A rename moved values under another name: whatever is still queued under
      // the OLD name belongs to a signal that no longer exists (plan-590 F4).
      for (const name of change.removed) {
        this._legacyLocal.delete(name);
        this._seededLevels.delete(name);
        this._sentAwaitingEcho.delete(name);
        this.pendingIncoming.delete(name);
        this.dirtyOutgoing.delete(name);
        this._lastIncoming.delete(name);
      }
      // Nothing registered or removed → only descriptive metadata moved
      // (`metaChanged`), which no subscription depends on.
      if (change.registered.length === 0 && change.removed.length === 0
        && change.released.length === 0) return;
      if (this._discoveredSignals.length === 0) return;
      this.registerDiscoveredSignals(this._discoveredSignals);
      this.subscribeToOutgoingSignals(this._discoveredSignals);
    });
  }

  private unsubscribeFromCatalog(): void {
    this._catalogUnsub?.();
    this._catalogUnsub = null;
    this._renameEndUnsub?.();
    this._renameEndUnsub = null;
  }

  // ── Public API ──

  /**
   * Connect to the remote endpoint with the given settings.
   * Handles state transitions, discovery, and reconnect setup.
   */
  async connect(settings: InterfaceSettings): Promise<void> {
    if (bootSkips('interfaces')) return;
    if (isUsageLocked()) {
      const generation = this._connectionGeneration;
      await whenUsageGranted();
      if (generation !== this._connectionGeneration) return;
    }
    this._settings = settings;
    this.resetFeedbackWait();
    this._reconnectAttempt = 0;
    this.cancelReconnect();
    this.resetRediscovery();
    this._seedOnDiscovery = true;

    this.setConnectionState('connecting');
    const generation = this._connectionGeneration;

    try {
      await this.doConnect(settings);
      if (generation !== this._connectionGeneration) return;
      this.setConnectionState('connected');

      // Run signal discovery
      try {
        const signals = await this.doDiscoverSignals();
        if (generation !== this._connectionGeneration) return;
        this.applyDiscovery(signals);
        // plan-427 F2: discovery succeeded, so a first incoming snapshot is now
        // expected. Arm the marker; the flush in onFixedUpdatePre resolves it.
        this.beginInitialSync();
      } catch (discErr) {
        if (generation !== this._connectionGeneration) return;
        console.warn(`[${this.id}] Signal discovery failed:`, discErr);
        // Connection succeeded even if discovery failed — user can retry.
        // Deliberately NO sync marker: without a signal list there is nothing
        // trustworthy in the store, and replaying stale pre-disconnect levels
        // onto the plant would be worse than doing nothing (behaviour as before).
      }
    } catch (err) {
      if (generation !== this._connectionGeneration) return;
      const errorMsg = err instanceof Error ? err.message : String(err);
      this.setConnectionState('error', errorMsg);
      this.scheduleReconnect();
      throw err;
    }
  }

  /**
   * Record the target this connection really opened (plan-498). Called by the
   * subclass once its transport is open; query string and user info are
   * stripped (an `apikey=` must never travel onwards). `null` clears it.
   */
  protected setConnectedEndpoint(target: URL | string | null): void {
    if (target === null) {
      this._connectedEndpoint = null;
      return;
    }
    try {
      const url = new URL(typeof target === 'string' ? target : target.href);
      url.search = '';
      url.hash = '';
      url.username = '';
      url.password = '';
      this._connectedEndpoint = url;
    } catch {
      this._connectedEndpoint = null;
    }
  }

  /** Disconnect and stop reconnect attempts. */
  disconnect(): void {
    this._initialReconcileInFlight = false;
    this._reconcilePending = true;
    this._sentAwaitingEcho.clear();
    this._sentAt.clear();
    this._initialSyncCommitPending = false;
    this.signalStore?.setInterfaceSynchronized(this.id, false);
    this._connectedEndpoint = null;
    // Fix 4: Set state first — prevents onConnectionLost from triggering reconnect
    this._connectionState = 'disconnected'; // direct assignment, skip event for now
    if (isReleased('signals.placementLocal') && this.signalStore) setPlacementInterfaceSignals(this.signalStore, this, []);

    this.unsubscribeFromOutgoingSignals();
    this.resetRediscovery();
    this.pendingIncoming.clear();
    this.dirtyOutgoing.clear();
    this._seededLevels.clear();
    // plan-427: a pending sync window dies with the connection — never emit a
    // sync (and thus a level re-apply) for a link that is already gone.
    this._awaitingInitialSync = false;
    this.cancelInitialSyncTimer();
    this.setProviderConnectionState(false);

    try {
      this.doDisconnect();
    } catch (err) {
      console.warn(`[${this.id}] doDisconnect error:`, err);
    }

    this.cancelReconnect(); // AFTER doDisconnect — catches any timer set during close
    // plan-539 F15: an explicit disconnect ends the takeover as well and the model stays in PLC
    // (the state was set directly above, so setConnectionState is a no-op).
    if (this._holdsConnectionMode) {
      this._holdsConnectionMode = false;
      this.releaseConnectionModeWatch();
      this.viewer?.connectionMode?.interfaceDisconnected(this.id);
    }
    this.setConnectionState('disconnected'); // emit events now (no-op if already disconnected)
  }

  /**
   * Follow the Simulation / PLC mode while this interface is registered with it. When the model
   * returns to PLC (Connected and not held in Simulation) without this interface writing, the
   * virtual PLC has just reset its outputs to their start values (its `connection-state-changed`
   * handler ran synchronously before this notification). Remotes send changes only, so a static
   * controller output would stay on that start value: the last received levels are queued again
   * and land with the next commit — for every interface type, through the same takeover path.
   */
  private watchConnectionMode(mode: NonNullable<RVViewer['connectionMode']>): void {
    this.releaseConnectionModeWatch();
    const plcOpen = (): boolean => !mode.simulationHeld && mode.state.mode === 'PLC';
    this._plcOpen = plcOpen();
    this._offConnectionMode = mode.subscribe(() => {
      const open = plcOpen();
      const reopened = open && !this._plcOpen;
      this._plcOpen = open;
      // Our own first write took over: that batch is being applied right now.
      if (reopened && !this._committingTakeover) this.replayLastIncoming(mode);
    });
  }

  /**
   * Queue the last received levels of the model outputs again (next commit). Not from a gateway
   * without a live source, nor a name a gateway carries from a stopped source (stale levels), not
   * while disconnected, not during a pending initial
   * sync (that brings the remote's current state itself).
   */
  private replayLastIncoming(mode: NonNullable<RVViewer['connectionMode']>): void {
    if (!this.isConnected || this._awaitingInitialSync || !mode.isLive(this.id)) return;
    const outputs = mode.modelOutputs;
    for (const [name, value] of this._lastIncoming) {
      if (outputs.has(name) && !this.pendingIncoming.has(name) && mode.isSignalLive(this.id, name)) {
        this.pendingIncoming.set(name, value);
      }
    }
  }

  private releaseConnectionModeWatch(): void {
    this._offConnectionMode?.();
    this._offConnectionMode = null;
    this._lastIncoming.clear();
    this._plcOpen = false;
  }

  /**
   * Re-run signal discovery without reconnecting.
   * Useful when the PLC program has changed.
   */
  async rediscover(): Promise<SignalDescriptor[]> {
    if (!this.isConnected) {
      throw new Error(`Cannot discover signals: ${this.id} is not connected`);
    }
    // plan-563 F14: single flight — a second caller while a request is pending shares it instead
    // of sending a second import_request whose answer would race the first.
    if (this._rediscoverPromise) return this._rediscoverPromise;
    const pending = this.discoverAndApply();
    this._rediscoverPromise = pending;
    const clear = (): void => {
      if (this._rediscoverPromise === pending) this._rediscoverPromise = null;
    };
    pending.then(clear, clear);
    return pending;
  }

  private async discoverAndApply(): Promise<SignalDescriptor[]> {
    this.invalidateWriteDiscovery();
    // The old outgoing subscriptions stay active while the answer is pending —
    // subscribeToOutgoingSignals() swaps them — so a viewer write made meanwhile
    // is still sent instead of being dropped.
    const generation = this._connectionGeneration;
    const signals = await this.doDiscoverSignals();
    // A disconnect (or a disconnect + reconnect) while the answer was pending:
    // the list belongs to a connection that no longer exists — apply nothing.
    if (generation !== this._connectionGeneration || !this.isConnected) return signals;
    this.applyDiscovery(signals);
    return signals;
  }

  /**
   * Take over one discovery answer: list, store registration, outgoing subscriptions, init offer.
   *
   * plan-590: while a signal rename is open the answer is parked and applied
   * after `endRename` (Rename-/Sync-Vertrag (c)). Names the previous answer
   * listed and this one no longer does are withdrawn (F4): the provider entry,
   * the interface placeholder `__iface__/<name>` (the name itself goes only
   * when nothing else owns it) and anything still queued under it.
   */
  private applyDiscovery(signals: SignalDescriptor[]): void {
    if (this.signalStore?.hasPendingRename) {
      this.invalidateWriteDiscovery();
      this._deferredDiscovery = signals;
      return;
    }
    this._deferredDiscovery = null;
    this._inputSignalNames.clear();
    for (const signal of signals) if (signal.direction === 'input') this._inputSignalNames.add(signal.name);
    const previous = this._discoveredSignals;
    this.setDiscoveredSignals(signals);
    this.withdrawVanishedSignals(previous, signals);
    this.registerDiscoveredSignals(signals);
    this.subscribeToOutgoingSignals(signals);
    if (this._seedOnDiscovery) this.seedModelInputLevels(signals);
    this._seedOnDiscovery = false;
    this.offerInitialValues(signals);
    this._feedbackEvaluationAtDiscovery = this.viewer?.signalBindingManager?.feedbackEvaluationVersion ?? 0;
    this._writeDiscoveryApplied = true;
    this._writeDiscoveryAppliedAt ??= Date.now();
    if (this._providerProvenanceEnabled) this.markFeedbackProviderSnapshotApplied();
    this.writeDiscoveryVersion++;
    for (const name of this._legacyLocal.keys()) {
      if (!signals.some(s => s.name === name && s.direction === 'input')) this._legacyLocal.delete(name);
    }
    if (!this._awaitingInitialSync && this.isConnected) this._reconcilePending = true;
  }

  /** Withdraw what `previous` listed and `next` does not (plan-590 F4). */
  private withdrawVanishedSignals(
    previous: ReadonlyArray<SignalDescriptor>,
    next: ReadonlyArray<SignalDescriptor>,
  ): void {
    if (previous.length === 0) return;
    const keep = new Set<string>();
    for (const sig of next) keep.add(sig.name);
    const store = this.signalStore;
    // Only CONNECT's non-empty catalog withdraws for real; otherwise a value still waiting for its
    // commit is the remote's newest level and must not lose to an older cached one on SIM -> PLC.
    const withdrawn = this.discoveryIsCatalog && next.length > 0;
    for (const sig of previous) {
      if (keep.has(sig.name)) continue;
      const waiting = this.pendingIncoming.get(sig.name);
      if (!withdrawn && waiting !== undefined) this._lastIncoming.set(sig.name, waiting);
      this.pendingIncoming.delete(sig.name);
      this.dirtyOutgoing.delete(sig.name);
      if (!store) continue;
      if (this._providerProvenanceEnabled) {
        store.unregisterSignalProviderSignal({
          interfaceId: this.id,
          ...(sig.topic !== undefined ? { topic: sig.topic } : {}),
          signal: sig.name,
        });
      }
      const placeholder = `${IFACE_PATH_PREFIX}${sig.name}`;
      if (store.registeredPaths(sig.name).includes(placeholder)) {
        store.unregisterPath(placeholder, sig.name);
      }
    }
  }

  /**
   * CONNECT opt-in: an unknown incoming name schedules rediscovery of a grown
   * remote catalog, including outgoing subscriptions. Explicit catalog_changed
   * notifications use requestRediscovery() and the same scheduler; unknown-name
   * detection remains the fallback for older gateways.
   */
  protected rediscoverOnUnknownSignal = false;
  /**
   * True only when a non-empty discovery answer is the remote's COMPLETE signal catalog (CONNECT
   * import_answer = the gateway's whole store): a name missing from it is withdrawn and its last
   * received level is dropped. False (default) wherever discovery can be partial — sampled (MQTT),
   * or a list that can come back short or empty on an error (TwinCAT ListSymbols, the synthetic
   * load's line signals) — which keeps the last level.
   */
  protected readonly discoveryIsCatalog: boolean = false;
  /** Bumped on every connect/disconnect — an answer from an older connection is discarded. */
  private _connectionGeneration = 0;

  /** Capture ownership before an adapter awaits transport creation. */
  protected captureConnectionAttempt(): ConnectAttempt {
    const generation = this._connectionGeneration;
    return new ConnectAttempt(() => generation === this._connectionGeneration);
  }
  private _knownSignalNames = new Set<string>();
  private _discoveryComplete = false;
  /** Incoming names the current list does not contain, waiting for a re-read. */
  private readonly _unknownSeen = new Set<string>();
  /** Names a SUCCESSFUL re-read still did not list — never asked for again (no loop). */
  private readonly _unknownGivenUp = new Set<string>();
  /** plan-563 F14: the remote announced a catalog change that no run has picked up yet ("pending again"). */
  private _catalogDirty = false;
  private _rediscoverTimer: ReturnType<typeof setTimeout> | null = null;
  private _rediscoverInFlight = false;
  /** plan-563 F14: the one discovery request currently pending (shared by every caller). */
  private _rediscoverPromise: Promise<SignalDescriptor[]> | null = null;
  private _rediscoverFailures = 0;
  private static readonly REDISCOVER_DEBOUNCE_MS = 250;
  private static readonly REDISCOVER_MAX_FAILURES = 3;

  private setDiscoveredSignals(signals: SignalDescriptor[]): void {
    this._discoveredSignals = signals;
    this._knownSignalNames = new Set(signals.map((s) => s.name));
    this._discoveryComplete = true;
    for (const name of this._unknownSeen) if (this._knownSignalNames.has(name)) this._unknownSeen.delete(name);
    // Names / catalog changes that arrived while this discovery was running are handled now.
    if (this.hasRediscoveryWork()) this.scheduleRediscovery();
  }

  private noteIncomingName(name: string): void {
    if (this._knownSignalNames.has(name) || this._unknownGivenUp.has(name)) return;
    this._unknownSeen.add(name);
    this.scheduleRediscovery();
  }

  /**
   * Ask the shared discovery scheduler for a re-read (plan-563 F14). `'catalog'` = the remote
   * announced that its signal list changed; it is remembered until a run STARTED after it has
   * completed, so a change during a running discovery triggers exactly one follow-up.
   */
  protected requestRediscovery(reason: 'catalog'): void {
    if (reason === 'catalog') this._catalogDirty = true;
    this.scheduleRediscovery();
  }

  private hasRediscoveryWork(): boolean {
    return this._catalogDirty || (this.rediscoverOnUnknownSignal && this._unknownSeen.size > 0);
  }

  /** Single flight: one re-read at a time; names / catalog changes seen meanwhile trigger the next one. */
  private scheduleRediscovery(): void {
    if (!this._discoveryComplete || this._rediscoverInFlight || this._rediscoverTimer !== null) return;
    this._rediscoverTimer = setTimeout(() => {
      this._rediscoverTimer = null;
      void this.runRediscovery();
    }, BaseIndustrialInterface.REDISCOVER_DEBOUNCE_MS);
  }

  private async runRediscovery(): Promise<void> {
    if (!this.isConnected || !this.hasRediscoveryWork()) return;
    const generation = this._connectionGeneration;
    const asked = [...this._unknownSeen];
    const catalog = this._catalogDirty;
    // Taken by THIS run; a catalog_changed arriving while it is in flight sets it again.
    this._catalogDirty = false;
    this._rediscoverInFlight = true;
    debug('interface', catalog
      ? `[${this.id}] Remote signal catalog changed — re-reading it`
      : `[${this.id}] Remote signal list grew (${asked.join(', ')}) — re-reading it`);
    let ok = false;
    try {
      // A request somebody else started BEFORE this run may predate the change it handles — let it
      // finish, then ask once more (single flight still holds: never two requests at a time).
      const earlier = this._rediscoverPromise;
      if (earlier) await earlier.catch(() => {});
      if (generation !== this._connectionGeneration) return;
      await this.rediscover();
      ok = true;
    } catch (err) {
      console.warn(`[${this.id}] Rediscovery failed:`, err);
    } finally {
      this._rediscoverInFlight = false;
    }
    if (generation !== this._connectionGeneration) return; // reset by disconnect/connect meanwhile
    if (ok) {
      this._rediscoverFailures = 0;
      for (const name of asked) {
        if (!this._knownSignalNames.has(name)) this._unknownGivenUp.add(name);
        this._unknownSeen.delete(name);
      }
    } else if (++this._rediscoverFailures >= BaseIndustrialInterface.REDISCOVER_MAX_FAILURES) {
      for (const name of asked) { this._unknownGivenUp.add(name); this._unknownSeen.delete(name); }
      this._rediscoverFailures = 0;
    } else if (catalog) {
      this._catalogDirty = true; // failed run: the catalog change is still unhandled — retry
    }
    if (this.hasRediscoveryWork()) this.scheduleRediscovery();
  }

  private resetRediscovery(): void {
    this._connectionGeneration++;
    this._initialReconcileInFlight = false;
    this.invalidateWriteDiscovery();
    this._initialReconcilePending = false;
    this._discoveryComplete = false;
    this._knownSignalNames.clear();
    this._unknownSeen.clear();
    this._unknownGivenUp.clear();
    this._catalogDirty = false;
    this._rediscoverInFlight = false;
    this._rediscoverPromise = null;
    this._rediscoverFailures = 0;
    if (this._rediscoverTimer !== null) {
      clearTimeout(this._rediscoverTimer);
      this._rediscoverTimer = null;
    }
  }

  /**
   * The model owns every PLC input it contains, changed or not — as Unity sends every input signal
   * each cycle. Without a slot binding the level of such an input was known only after its first
   * change notification: a sensor that stays free never produced one, so after a reload or
   * reconnect the remote's old value was taken over from its snapshot and never corrected. Take the
   * model value as a seed (`_seededLevels`) at the first discovery of a connection, or at a model
   * load while the first snapshot is still ahead. It is an initial value only: it protects against
   * that first snapshot, is sent only where the snapshot contradicts it, and is dropped when the
   * initial sync completes. It never creates a write of its own and never re-imposes itself later:
   * a re-discovery does not seed again, so after a rename the remote's value for the new name wins
   * (plan-590). An interface-only symbol (`__iface__/` placeholder) has no model value.
   */
  private seedModelInputLevels(signals: ReadonlyArray<SignalDescriptor>): void {
    const store = this.signalStore;
    if (!store) return;
    // No first snapshot ahead (a model loaded into a synchronised connection): nothing to seed against.
    if (this.isConnected && !this._awaitingInitialSync && !this._seedOnDiscovery) return;
    for (const sig of signals) {
      if (sig.direction !== 'input' || this._legacyLocal.has(sig.name)) continue;
      if (slotsForChannel(sig.name as SignalChannelId).length > 0) continue;
      const path = store.getPath(sig.name);
      if (path === undefined || path.startsWith(IFACE_PATH_PREFIX)) continue;
      const value = store.get(sig.name);
      if (value !== undefined) this._seededLevels.set(sig.name, value);
    }
  }

  /**
   * plan-563 F8: offer the model's current value for every PLC input the remote listed as never
   * set. Only signals that exist in the MODEL count (a scene path, not the `__iface__/` placeholder
   * an interface-only symbol gets) — an interface-only symbol has no model value to offer, only the
   * remote's own default. Offering again after a later discovery is harmless: the remote keeps the
   * first value and lists only names that are still unset.
   */
  private offerInitialValues(signals: ReadonlyArray<SignalDescriptor>): void {
    const store = this.signalStore;
    if (!store) return;
    const offer: Record<string, SignalValue> = {};
    let count = 0;
    for (const sig of signals) {
      if (!sig.uninitialized || sig.direction !== 'input') continue;
      const path = store.getPath(sig.name);
      if (path === undefined || path.startsWith('__iface__/')) continue;
      const value = store.get(sig.name);
      // plan-2687 P3: text inputs (PLCInputText) carry a model value too; without it strict ready never passes.
      if (typeof value !== 'boolean' && typeof value !== 'number' && typeof value !== 'string') continue;
      offer[sig.name] = value;
      count++;
    }
    if (count === 0) return;
    debug('interface', `[${this.id}] Offering ${count} model value(s) for unset PLC inputs: ${Object.keys(offer).join(', ')}`);
    try {
      this.sendInitValues(offer);
    } catch (err) {
      console.warn(`[${this.id}] sendInitValues error:`, err);
    }
  }

  // ── Helpers for Subclasses ──

  /**
   * Called by subclass protocol handlers when incoming data arrives.
   * Writes to the pendingIncoming buffer — NOT directly to SignalStore.
   * Safe to call from async callbacks (WebSocket.onmessage, MQTT.on('message')).
   */
  protected bufferIncoming(signals: Record<string, SignalValue>): void {
    // Most deltas are PLC outputs. Only inspect feedback authority when an
    // actual pending local write/echo can conflict with a received value.
    let local: Map<string, SignalValue> | undefined;
    for (const name in signals) {
      // The first snapshot must reach the PRE commit to trigger reconciliation,
      // even when every value conflicts with local feedback. That commit protects
      // store-backed levels before completing sync and sending the local truth.
      if (!this._awaitingInitialSync) {
        const dirty = this.dirtyOutgoing.get(name);
        const sent = this._sentAwaitingEcho.get(name);
        if ((dirty !== undefined && dirty !== signals[name])
          || (sent !== undefined && sent !== signals[name] && Date.now() - this._sentAt.get(name)! < 2000)) {
          local ??= this.collectOutgoingLevels();
        }
        if (dirty !== undefined && dirty !== signals[name] && local?.has(name)) continue;
        if (sent !== undefined) {
          if (sent === signals[name] || Date.now() - this._sentAt.get(name)! >= 2000) {
            this._sentAwaitingEcho.delete(name);
            this._sentAt.delete(name);
          } else if (local?.has(name)) continue;
        }
      }
      this.pendingIncoming.set(name, signals[name]);
      if (this.rediscoverOnUnknownSignal) this.noteIncomingName(name);
    }
    // Also emit interface-data event for plugins that want raw data
    this.viewer?.emit('interface-data', {
      interfaceId: this.id,
      signals,
    });
  }

  /**
   * Called by subclass when the protocol connection is lost unexpectedly.
   * Triggers state change and schedules reconnect.
   */
  protected onConnectionLost(reason?: string): void {
    this._initialReconcileInFlight = false;
    this._reconcilePending = true;
    if (this._connectionState === 'disconnected') return; // Already handled
    this.setConnectionState('disconnected');
    this.viewer?.emit('interface-disconnected', {
      interfaceId: this.id,
      reason: reason ?? 'Connection lost',
    });
    this.scheduleReconnect();
  }

  /**
   * Called by subclass when a protocol-level error occurs.
   */
  protected onProtocolError(error: string): void {
    console.error(`[${this.id}] Protocol error: ${error}`);
    this.viewer?.emit('interface-error', {
      interfaceId: this.id,
      error,
    });
  }

  /**
   * Calculate reconnect delay with exponential backoff.
   * @param attempt Zero-based attempt number
   * @returns Delay in milliseconds (capped at RECONNECT_MAX_MS)
   */
  getReconnectDelay(attempt: number): number {
    return reconnectDelay(attempt);
  }

  // ── Initial-sync marker (plan-427 F2) ──

  /**
   * Arm the "waiting for the first incoming snapshot" window. Called after a
   * successful discovery; resolved by the first `pendingIncoming` flush.
   *
   * The timeout is the fallback for a silent endpoint (a PLC whose outputs
   * simply do not change, an MQTT broker without retained messages): the store
   * values are then unchanged and the re-apply is a harmless idempotent pass.
   */
  protected beginInitialSync(): void {
    this.cancelInitialSyncTimer();
    this._initialSyncCommitPending = false;
    this.signalStore?.setInterfaceSynchronized(this.id, false);
    this._awaitingInitialSync = true;
    this._initialSyncTimer = setTimeout(() => {
      this._initialSyncTimer = null;
      this.completeInitialSync();
    }, BaseIndustrialInterface.INITIAL_SYNC_TIMEOUT_MS);
  }

  /**
   * Resolve the sync window exactly once and tell the viewer. Idempotent: the
   * flush path and the timeout race deliberately, and whoever wins clears the
   * flag for the other.
   */
  protected completeInitialSync(): void {
    if (!this._awaitingInitialSync) return;
    if (!this.writeDiscoveryEvaluated) { this._initialReconcilePending = true; return; }
    this._initialReconcilePending = false;
    this._awaitingInitialSync = false;
    // The first snapshot is through: a seed it did not contradict is no level of its own.
    this._seededLevels.clear();
    this.cancelInitialSyncTimer();
    const generation = this._connectionGeneration;
    this._initialReconcileInFlight = true;
    // Missing feedback provenance keeps the gateway hold, but must not freeze
    // controller outputs or leave their subsequent edges marked as replay.
    if (!this.writeReconcileReady) {
      this._reconcilePending = true;
      this.publishInitialSync();
      return;
    }
    const publish = (): void => {
      if (generation === this._connectionGeneration && this.isConnected) this.publishInitialSync();
    };
    const failed = (error: unknown): void => {
      if (generation === this._connectionGeneration) this._reconcilePending = true;
      console.warn(`[${this.id}] Initial write reconciliation:`, error);
    };
    try {
      const reconciled = this.reconcileOutgoing('initial-sync');
      if (reconciled) { void reconciled.catch(failed).finally(publish); return; }
    } catch (error) { failed(error); }
    publish();
  }

  private publishInitialSync(): void {
    this._initialReconcileInFlight = false;
    // CONNECT relays queue their model-signal writes until the binding PRE tick.
    // Publishing readiness here would turn that delayed snapshot into an edge.
    this._initialSyncCommitPending = true;
    this.viewer?.emit('interface-signals-synced', { interfaceId: this.id });
  }

  private cancelInitialSyncTimer(): void {
    if (this._initialSyncTimer !== null) {
      clearTimeout(this._initialSyncTimer);
      this._initialSyncTimer = null;
    }
  }

  // ── Internal Helpers ──

  private setConnectionState(state: InterfaceConnectionState, error?: string): void {
    const previous = this._connectionState;
    if (previous === state) return;

    this._connectionState = state;
    this._initialSyncCommitPending = false;
    // Connected precedes discovery. Keep the entire snapshot window suppressed.
    this.signalStore?.setInterfaceSynchronized(this.id, false);
    this.setProviderConnectionState(state === 'connected');
    if (isReleased('signals.placementLocal') && state !== 'connected' && this.signalStore) setPlacementInterfaceSignals(this.signalStore, this, []);

    // Update viewer's global connection state. plan-539 F15/F15b: through the
    // Simulation / PLC controller — a connection alone changes nothing; the
    // interface takes over only once it writes a model PLC output (see
    // onFixedUpdatePre); its disconnect ends the takeover and holds PLC.
    const mode = this.viewer?.connectionMode;
    if (state === 'connected') {
      if (mode) {
        // Counted once per interface, also across reconnects via 'error'.
        if (!this._holdsConnectionMode) {
          mode.interfaceConnected(this.id);
          this.watchConnectionMode(mode);
        }
        this._holdsConnectionMode = true;
      } else {
        this.viewer?.setConnectionState?.('Connected');
      }
      this.viewer?.emit('interface-connected', {
        interfaceId: this.id,
        type: this.protocolName,
      });
    } else if (state === 'disconnected' && (previous === 'connected' || this._holdsConnectionMode)) {
      if (mode) {
        this.releaseConnectionModeWatch();
        if (this._holdsConnectionMode) mode.interfaceDisconnected(this.id);
        this._holdsConnectionMode = false;
      } else {
        this.viewer?.setConnectionState?.('Disconnected');
      }
    }

    // Signal takeover ends on transport loss too, including reconnecting adapters.
    if (state !== 'connected' && mode?.takeoverScope === 'Signal' && this._holdsConnectionMode) {
      mode.interfaceDisconnected(this.id);
      this.releaseConnectionModeWatch();
      this._holdsConnectionMode = false;
    }

    if (state === 'error' && error) {
      this.viewer?.emit('interface-error', {
        interfaceId: this.id,
        error,
      });
    }
  }

  /** Register discovered signals in the SignalStore. */
  private registerDiscoveredSignals(signals: SignalDescriptor[]): void {
    // plan-539 F15b: a takeover ends when the interface no longer sources any model output.
    if (this._holdsConnectionMode) this.viewer?.connectionMode?.interfaceSources(this.id, signals.map((sig) => sig.name));
    // A signal the remote no longer offers has no current level: never replay its last one.
    // Only an authoritative catalog says "no longer offered" — a sampled one (MQTT: whatever
    // published during the discovery window) misses a quiet output that still holds its level.
    // An empty answer is "unknown" (a failed or gated discovery), never "everything withdrawn".
    if (this.discoveryIsCatalog && signals.length > 0 && this._lastIncoming.size > 0) {
      const offered = new Set(signals.map((sig) => sig.name));
      for (const name of this._lastIncoming.keys()) if (!offered.has(name)) this._lastIncoming.delete(name);
    }
    if (!this.signalStore) return;

    const store = this.signalStore;
    const renaming = store.hasPendingRename;
    if (isReleased('signals.placementLocal')) setPlacementInterfaceSignals(store, this, this.isConnected ? signals.map(sig => sig.name) : []);
    let registered = 0;
    for (const sig of signals) {
      // plan-590 Rename-/Sync-Vertrag (b): neither side of an open rename is
      // (re-)registered here — the store rename moves it, endRename re-applies.
      if (renaming && store.isRenamePending(sig.name)) continue;
      // If a signal with this name is already registered — most importantly a GLB
      // MODEL signal carrying its real scene path — do NOT re-register it under the
      // synthetic __iface__ placeholder. register() overwrites nameToPath, so doing
      // so would clobber getPath()/path resolution for the model signal (it would
      // resolve to "__iface__/<name>" instead of its scene node). The interface only
      // needs the value in the store, which the model signal already provides; live
      // values still flow through set(). A pure interface-only symbol (no model node)
      // has no path yet and is registered with the __iface__ placeholder as before.
      if (this.signalStore.getPath(sig.name) !== undefined) continue;
      // Fix 6: Use prefixed path to avoid collision with GLB model paths
      this.signalStore.register(
        sig.name,
        `__iface__/${sig.name}`,
        sig.initialValue,
        plcTypeForSignalDescriptor(sig),
      );
      registered++;
    }
    if (!this._providerProvenanceEnabled) return;
    for (const sig of signals) {
      if (renaming && store.isRenamePending(sig.name)) continue;
      this.signalStore.registerSignalProvider({
        interfaceId: this.id,
        ...(sig.topic !== undefined ? { topic: sig.topic } : {}),
        signal: sig.name,
      }, this.isConnected);
    }
    debug('interface', `[${this.id}] Registered ${registered}/${signals.length} signals in SignalStore (skipped already-known model signals)`);
  }

  /**
   * Subscribe to the outgoing signals (Viewer → PLC) in the SignalStore.
   * These are PLC inputs (direction 'input' = the PLC reads them, the viewer writes them).
   * When a UI element or logic changes such a signal, it gets queued
   * in dirtyOutgoing for the next onFixedUpdatePost cycle.
   */
  private subscribeToOutgoingSignals(signals: SignalDescriptor[]): void {
    this.unsubscribeFromOutgoingSignals();
    if (!this.signalStore) return; // Fix 1: null guard

    for (const sig of signals) {
      // Only signals the viewer WRITES are sent to the PLC = PLC inputs ('input').
      if (sig.direction !== 'input') continue;

      const unsub = this.signalStore.subscribe(sig.name, (value) => {
        // Fix 7: Don't echo back values we just received from the remote. An echo is
        // only the notification whose value EQUALS the batch value for this name: the
        // store writes the whole batch first and then notifies each changed name with
        // its batch value, while a component answering inside the commit (e.g. a
        // SignalConnector Out -> In, even when the snapshot also names In) notifies
        // with its own value — that is a real write and goes out (plan-2359).
        const applying = this._applyingIncoming;
        if (applying !== null && applying[sig.name] === value) return;
        const echo = this.pendingIncoming.get(sig.name);
        if (echo !== undefined && echo === value) return;
        if (echo !== undefined) this.pendingIncoming.delete(sig.name);
        if (slotsForChannel(sig.name as SignalChannelId).length === 0) this._legacyLocal.set(sig.name, value);
        this.dirtyOutgoing.set(sig.name, value);
      });
      this._outgoingSubscriptions.push(unsub);
    }
  }

  private unsubscribeFromOutgoingSignals(): void {
    for (const unsub of this._outgoingSubscriptions) unsub();
    this._outgoingSubscriptions = [];
  }

  private setProviderConnectionState(connected: boolean): void {
    if (!this.signalStore || !this._providerProvenanceEnabled) return;
    if (this._discoveredSignals.length === 0) {
      this.signalStore.setSignalProviderConnected({ interfaceId: this.id }, connected);
      return;
    }
    for (const sig of this._discoveredSignals) {
      this.signalStore.setSignalProviderConnected({
        interfaceId: this.id,
        ...(sig.topic !== undefined ? { topic: sig.topic } : {}),
      }, connected);
    }
  }

  private scheduleReconnect(): void {
    if (!this._settings?.autoConnect) return;
    this.cancelReconnect();

    const delay = this.getReconnectDelay(this._reconnectAttempt);
    this._reconnectAttempt++;

    debug('interface', `[${this.id}] Reconnecting in ${delay}ms (attempt ${this._reconnectAttempt})`);

    this._reconnectTimer = setTimeout(async () => {
      if (this._connectionState !== 'disconnected' && this._connectionState !== 'error') return;
      try {
        await this.connect(this._settings!);
      } catch {
        // connect() already calls scheduleReconnect on failure
      }
    }, delay);
  }

  private cancelReconnect(): void {
    if (this._reconnectTimer !== null) {
      clearTimeout(this._reconnectTimer);
      this._reconnectTimer = null;
    }
  }
}

// ── Utility: Parse signal type string from C# ───────────────────────────

/**
 * Converts a C# PLC signal type string to SignalDescriptor fields.
 * Same nomenclature as Unity: a "PLCOutput*" is a PLC output (PLC writes, viewer reads) → 'output';
 * a "PLCInput*" is a PLC input (PLC reads, viewer writes) → 'input'.
 * @param plcType e.g. "PLCInputBool", "PLCOutputFloat", "PLCInputInt"
 */
export function parseSignalType(plcType: string): { type: SignalType; direction: SignalDirection } {
  const lower = plcType.toLowerCase();

  const direction: SignalDirection = lower.includes('output') ? 'output' : 'input';

  let type: SignalType = 'float';
  if (lower.includes('bool')) type = 'bool';
  else if (lower.includes('int')) type = 'int';
  else if (lower.includes('text')) type = 'text';

  return { type, direction };
}

/**
 * Returns the appropriate default value for a signal type.
 */
export function defaultValueForType(type: SignalType): SignalValue {
  return type === 'bool' ? false : type === 'text' ? '' : 0;
}
