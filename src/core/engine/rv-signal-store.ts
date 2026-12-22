// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * SignalStore - Central signal store for PLC signal communication.
 *
 * Framework-agnostic pub/sub store for boolean, integer, float, and text signals.
 * Two lookup tables:
 *   1. **By name** — Signal.Name (custom unique name) or node name (GameObject name).
 *      This is the primary addressing method used by plugins and HMI.
 *   2. **By path** — Full hierarchy path (e.g. "DemoCell/Signals/ConveyorStart").
 *      Used internally by the loader and for component-reference resolution.
 *
 * Both tables point to the same underlying value storage.
 * Listeners are only notified on actual value changes (equality check).
 *
 * Foundation for future React HMI binding (useSignal hook).
 */
import { debug, debugVerbose, isDebugEnabled } from './rv-debug';
import { SignalFollowerGate } from './rv-signal-follower-gate';
import type { SignalValue } from '../../interfaces/base-industrial-interface';
import { ForcePins } from './rv-force-pins';
import { clearProblem, getProblem, reportProblem } from '../hmi/problems-store';
import { clampText, SIGNAL_TEXT_HARD_LIMIT } from './rv-signal-text';
import { WriteAttemptTracker } from './rv-signal-write-attempt';
import { AppliedWriteObservers } from './rv-signal-applied-writes';
import { RemovalCountingMap, SignalRenameCollisionError } from './rv-signal-store-helpers';
import { clearLocalField, labelOf, mergeLocalMeta, signalMetaView, unitOf,
  type LocalMeta, type ModelMeta, type OwnedMeta, type PlcIndex, type SignalMeta, type SourceMeta } from './rv-signal-meta-view';
export type { SignalMeta } from './rv-signal-meta-view';
import type { SignalOverlay } from './rv-signal-overlay';
import {
  deriveSignalActivity,
  type SignalActivity,
} from './rv-signal-activity';
import {
  signalProviderKey,
  type SignalSourceRef,
} from './rv-signal-provider';
import {
  channelForSlot,
  getSlotAuthority,
  getSlotWriteRole,
  hasLiveControlState,
  remoteWriteOverridesForce,
  renameLiveControlSignal,
  slotsForChannel,
  SIGNAL_BINDING_RELAY_WRITER_ID,
  type SignalChannelId,
  type SlotId,
} from './rv-slot-authority';

/** Stable classification attached to every named SignalStore writer. */
export type SignalWriterKind =
  | 'hmi'
  | 'plugin'
  | 'behavior'
  | 'component'
  | 'remote'
  | 'replay'
  | 'sdk'
  | 'mcp'
  | 'debug'
  | 'interface';

/** Optional Phase-0 context for a future slot-level authority decision. */
export interface SignalWriterOptions {
  slotContext?: string;
}

/** A SignalStore write façade permanently bound to one writer identity. */
export interface SignalWriter {
  readonly writerId: string;
  readonly writerKind: SignalWriterKind;
  readonly slotContext?: string;
  set(name: string, value: SignalValue, now?: number): void;
  setByPath(path: string, value: SignalValue, now?: number): void;
  setMany(updates: Record<string, SignalValue>, now?: number): void;
}

/** One deduplicated shadow-telemetry row for a (signal, writer) pair. */
export interface WriterInventoryEntry {
  readonly signal: string;
  readonly writerId: string;
  readonly writerKind: SignalWriterKind;
  readonly slotContext?: string;
  readonly firstSeenAt: number;
  writeCount: number;
  /** Development-only hint for an unclassified raw write. */
  readonly stack?: string;
}

export interface WriterIdentity {
  readonly writerId: string;
  readonly writerKind: SignalWriterKind;
  readonly slotContext?: string;
}

/** Write-gate mode (plan-320 Phase 4). 'enforce' is prepared but NOT part of
 *  this plan's rollout — activation is a separate follow-up with its own gate. */
export type SignalWriteGateMode = 'shadow' | 'enforce';

/** One deduplicated write-authority conflict — additive to the inventory. */
export interface WriteConflict {
  /** SlotId of the conflicting slot; falls back to the channel (signal name)
   *  when the forced channel has no registered slot. */
  readonly slotId: string;
  readonly writerId: string;
  readonly writerKind: SignalWriterKind;
  /** 'authority-bound' | 'authority-forced' (see canWriteSlot for the taxonomy). */
  readonly reason: string;
  writeCount: number;
}

/** Local-simulation writer kinds — the kinds a live binding displaces. */
function isLocalSimKind(kind: SignalWriterKind): boolean {
  return kind === 'component' || kind === 'behavior' || kind === 'sdk';
}

// ── Write-authority decision codes (plan-353 NFR: allocation-free) ──────────
//
// The gate runs on the write path, so the decision travels as a SCALAR and the
// `{ allowed, reason }` object is built only in `canWriteSlot()`, the UI
// boundary. Codes below `DEC_DENY_BOUND` allow the write; the two above it deny
// it. That ordering is the whole encoding — see {@link decisionAllows}.

/** No authority contests the write. */
const DEC_OK = 0;
/** A binding owns the slot, but this writer still lands (hmi/mcp/debug/…). */
const DEC_ADVISORY_BOUND = 1;
/** The force writer lands, but a strict remote owner overrides it right after. */
const DEC_ALLOW_REMOTE = 2;
/** A live binding owns a command slot on this channel — local sim is displaced. */
const DEC_DENY_BOUND = 3;
/** An operator force pins this channel. */
const DEC_DENY_FORCED = 4;

/** True when the decision lets the write through. */
function decisionAllows(decision: number): boolean {
  return decision < DEC_DENY_BOUND;
}

/**
 * The reason string for a decision — the taxonomy `canWriteSlot()` documents
 * and `_recordConflict()` logs, so a UI hint and a telemetry row that describe
 * the same situation always use the same word.
 */
function decisionReason(decision: number): string {
  switch (decision) {
    case DEC_ADVISORY_BOUND:
    case DEC_DENY_BOUND: return 'authority-bound';
    case DEC_ALLOW_REMOTE: return 'authority-remote';
    case DEC_DENY_FORCED: return 'authority-forced';
    default: return 'ok';
  }
}

const UNKNOWN_WRITER: WriterIdentity = {
  writerId: 'unknown',
  writerKind: 'plugin',
};

const FORCE_WRITER: WriterIdentity = {
  writerId: 'hmi:force',
  writerKind: 'hmi',
};

const OVERLAY_WRITER: WriterIdentity = {
  writerId: 'scenario:fault',
  writerKind: 'plugin',
};

class SignalWriterHandle implements SignalWriter {
  readonly writerId: string;
  readonly writerKind: SignalWriterKind;
  readonly slotContext?: string;

  constructor(
    private readonly store: SignalStore,
    identity: WriterIdentity,
  ) {
    this.writerId = identity.writerId;
    this.writerKind = identity.writerKind;
    this.slotContext = identity.slotContext;
  }

  set(name: string, value: SignalValue, now?: number): void {
    this.store.set(name, value, now ?? Date.now(), this);
  }

  setByPath(path: string, value: SignalValue, now: number = Date.now()): void {
    this.store.setByPath(path, value, now, this);
  }

  setMany(updates: Record<string, SignalValue>, now: number = Date.now()): void {
    this.store.setMany(updates, now, this);
  }
}

/** Size snapshot of every SignalStore index — see {@link SignalStore.stats}. */
export interface SignalStoreStats {
  signals: number;
  paths: number;
  types: number;
  meta: number;
  /** Number of signal names that have at least one listener. */
  listenerKeys: number;
  /** Total number of listener callbacks across all signals. */
  listeners: number;
  resolveCache: number;
  forced: number;
  lastUpdateTs: number;
  providers: number;
  writerInventory: number;
  writeConflicts: number;
  version: number;
}

/** Path prefix of an interface-only signal's placeholder registration (base-industrial-interface.ts). */
export const IFACE_PATH_PREFIX = '__iface__/';

/** One wave of editor-sync catalog changes (plan-589), emitted once per op. */
export interface SignalCatalogChange {
  /** Names (re-)registered at a new or changed path. */
  registered: string[];
  /** Names that lost one model path but are still owned. */
  released: string[];
  /** Names removed from the store entirely (no owner left). */
  removed: string[];
  /**
   * Names whose DESCRIPTIVE metadata changed while the registration stayed the
   * same — `Comment` / `OriginDataType` set, unset, undone or redone. The
   * catalog is otherwise identical, but the reconcile report is not, which is
   * why this needs its own event rather than silence (plan-589 Phase 1).
   */
  metaChanged: string[];
  /**
   * Names moved by {@link SignalStore.renameSignal} (plan-590): the value,
   * force pin, listeners, writer telemetry and providers went with them. A
   * rename also lists `to` in `registered` and `from` in `removed`, so a
   * consumer that does not know this field still rebuilds correctly.
   */
  renamed?: Array<{ from: string; to: string }>;
}

/** One ended rename — see {@link SignalStore.endRename} (plan-590). */
export interface SignalRenameEnd {
  oldName: string;
  newName: string;
  outcome: 'commit' | 'abort';
}

export { SignalRenameCollisionError } from './rv-signal-store-helpers';

/** `<namespace>:<rest>` — a synthetic flat signal key (e.g. the DES HMI's `DES:<path>.state`). */
const NAMESPACED_KEY = /^[A-Za-z][\w-]*:/;

/** Addresses one subscription across renames (see `subscribe`). */
interface ListenerRef {
  name: string;
  set: Set<(value: SignalValue) => void>;
}

export class SignalStore extends SignalFollowerGate {
  private readonly writeAttempts = new WriteAttemptTracker();

  setWriteAttemptObserver(observer: ((signal: string, writerId: string, writerKind: SignalWriterKind) => void) | null): void { this.writeAttempts.observer = observer; }

  /** Replace values without replaying component inputs or generating write batches. */
  restoreValuesSilently(values: ReadonlyMap<string, SignalValue>): void {
    if (!this.acceptWrite(UNKNOWN_WRITER)) return;
    for (const name of this.byName.keys()) if (!values.has(name)) this.byName.delete(name);
    for (const [name, value] of values) this.byName.set(name, value);
    this._version++;
    for (const cb of this.valuesRestoredListeners) cb();
  }
  /** Canonical value store keyed by name (Signal.Name if set, otherwise node name). */
  private byName = new Map<string, SignalValue>();
  /** Path → name mapping for path-based access. */
  private pathToName = new RemovalCountingMap<string, string>();
  /**
   * plan-774 Phase 4: keys of {@link pathToName} whose suffixes {@link buildIndex}
   * already added — the index is INCREMENTAL. Valid only while no key was removed
   * since (`pathToName.removals === _indexedAtRemovals`); a removal can free a
   * suffix another path would claim, so it forces the next build to be full.
   */
  private _indexedPaths = new Set<string>();
  private _indexedAtRemovals = 0;
  /** PLC type per signal name (e.g. 'PLCOutputBool', 'PLCInputFloat'). */
  private typeByName = new Map<string, string>();
  private readonly textNames = new Set<string>();
  private readonly textMax = new Map<string, number>();
  private readonly truncatedText = new Set<string>();
  private _rejectedKind = 0;
  /** Optional descriptive metadata (address/comment/source) per signal name. */
  private metaByName = new Map<string, OwnedMeta>();
  private plcIndex?: PlcIndex;
  /** Per-name listener sets. */
  private listeners = new Map<string, Set<(value: SignalValue) => void>>();
  /** Unsubscribe refs per name — {@link renameSignal} re-points them (plan-590). */
  private listenerRefs = new Map<string, Set<ListenerRef>>();
  /** Accepted writes, including unchanged levels; separate from value-change events. */
  private appliedWrites = new AppliedWriteObservers();
  /** Renames announced by {@link beginRename} and not yet ended (old → new). */
  private pendingRenames = new Map<string, string>();
  /** Reverse index of {@link pendingRenames} (new → old). */
  private pendingRenameTargets = new Map<string, string>();
  /** Listeners of {@link onRenameEnded}. */
  private renameEndListeners = new Set<(end: SignalRenameEnd) => void>();
  /** Cache for resolved path lookups (avoids repeated suffix scans at runtime). */
  private resolveCache = new Map<string, string | null>();
  /** Monotonic version counter — incremented on every actual value change. */
  private _version = 0;
  /** plan-2467: change attribution for the signal trace — off (0) costs one number check per notified change. */
  private _attrib = 0; private _chgWriter: WriterIdentity | null = null;

  /**
   * Operator pins override overlay values, while overlay raw levels are retained.
   * Ordinary remote writes follow remoteWriteOverridesForce().
   */
  private readonly forced = new ForcePins();
  private readonly scenarioFaults = new Map<string, SignalOverlay>();
  private readonly raw = new Map<string, boolean | number>();
  private readonly scenarioFaultListeners = new Set<() => void>();
  private overlaySimTime = 0;
  private overlayPreviousTime = 0;
  private overlayClock: (() => number) | null = null;

  /** @internal Install/replace a transformation. Plugins use PluginSignalFacade.scenarioFaults. */
  setScenarioFault(name: string, entry: SignalOverlay): void {
    if (!this.acceptWrite(OVERLAY_WRITER)) return;
    if (this.overlayClock) this.setScenarioFaultTime(this.overlayClock());
    const value = this.getRaw(name);
    if (value === undefined) throw new Error(`Cannot overlay unknown signal "${name}"`);
    if (this.scenarioFaults.get(name) !== entry) this.forced.bump(name);
    this.raw.set(name, value);
    this.scenarioFaults.set(name, entry);
    // Pre-warm the identified writer at installation, outside the hot path.
    this._recordWriter(name, entry.writer ?? OVERLAY_WRITER, Date.now());
    this.applyScenarioFault(name, entry);
    this.notifyScenarioFaultsChanged();
  }

  /** @internal Restore raw unless operator-pinned. Plugins use PluginSignalFacade.scenarioFaults. */
  clearScenarioFault(name: string): void {
    if (!this.acceptWrite(OVERLAY_WRITER)) return;
    const entry = this.scenarioFaults.get(name);
    if (!this.scenarioFaults.delete(name)) return;
    this.forced.bump(name);
    const value = this.raw.get(name);
    this.raw.delete(name);
    if (value !== undefined && !this.forced.has(name)) {
      this._recordWriter(name, entry?.writer ?? OVERLAY_WRITER, Date.now());
      this._apply(name, value, entry?.writer ?? OVERLAY_WRITER);
    }
    this.notifyScenarioFaultsChanged();
  }

  getRaw(name: string): boolean | number | undefined {
    // Text signals are never overlaid; their controller level is not a raw boolean/number level.
    const value = this.raw.get(name) ?? this.byName.get(name);
    return typeof value === 'string' ? undefined : value;
  }

  private readonly rawListeners = new Map<string, Set<() => void>>();
  private readonly rawListenerRefs = new Set<{ name: string; set: Set<() => void> }>();
  private readonly rawBatchNames: string[] = [];
  /** Observe controller levels even when an overlay keeps the effective level unchanged. */
  subscribeRaw(name: string, listener: () => void): () => void {
    let listeners = this.rawListeners.get(name);
    if (!listeners) { listeners = new Set(); this.rawListeners.set(name, listeners); }
    const ref = { name, set: listeners };
    let previous = this.getRaw(name);
    const notify = () => {
      const value = this.getRaw(ref.name);
      if (value === previous) return;
      previous = value; listener();
    };
    listeners.add(notify);
    this.rawListenerRefs.add(ref);
    const off = this.subscribe(name, notify);
    return () => {
      off(); ref.set.delete(notify); this.rawListenerRefs.delete(ref);
      if (!ref.set.size && this.rawListeners.get(ref.name) === ref.set) this.rawListeners.delete(ref.name);
    };
  }

  isScenarioFaulted(name: string): boolean {
    return this.scenarioFaults.has(name);
  }

  /** Structural changes and raw writes that change the next transition deadline. */
  onScenarioFaultsChanged(fn: () => void): () => void {
    this.scenarioFaultListeners.add(fn);
    return () => { this.scenarioFaultListeners.delete(fn); };
  }

  /** Read-only scheduling seam. The transformations themselves own their state. */
  getScenarioFaults(): ReadonlyMap<string, SignalOverlay> { return this.scenarioFaults; }

  /** Fixed-update/DES clock seam; time is absolute simulation seconds. */
  updateScenarioFaults(simTime: number): void {
    if (this.writeGate) return;
    this.setScenarioFaultTime(simTime);
    if (this.scenarioFaults.size === 0) return;
    this.scenarioFaults.forEach(this.advanceScenarioFault);
  }

  /** @internal Clock sync without publishing values; rewind rebases pending deadlines. */
  setScenarioFaultTime(simTime: number): void {
    this.overlayPreviousTime = this.overlaySimTime;
    this.overlaySimTime = simTime;
    if (simTime < this.overlayPreviousTime) this.scenarioFaults.forEach(this.rebaseScenarioFault);
  }

  /** @internal DES writes (including UI writes between events) use the manager clock. */
  useScenarioFaultClock(clock: () => number): () => void {
    const previousClock = this.overlayClock;
    if (previousClock) this.setScenarioFaultTime(previousClock());
    const previousTime = this.overlaySimTime;
    this.overlayClock = clock;
    this.switchScenarioFaultTime(clock());
    return () => {
      if (this.overlayClock !== clock) return;
      this.setScenarioFaultTime(clock());
      this.overlayClock = previousClock;
      this.switchScenarioFaultTime(previousClock ? previousClock() : previousTime);
    };
  }

  /** Changing clock domains preserves remaining durations in either direction. */
  private switchScenarioFaultTime(simTime: number): void {
    this.overlayPreviousTime = this.overlaySimTime;
    this.overlaySimTime = simTime;
    this.scenarioFaults.forEach(this.rebaseScenarioFault);
    if (this.scenarioFaults.size > 0) this.notifyScenarioFaultsChanged();
  }

  /** @internal Prepared DES restore: no transform, notification, force sink or clock rebasing. */
  restoreScenarioFaultsSilently(raw: ReadonlyMap<string, boolean | number>, simTime: number): void {
    if (!this.acceptWrite(OVERLAY_WRITER)) return;
    this.raw.clear();
    raw.forEach((value, name) => this.raw.set(name, value));
    this.overlayPreviousTime = this.overlaySimTime = simTime;
  }

  // Cached callback avoids iterator/closure allocation on every fixed update.
  private readonly rebaseScenarioFault = (entry: SignalOverlay): void => {
    entry.rebaseTime?.(this.overlayPreviousTime, this.overlaySimTime);
  };

  private readonly advanceScenarioFault = (entry: SignalOverlay, name: string): void => {
    if (entry.nextTransition(this.overlaySimTime) <= this.overlaySimTime) this.applyScenarioFault(name, entry, false);
  };

  private applyScenarioFault(name: string, entry: SignalOverlay, syncClock = true): void {
    if (syncClock && this.overlayClock) this.setScenarioFaultTime(this.overlayClock());
    const value = this.raw.get(name);
    if (value === undefined) return;
    const effective = entry.transform(value, this.overlaySimTime);
    if (!this.forced.has(name)) {
      this._recordWriter(name, entry.writer ?? OVERLAY_WRITER, Date.now());
      this._apply(name, effective, entry.writer ?? OVERLAY_WRITER);
    }
  }

  private notifyScenarioFaultsChanged(): void {
    for (const fn of this.scenarioFaultListeners) fn();
  }
  /** Listeners notified whenever the forced SET changes (force/unforce), not on every value tick. */
  private forceListeners = new Set<() => void>();
  /**
   * Optional write-back sink. When set (e.g. by a CONNECT/PLC adapter), every
   * force/unforce is forwarded so the value can be pushed back to the gateway.
   * `value === null` means "released". Local-only forcing leaves this null.
   */
  private forceSink: ((name: string, value: SignalValue | null) => void) | null = null;

  /**
   * Last genuine adapter/simulation write in milliseconds. _apply(), forces and
   * overlay transitions never refresh liveness.
   */
  private lastUpdateTs = new Map<string, number>();
  /** Reverse index name → path, populated on registration (mirror of `pathToName`). */
  private nameToPath = new Map<string, string>();
  /**
   * Canonical owner paths from register(), excluding suffixes and aliases.
   * Multiple model/interface owners may share a name; unregisterPath() removes
   * the name only after the last owner leaves.
   */
  private pathsByName = new Map<string, Set<string>>();
  /** plan-589 spike: listeners of {@link onCatalogChanged}. */
  private catalogListeners = new Set<(change: SignalCatalogChange) => void>();
  /**
   * Per-new-name notifications from register(), separate from editor catalog
   * waves. Subscribe only while awaiting late registration; an empty set costs
   * register() one size check.
   */
  private signalAddedListeners = new Set<(name: string) => void>();
  /**
   * Interface-injected source connection lookup; keeps the engine independent
   * of connect-store and interface-manager.
   */
  private connectionProvider?: (source: string) => boolean;
  /** Full provider identities and their currently discovered signal names. */
  private providerRefs = new Map<string, Omit<SignalSourceRef, 'signal'>>();
  private providerSignals = new Map<string, Set<string>>();
  private providersBySignal = new Map<string, Set<string>>();
  private providerConnected = new Map<string, boolean>();
  /** Initial snapshots are levels, not process edges (plan-2283 R2-2). */
  private interfaceSynchronized = new Map<string, boolean>();
  /**
   * Phase-0 shadow inventory. Nested maps avoid a composite-key allocation on
   * repeated writes; allocations occur only when a new (signal, writer) pair
   * is observed.
   */
  private writerInventory = new Map<string, Map<string, WriterInventoryEntry>>();
  /**
   * Phase-4 shadow-gate conflict log — same dedup infrastructure as the writer
   * inventory (nested maps slotKey → writerId → reason, no composite-key
   * allocation on repeated conflicting writes). Additive: existing inventory
   * entries and assertions are untouched.
   */
  private writeConflicts = new Map<string, Map<string, Map<string, WriteConflict>>>();
  /**
   * Write-gate mode (plan-320 Phase 4). Default 'shadow': conflicts are only
   * recorded, nothing is rejected. 'enforce' rejects classified writers whose
   * write contradicts the slot authority — `unknown` writers are NEVER
   * rejected, only recorded (raw store API stays legacy-compatible).
   */
  signalWriteGate: SignalWriteGateMode = 'shadow';

  /** Current version — changes only when signal values actually change. */
  get version(): number { return this._version; }

  /** Number of writes rejected because the value kind contradicts the signal type. */
  get rejectedKind(): number { return this._rejectedKind; }

  /**
   * Create a facade with stable writer identity. The handle delegates to the
   * same authority gate as raw writes; it grants no additional permissions.
   */
  createWriter(
    writerId: string,
    writerKind: SignalWriterKind,
    options: SignalWriterOptions = {},
  ): SignalWriter {
    if (!writerId) throw new Error('SignalStore writerId must not be empty');
    return new SignalWriterHandle(this, {
      writerId,
      writerKind,
      slotContext: options.slotContext,
    });
  }

  /** Return a snapshot of the deduplicated runtime writer inventory. */
  getWriterInventory(): WriterInventoryEntry[] {
    const result: WriterInventoryEntry[] = [];
    for (const writers of this.writerInventory.values()) {
      for (const entry of writers.values()) result.push({ ...entry });
    }
    return result;
  }

  /** Reset Phase-0 shadow telemetry without changing any signal values.
   *  Also clears the Phase-4 conflict log (same telemetry infrastructure). */
  resetWriterInventory(): void {
    this.writerInventory.clear();
    this.writeConflicts.clear();
  }

  /** Snapshot of the deduplicated write-authority conflicts (Phase-4 shadow gate). */
  getWriteConflicts(): WriteConflict[] {
    const result: WriteConflict[] = [];
    for (const writers of this.writeConflicts.values()) {
      for (const reasons of writers.values()) {
        for (const entry of reasons.values()) result.push({ ...entry });
      }
    }
    return result;
  }

  /**
   * UI-only authority query: allowed means a write takes effect now. Reasons
   * are authority-forced, authority-bound or authority-remote, distinct from
   * slot availability. The write path uses the allocation-free scalar gate.
   */
  canWriteSlot(
    slotId: SlotId,
    writer: Pick<SignalWriter, 'writerId' | 'writerKind'>,
  ): { allowed: boolean; reason: string } {
    // Thin UI wrapper (plan-353 NFR): the DECISION is the allocation-free
    // scalar below; the object is created here, at the UI boundary, and only
    // here. Nothing on the write path may call this method.
    const decision = this._decideAuthority(slotId, channelForSlot(slotId), writer);
    return { allowed: decisionAllows(decision), reason: decisionReason(decision) };
  }

  /**
   * Shared scalar decision for canWriteSlot() and _gateRejects(), allocation-free.
   * Aggregate the whole channel independently of slot order: forced wins; bound
   * control/unknown slots reject local-simulation writers; feedback-only bound
   * slots allow their component writer. Use slotId alone only without a channel.
   * Remote and force writers follow the ranking branches below.
   */
  private _decideAuthority(
    slotId: SlotId | undefined,
    channel: SignalChannelId | undefined,
    writer: Pick<SignalWriter, 'writerId' | 'writerKind'>,
  ): number {
    let hasForced = false;
    let hasBound = false;
    let hasBoundNonFeedback = false;

    // A channel force needs no binding — the store's force map is authoritative
    // at channel level (an operator can pin a signal nothing is bound to).
    if (channel !== undefined && this.forced.has(channel)) hasForced = true;

    if (channel !== undefined) {
      const slots = slotsForChannel(channel);
      // Single pass, NO early return: an early return is exactly the first-hit
      // bug F7 fixes — a `bound` slot registered before a `forced` one used to
      // hide it and mislabel the conflict.
      for (let i = 0; i < slots.length; i++) {
        const authority = getSlotAuthority(slots[i]);
        if (authority === 'forced') { hasForced = true; continue; }
        if (authority === 'bound') {
          hasBound = true;
          if (getSlotWriteRole(slots[i]) !== 'feedback') hasBoundNonFeedback = true;
        }
      }
    }
    if (slotId !== undefined && channel === undefined) {
      // Slot without a channel (direct-property command slots): fall back to
      // the slot's own claim so those rows still get a truthful answer.
      const authority = getSlotAuthority(slotId);
      if (authority === 'forced') hasForced = true;
      else if (authority === 'bound') {
        hasBound = true;
        if (getSlotWriteRole(slotId) !== 'feedback') hasBoundNonFeedback = true;
      }
    }

    if (writer.writerKind === 'remote') {
      // Upstream layer: strict ranking passes through a force, legacy does not.
      if (hasForced && !remoteWriteOverridesForce()) return DEC_DENY_FORCED;
      return DEC_OK;
    }
    if (writer.writerId === FORCE_WRITER.writerId) {
      // Forcing itself always lands — but a strict remote owner overrides it.
      return remoteWriteOverridesForce() ? DEC_ALLOW_REMOTE : DEC_OK;
    }
    if (hasForced) return DEC_DENY_FORCED;
    if (hasBound) {
      if (writer.writerId === SIGNAL_BINDING_RELAY_WRITER_ID) return DEC_OK;
      if (isLocalSimKind(writer.writerKind)) {
        // F6: a bound FEEDBACK slot is still written by its component — the
        // binding reports that value onwards, it does not produce it. Only a
        // command slot (or an underived one) displaces the local writer.
        return hasBoundNonFeedback ? DEC_DENY_BOUND : DEC_OK;
      }
      // Operator-style writers (hmi/mcp/debug/...) land now but the relay stays
      // authoritative — advisory reason, not a rejection.
      return DEC_ADVISORY_BOUND;
    }
    return DEC_OK;
  }

  // ── Name-based access (primary) ──

  /** Get raw value by name (undefined if not registered). */
  get(name: string): SignalValue | undefined {
    return this.byName.get(name);
  }

  /** Get PLC type by signal name (e.g. 'PLCOutputBool'). Returns undefined if unknown. */
  getType(name: string): string | undefined {
    return this.typeByName.get(name);
  }

  /** The CONNECT plugin owns this read-only projection until model detach. */
  private readonly plcListeners = new Set<() => void>();
  onPlcIndexChanged(cb: () => void): () => void {
    this.plcListeners.add(cb);
    return () => { this.plcListeners.delete(cb); };
  }
  setPlcIndex(index: PlcIndex | undefined): void {
    if (this.plcIndex === index) return;
    this.plcIndex = index;
    for (const refresh of this.plcListeners) refresh();
  }
  plcMeta(name: string) { return this.plcIndex?.selected(name); }
  plcSources(name: string) { return this.plcIndex?.candidates(name) ?? []; }
  modelMeta(name: string): Readonly<ModelMeta> | undefined { return this.metaByName.get(name)?.model; }
  sourceMeta(name: string): Readonly<SourceMeta> | undefined { return this.metaByName.get(name)?.fmu; }
  labelOf(name: string, nodeName?: string): string {
    const model = this.modelMeta(name);
    return labelOf(name, nodeName ?? model?.nodeName ?? this.getPath(name)?.split('/').pop(), model, this.plcMeta(name), this.sourceMeta(name));
  }
  unitOf(name: string): string | undefined { return unitOf(this.modelMeta(name), this.sourceMeta(name)); }

  setModelMeta(name: string, model: ModelMeta): void {
    if (name) this.metaByName.set(name, { ...this.metaByName.get(name), model: { ...model } });
  }
  setSourceMeta(name: string, fmu: SourceMeta): void {
    if (name) this.metaByName.set(name, { ...this.metaByName.get(name), fmu: { ...fmu } });
  }
  setSignalMeta(name: string, meta: LocalMeta): void {
    if (name) this.metaByName.set(name, mergeLocalMeta(this.metaByName.get(name), meta));
  }
  clearSignalMetaField(name: string, field: keyof LocalMeta): void {
    const owned = this.metaByName.get(name);
    if (!owned) return;
    clearLocalField(owned, field);
    if (!owned.model && !owned.fmu) this.metaByName.delete(name);
  }
  getSignalMeta(name: string): SignalMeta | undefined {
    return signalMetaView(this.modelMeta(name), this.plcMeta(name), this.sourceMeta(name));
  }

  /** Get as boolean by name (false if not set). */
  getBool(name: string): boolean {
    const v = this.byName.get(name);
    return typeof v === 'boolean' ? v : false;
  }

  /** Get as float by name (0 if not set). */
  getFloat(name: string): number {
    const v = this.byName.get(name);
    return typeof v === 'number' ? v : 0;
  }

  /** Get as int by name (0 if not set, truncated). */
  getInt(name: string): number {
    const v = this.byName.get(name);
    return typeof v === 'number' ? Math.trunc(v) : 0;
  }

  /** Get text by name or hierarchy path (empty string for a missing or non-text value). */
  getText(name: string): string {
    const value = this.byName.get(name) ?? this.getByPath(name);
    return typeof value === 'string' ? value : '';
  }

  /** Effective text limit in UTF-16 units, including the infrastructure cap. */
  getTextLimit(name: string): number {
    const limit = this.textMax.get(name) ?? 0;
    return limit > 0 ? Math.min(Math.floor(limit), SIGNAL_TEXT_HARD_LIMIT) : SIGNAL_TEXT_HARD_LIMIT;
  }

  /** Update a text signal's UTF-16 limit and immediately clamp its value and force pin. */
  setTextLimit(name: string, maxUnits: number): void {
    this.textMax.set(name, maxUnits);
    if (this.writeGate) return;
    if (!this.textNames.has(name)) return;
    const forced = this.forced.get(name);
    let forceChanged = false;
    if (typeof forced === 'string') {
      const value = this._clampText(name, forced);
      if (value !== forced) {
        this.forced.set(name, value);
        forceChanged = true;
      }
    }
    const current = this.byName.get(name);
    if (typeof current === 'string') this._apply(name, this._clampText(name, current));
    if (forceChanged) {
      this.forceSink?.(name, this.forced.get(name)!);
      this._notifyForce();
    }
  }

  private _clampText(name: string, value: string): string {
    const result = clampText(value, this.textMax.get(name) ?? 0);
    if (result.truncated && !this.truncatedText.has(name)) {
      this.truncatedText.add(name);
      reportProblem({
        id: `signal-text-truncated:${name}`,
        code: 'signal-text-truncated',
        severity: 'warning',
        title: `Signal "${name}" text was truncated`,
        detail: `Text for signal "${name}" exceeded its UTF-16 code unit limit and was truncated to ${result.value.length} units.`,
        nodePath: this.nameToPath.get(name),
      });
    }
    return result.value;
  }

  private _rejectKind(name: string): undefined {
    this._rejectedKind++;
    debug('signal', `Rejected value kind for signal "${name}" (${this.typeByName.get(name)})`);
    return undefined;
  }

  /** Validate at the write boundary; _apply remains independent of signal kinds. */
  private _prepareValue(name: string, value: SignalValue): SignalValue | undefined {
    // Numeric model without text signals: no per-value kind work at all.
    if (this.textNames.size === 0 && typeof value !== 'string') return value;
    if (this.textNames.has(name)) {
      return typeof value === 'string' ? this._clampText(name, value) : this._rejectKind(name);
    }
    if (typeof value === 'string' && this.typeByName.has(name)) return this._rejectKind(name);
    return value;
  }

  /**
   * Set value by name — only notifies listeners if value actually changes.
   * If the signal is currently forced, the incoming value is ignored (the
   * forced value is held). Use {@link forceSignal} to change a forced value.
   */
  set(
    name: string,
    value: SignalValue,
    now: number = Date.now(),
    writer: WriterIdentity = UNKNOWN_WRITER,
  ): void {
    this._setFromWriter(writer, name, value, now);
  }

  /** @internal Named-writer entry point used by SignalWriterHandle. */
  _setFromWriter(writer: WriterIdentity, name: string, value: SignalValue, now: number): void {
    const w = this.writeAttempts; w.begin();
    try { w.report(name, writer.writerId, writer.writerKind); this._setFromWriterCore(writer, name, value, now); } finally { w.end(); }
  }

  private _setFromWriterCore(writer: WriterIdentity, name: string, value: SignalValue, now: number): void {
    if (!this.acceptWrite(writer)) return;
    const prepared = this._prepareValue(name, value);
    if (prepared === undefined) return;
    value = prepared;
    this._recordWriter(name, writer, now);
    // A namespaced key (`DES:<component path>.state`) is a flat synthetic name, not a hierarchy path.
    if (name.includes('/') && !this.byName.has(name) && !NAMESPACED_KEY.test(name)) {
      console.warn(`[SignalStore] set() called with path "${name}" — use setByPath() for hierarchy paths`);
    }
    if (!this.writeGate && this.scenarioFaults.size > 0) {
      const entry = this.scenarioFaults.get(name);
      if (entry && typeof value !== 'string') {
        if (!this.forced.has(name) && this._gateRejects(name, writer)) return;
        if (this.overlayClock) this.setScenarioFaultTime(this.overlayClock());
        const rawChanged = this.raw.get(name) !== value;
        this.raw.set(name, value);
        const previousDue = entry.nextTransition(this.overlaySimTime);
        const effective = entry.transform(value, this.overlaySimTime);
        this.lastUpdateTs.set(name, now);
        if (!this.forced.has(name)) {
          this._recordWriter(name, OVERLAY_WRITER, now);
          this._apply(name, effective, OVERLAY_WRITER);
        } else {
          this._recordConflict(name, writer, 'authority-forced');
        }
        if (entry.nextTransition(this.overlaySimTime) !== previousDue) this.notifyScenarioFaultsChanged();
        if (rawChanged) this.rawListeners.get(name)?.forEach(listener => listener());
        return;
      }
    }
    if (!this.writeGate && this.forced.has(name)) {
      // Rare branch — the writerKind ranking check lives ONLY here (hot-path
      // rule: no authority lookup on ordinary writes). Under 'strict' ranking
      // with an active remote owner, a remote write passes THROUGH the force
      // (remote > forced): value and pin follow the remote authority.
      if (writer.writerKind === 'remote' && remoteWriteOverridesForce()) {
        this.forced.set(name, value);
        this.lastUpdateTs.set(name, now);
        this._apply(name, value, writer);
        // The force PIN changed — force subscribers (badges) must re-read it.
        // The forceSink is deliberately NOT invoked: the remote authority is
        // not an operator force action towards the gateway.
        this._notifyForce();
        return;
      }
      this._recordConflict(name, writer, 'authority-forced');
      return;  // forced value wins — drop interface update
    }
    if (!this.writeGate && this._gateRejects(name, writer)) return;
    // Stamp liveness in the genuine write path — NOT in _apply() (forceSignal()
    // also calls _apply(), and a forced dead signal must stay stale/no-source).
    this.lastUpdateTs.set(name, now);
    this._apply(name, value, writer);
  }

  /**
   * Allocation-free gate. Conflicting local-simulation writes record deduplicated
   * telemetry; enforce mode rejects classified writers. Repeated writes allocate
   * no decision objects or telemetry rows. See doc-signal-architecture.md.
   */
  private _gateRejects(name: string, writer: WriterIdentity): boolean {
    if (!isLocalSimKind(writer.writerKind)) return false;
    if (writer.writerId === SIGNAL_BINDING_RELAY_WRITER_ID) return false;
    const channel = name as SignalChannelId;
    const slots = slotsForChannel(channel);
    if (slots.length === 0) return false;

    // Rank the channel in ONE pass without an early return (plan-353 F7). The
    // old first-hit loop returned at the first claimed slot and always logged
    // 'authority-bound', so a `forced` slot registered after a `bound` one was
    // invisible AND misreported. Witnesses are captured per class so the
    // conflict row names the slot that actually decided.
    let forcedWitness: SlotId | undefined;
    let boundWitness: SlotId | undefined;
    let feedbackOnly = true;
    for (let i = 0; i < slots.length; i++) {
      const slotId = slots[i];
      const authority = getSlotAuthority(slotId);
      if (authority === 'forced') { if (forcedWitness === undefined) forcedWitness = slotId; continue; }
      if (authority === 'bound') {
        if (getSlotWriteRole(slotId) === 'feedback') continue;
        feedbackOnly = false;
        if (boundWitness === undefined) boundWitness = slotId;
      }
    }

    let witness: SlotId | undefined;
    let reason: string;
    if (forcedWitness !== undefined) {
      witness = forcedWitness;
      reason = 'authority-forced';
    } else if (!feedbackOnly && boundWitness !== undefined) {
      witness = boundWitness;
      reason = 'authority-bound';
    } else {
      // Nothing contests this write: no claim at all, or every bound slot on
      // the channel is a FEEDBACK slot, which the component legitimately writes
      // (F6). Not a conflict, so nothing is logged either — the shadow log must
      // not fill up with the case the plan just declared correct.
      return false;
    }

    this._recordConflict(witness, writer, reason);
    // Enforce is prepared but never rejects unknown writers (raw legacy API):
    // a classified writer that still carries the legacy id must not vanish
    // silently once the gate goes hot.
    return this.signalWriteGate === 'enforce' && writer.writerId !== UNKNOWN_WRITER.writerId;
  }

  /** Dedup-record one (slotKey, writer, reason) conflict — nested maps, no
   *  composite-key allocation on repeated conflicting writes. */
  private _recordConflict(
    slotKey: string,
    writer: WriterIdentity,
    reason: string,
  ): void {
    let writers = this.writeConflicts.get(slotKey);
    if (!writers) {
      writers = new Map();
      this.writeConflicts.set(slotKey, writers);
    }
    let reasons = writers.get(writer.writerId);
    if (!reasons) {
      reasons = new Map();
      writers.set(writer.writerId, reasons);
    }
    const existing = reasons.get(reason);
    if (existing) {
      existing.writeCount++;
      return;
    }
    reasons.set(reason, {
      slotId: slotKey,
      writerId: writer.writerId,
      writerKind: writer.writerKind,
      reason,
      writeCount: 1,
    });
  }

  /** Write a value + notify listeners (force-bypass). Returns true if the value actually changed. */
  private _apply(name: string, value: SignalValue, writer?: WriterIdentity): boolean {
    this.appliedWrites.notify(name, writer);
    const old = this.byName.get(name);
    if (old === value) return false;
    this.byName.set(name, value);
    this._version++;
    if (isDebugEnabled('signal')) debugVerbose('signal', `set "${name}" = ${value} (was ${old})`);
    const subs = this.listeners.get(name);
    if (subs) { const prev = this._chgWriter; if (this._attrib !== 0) this._chgWriter = writer ?? null; for (const cb of subs) cb(value); this._chgWriter = prev; }
    if (this.writeObservers.size !== 0) {
      const batch = new Map([[name, this.byName.get(name) ?? value]]);
      for (const cb of this.writeObservers) cb(batch);
    }
    return true;
  }

  /** Observe accepted value writes without generating phantom value-change events.
   * Used for ownership hand-back: a local writer can resume with the same level. */
  subscribeAppliedWrite(name: string, callback: (writer: WriterIdentity | undefined) => void): () => void {
    return this.appliedWrites.subscribe(name, callback);
  }

  /** plan-2467: count a consumer of {@link changeWriter} (signal trace); `false` releases it. */
  attributeChanges(on: boolean): void { this._attrib = Math.max(0, this._attrib + (on ? 1 : -1)); }
  /** The writer of the change being notified right now; null when unknown or attribution is off. */
  changeWriter(): WriterIdentity | null { return this._chgWriter; }

  /**
   * Re-notify subscribers without changing the value, version or liveness
   * timestamp. The forced value wins over the stored value, so this bypasses
   * only equality suppression and remains safe during an operator force.
   */
  redispatch(name: string): boolean {
    const value = this.forced.get(name) ?? this.byName.get(name);
    if (value === undefined) return false;
    const subs = this.listeners.get(name);
    if (subs) {
      for (const cb of subs) cb(value);
    }
    return true;
  }

  /**
   * Subscribe by name. The unsubscribe reference follows renameSignal(), so
   * cleanup still works after renaming.
   */
  subscribe(name: string, cb: (value: SignalValue) => void): () => void {
    let subs = this.listeners.get(name);
    if (!subs) {
      subs = new Set();
      this.listeners.set(name, subs);
    }
    subs.add(cb);
    const ref: ListenerRef = { name, set: subs };
    let refs = this.listenerRefs.get(name);
    if (!refs) { refs = new Set(); this.listenerRefs.set(name, refs); }
    refs.add(ref);
    return () => {
      ref.set.delete(cb);
      const current = this.listenerRefs.get(ref.name);
      if (current) {
        current.delete(ref);
        if (current.size === 0) this.listenerRefs.delete(ref.name);
      }
      if (ref.set.size === 0 && this.listeners.get(ref.name) === ref.set) {
        this.listeners.delete(ref.name);
      }
    };
  }

  // ── Force / override (operator pin) ──

  /**
   * Apply an operator pin immediately, in either PLC direction. Overlays keep
   * sampling raw values beneath the pin; ordinary remote writes follow ranking.
   */
  forceSignal(name: string, value: SignalValue): void {
    const w = this.writeAttempts; w.begin();
    try { w.report(name, FORCE_WRITER.writerId, FORCE_WRITER.writerKind); this.forceSignalCore(name, value); } finally { w.end(); }
  }

  private forceSignalCore(name: string, value: SignalValue): void {
    if (!this.acceptWrite(FORCE_WRITER)) return;
    const prepared = this._prepareValue(name, value);
    if (prepared === undefined) return;
    value = prepared;
    this._recordWriter(name, FORCE_WRITER, Date.now());
    this.forced.set(name, value);
    this._apply(name, value, FORCE_WRITER);
    this.forceSink?.(name, value);
    this._notifyForce();
  }

  /** Release a forced signal so interface updates flow again. No-op if not forced. */
  unforce(name: string): void {
    if (!this.acceptWrite(FORCE_WRITER)) return;
    if (!this.forced.delete(name)) return;
    this.forceSink?.(name, null);
    const entry = this.scenarioFaults.get(name);
    if (entry) this.applyScenarioFault(name, entry);
    this._notifyForce();
  }

  /** Release all forced signals. */
  unforceAll(): void {
    if (!this.acceptWrite(FORCE_WRITER)) return;
    if (this.forced.size === 0) return;
    const names = [...this.forced.keys()];
    this.forced.clear();
    for (const n of names) {
      this.forceSink?.(n, null);
      const entry = this.scenarioFaults.get(n);
      if (entry) this.applyScenarioFault(n, entry);
    }
    this._notifyForce();
  }

  /** Counts force and fault changes so test scopes can detect foreign writers. */
  forceRevision(name: string): number { return this.forced.revisionOf(name); }

  /** True if the signal is currently forced. */
  isForced(name: string): boolean {
    return this.forced.has(name);
  }

  /** The forced value for a signal, or undefined if not forced. */
  getForcedValue(name: string): SignalValue | undefined {
    return this.forced.get(name);
  }

  /** Number of currently forced signals. */
  /** Replace snapshot values, bypassing live writer authority and external sinks. */
  replaceSnapshotValues(values: ReadonlyMap<string, SignalValue>): void {
    if (!this.acceptWrite(UNKNOWN_WRITER)) return;
    for (const name of this.byName.keys()) if (!values.has(name)) this.byName.delete(name);
    for (const [name, value] of values) this._apply(name, value);
  }

  /** Restore pins without invoking external force sinks. */
  replaceForcePins(pins: ReadonlyMap<string, SignalValue>): void {
    if (!this.acceptWrite(FORCE_WRITER)) return;
    this.forced.replace(pins);
  }

  get forcedCount(): number {
    return this.forced.size;
  }

  /** Snapshot of all forced signals (name → forced value). */
  getForced(): Map<string, SignalValue> {
    return new Map(this.forced);
  }

  /**
   * Subscribe to changes of the forced SET (a signal forced or released).
   * Fires on force/unforce/unforceAll — not on ordinary value ticks.
   * Returns an unsubscribe function.
   */
  subscribeForce(cb: () => void): () => void {
    this.forceListeners.add(cb);
    return () => { this.forceListeners.delete(cb); };
  }

  /**
   * Register a write-back sink invoked on every force/unforce
   * (`value === null` = released). Adapters (CONNECT/PLC) use this to push the
   * forced value back to the gateway. Pass null to detach. Local-only forcing
   * needs no sink.
   */
  setForceSink(sink: ((name: string, value: SignalValue | null) => void) | null): void {
    this.forceSink = sink;
  }

  private _notifyForce(): void {
    for (const cb of this.forceListeners) cb();
  }

  // ── Activity / liveness ──

  /**
   * Legacy non-CONNECT adapters may supply liveness for their own source labels.
   * CONNECT uses provider identity exclusively, including topic and enablement.
   */
  setConnectionProvider(fn: (source: string) => boolean): void {
    this.connectionProvider = fn;
  }

  /**
   * Derive activity from the selected provider. Purely connection-based:
   * `stale` means the supplying interface is disconnected, never a stalled
   * value. `now` is accepted as the evaluation timestamp for a stable, testable
   * signature but is not needed by the connection-based derivation.
   */
  getActivity(
    name: string,
    now: number,
    mode: 'standalone' | 'live' | 'direct',
  ): SignalActivity {
    void now;
    const plc = this.plcMeta(name);
    const source = plc ? undefined : this.sourceMeta(name)?.source;
    const hasSource = !!plc || !!source;
    const sourceConnected = plc
      ? plc.enabled && this.isSignalProviderConnected(plc)
      : !!source && (this.connectionProvider?.(source) ?? false);
    const lastUpdateTs = this.lastUpdateTs.get(name);
    return deriveSignalActivity({ hasSource, sourceConnected, lastUpdateTs, mode });
  }

  /**
   * Timestamp (ms) of the last real adapter/sim write for a signal, or undefined
   * if it has never been written. Used by the HMI to render the "stale Ns" age.
   */
  getLastUpdateTs(name: string): number | undefined {
    return this.lastUpdateTs.get(name);
  }

  // â”€â”€ Provider provenance / liveness â”€â”€

  /** Register that one full provider key exposes a signal name. */
  registerSignalProvider(source: SignalSourceRef, connected?: boolean): void {
    const key = signalProviderKey(source);
    this.providerRefs.set(key, { interfaceId: source.interfaceId, topic: source.topic });
    let signals = this.providerSignals.get(key);
    if (!signals) { signals = new Set(); this.providerSignals.set(key, signals); }
    signals.add(source.signal);
    let providers = this.providersBySignal.get(source.signal);
    if (!providers) { providers = new Set(); this.providersBySignal.set(source.signal, providers); }
    providers.add(key);
    if (connected !== undefined) this.providerConnected.set(key, connected);
    else if (!this.providerConnected.has(key)) this.providerConnected.set(key, false);
  }

  /** Update connection state without removing discovery metadata. */
  setSignalProviderConnected(
    provider: Pick<SignalSourceRef, 'interfaceId' | 'topic'>,
    connected: boolean,
  ): void {
    const key = signalProviderKey(provider);
    this.providerRefs.set(key, { interfaceId: provider.interfaceId, topic: provider.topic });
    this.providerConnected.set(key, connected);
  }

  /** Remove one provider key and all reverse-index entries it owns. */
  unregisterSignalProvider(provider: Pick<SignalSourceRef, 'interfaceId' | 'topic'>): void {
    const key = signalProviderKey(provider);
    const signals = this.providerSignals.get(key);
    if (signals) {
      for (const signal of signals) {
        const providers = this.providersBySignal.get(signal);
        providers?.delete(key);
        if (providers?.size === 0) this.providersBySignal.delete(signal);
      }
    }
    this.providerSignals.delete(key);
    this.providerRefs.delete(key);
    this.providerConnected.delete(key);
  }

  /** Provider keys currently advertising a signal (full topic identity retained). */
  getSignalProviders(signal: string): SignalSourceRef[] {
    const result: SignalSourceRef[] = [];
    for (const key of this.providersBySignal.get(signal) ?? []) {
      const provider = this.providerRefs.get(key);
      if (provider) result.push({ ...provider, signal });
    }
    return result;
  }

  /** Allocation-free provider count for simulation hot paths. */
  getSignalProviderCount(signal: string): number {
    return this.providersBySignal.get(signal)?.size ?? 0;
  }

  /** Interface lifecycle supplies this independently of provider discovery. */
  setInterfaceSynchronized(interfaceId: string, synchronized: boolean): void {
    this.interfaceSynchronized.set(interfaceId, synchronized);
  }

  private transport: undefined | { id: string; providers: Set<string> };
  setProviderTransport(id: string | undefined, providers: readonly string[]): void {
    this.transport = id ? { id, providers: new Set(providers) } : undefined;
  }

  isInterfaceSynchronized(interfaceId: string): boolean {
    const direct = this.interfaceSynchronized.get(interfaceId);
    if (!this.transport) return direct !== false;
    if (!this.transport.providers.has(interfaceId)) return direct === true;
    return direct !== false && this.interfaceSynchronized.get(this.transport.id) === true;
  }

  /** Allocation-free exact provider lookup for simulation hot paths. */
  hasSignalProviderByParts(interfaceId: string, topic: string | undefined, signal: string): boolean {
    const key = `${interfaceId}\u0000${topic ?? ''}`;
    return this.providerSignals.get(key)?.has(signal) ?? false;
  }

  /** Allocation-free exact connection lookup for simulation hot paths. */
  isSignalProviderConnectedByParts(interfaceId: string, topic?: string): boolean {
    return this.providerConnected.get(`${interfaceId}\u0000${topic ?? ''}`) ?? false;
  }

  hasSignalProvider(source: SignalSourceRef): boolean {
    return this.providerSignals.get(signalProviderKey(source))?.has(source.signal) ?? false;
  }

  isSignalProviderConnected(source: Pick<SignalSourceRef, 'interfaceId' | 'topic'>): boolean {
    return this.providerConnected.get(signalProviderKey(source)) ?? false;
  }

  /** Number of known full provider keys (test aid + legacy compatibility gate). */
  get signalProviderCount(): number {
    return this.providerRefs.size;
  }

  // ── Path-based access (secondary) ──

  /**
   * Resolve a path to its registered signal name, handling:
   * - Exact match (fast path)
   * - Space→underscore normalization (Three.js GLTF loader sanitizes names)
   * - Suffix matching (C# paths omit GLB root node prefix)
   * Results are cached so suffix scans only happen once per unique path.
   */
  private _resolvePath(path: string): string | undefined {
    // Callers pass slot values straight from component data; a non-string must not throw below.
    if (typeof path !== 'string') return undefined;
    // Fast path: exact match (covers pre-resolved paths from NodeRegistry.resolve())
    const direct = this.pathToName.get(path);
    if (direct !== undefined) return direct;

    // Check cache (avoids repeated suffix scans at runtime)
    if (this.resolveCache.has(path)) {
      return this.resolveCache.get(path) ?? undefined;
    }

    // Normalize spaces → underscores (Three.js GLTF sanitization)
    const normalized = path.replace(/ /g, '_');
    if (normalized !== path) {
      const normResult = this.pathToName.get(normalized);
      if (normResult !== undefined) {
        this.resolveCache.set(path, normResult);
        return normResult;
      }
    }

    // Suffix match: C# paths may omit root node prefix
    const searchPath = normalized !== path ? normalized : path;
    for (const [registeredPath, name] of this.pathToName) {
      if (registeredPath.endsWith('/' + searchPath)) {
        this.resolveCache.set(path, name);
        return name;
      }
    }

    this.resolveCache.set(path, null);
    return undefined;
  }

  /** Get raw value by hierarchy path (undefined if not registered). */
  getByPath(path: string): SignalValue | undefined {
    const name = this._resolvePath(path);
    return name !== undefined ? this.byName.get(name) : undefined;
  }

  /** Get as boolean by path (false if not set). */
  getBoolByPath(path: string): boolean {
    const v = this.getByPath(path);
    return typeof v === 'boolean' ? v : false;
  }

  /** Get as float by path (0 if not set). */
  getFloatByPath(path: string): number {
    const v = this.getByPath(path);
    return typeof v === 'number' ? v : 0;
  }

  /** Get as int by path (0 if not set, truncated). */
  getIntByPath(path: string): number {
    const v = this.getByPath(path);
    return typeof v === 'number' ? Math.trunc(v) : 0;
  }

  /** Set value by hierarchy path. */
  setByPath(
    path: string,
    value: SignalValue,
    now: number = Date.now(),
    writer: WriterIdentity = UNKNOWN_WRITER,
  ): void {
    this._setByPathFromWriter(writer, path, value, now);
  }

  /** @internal Named-writer path entry point used by SignalWriterHandle. */
  _setByPathFromWriter(
    writer: WriterIdentity,
    path: string,
    value: SignalValue,
    now: number,
  ): void {
    const name = this._resolvePath(path);
    if (name !== undefined) {
      this.set(name, value, now, writer);
    } else {
      if (!this.acceptWrite(writer)) return;
      debug('signal', `setByPath: path NOT found "${path}"`);
    }
  }

  /** Subscribe to value changes by path. Returns unsubscribe function. */
  subscribeByPath(path: string, cb: (value: SignalValue) => void): () => void {
    const name = this._resolvePath(path);
    if (name !== undefined) {
      return this.subscribe(name, cb);
    }
    // Path not yet registered — return no-op unsubscribe
    debug('signal', `subscribeByPath: path NOT found "${path}" — subscription will be no-op`);
    return () => {};
  }

  /** Resolve a path to its signal name (or undefined if not registered). */
  nameForPath(path: string): string | undefined {
    return this._resolvePath(path);
  }

  /**
   * Exact canonical-path lookup: no normalization, suffix scan or cache write.
   * Use for arbitrary scene nodes to avoid nameForPath()'s full scan and
   * negative-cache entries for plain geometry.
   */
  exactNameForPath(path: string): string | undefined {
    return this.pathToName.get(path);
  }

  /** Resolve a signal name to its registered path (or undefined if unknown). */
  getPath(name: string): string | undefined {
    return this.nameToPath.get(name);
  }

  // ── Bulk operations ──

  /**
   * Bulk set by name — all values are updated first, then all listeners are notified.
   * This ensures that a listener for signal A can see signal B's new value
   * (batch semantics: all values are consistent before any notification fires).
   */
  setMany(
    updates: Record<string, SignalValue>,
    now: number = Date.now(),
    writer: WriterIdentity = UNKNOWN_WRITER,
  ): void {
    this._setManyFromWriter(writer, updates, now);
  }

  /** @internal Named-writer bulk entry point used by SignalWriterHandle. */
  _setManyFromWriter(writer: WriterIdentity, updates: Record<string, SignalValue>, now: number): void {
    const w = this.writeAttempts; w.begin();
    try { this._setManyFromWriterCore(writer, updates, now); } finally { w.end(); }
  }

  private _setManyFromWriterCore(writer: WriterIdentity, updates: Record<string, SignalValue>, now: number): void {
    if (!this.acceptWrite(writer)) {
      for (const name in updates) this.writeAttempts.report(name, writer.writerId, writer.writerKind);
      return;
    }
    // Scratch arrays instead of per-batch `{name,value}` objects — this is the
    // adapter flush path (runs up to per-tick under CONNECT push). A re-entrant
    // setMany (from a listener) falls back to fresh local arrays.
    const reentrant = this._setManyActive;
    const changedNames: string[] = reentrant ? [] : this._setManyNames;
    const changedValues: (SignalValue)[] = reentrant ? [] : this._setManyValues;
    const rawChangedNames = reentrant ? [] : this.rawBatchNames;
    const accepted: string[] = reentrant ? [] : this._setManyAccepted;
    accepted.length = 0;
    rawChangedNames.length = 0;
    changedNames.length = 0;
    changedValues.length = 0;
    let forcePinsChanged = false;
    let scenarioFaultsChanged = false;
    this._setManyActive = true;
    try {
      for (const name in updates) {
        this.writeAttempts.report(name, writer.writerId, writer.writerKind);
        this._recordWriter(name, writer, now);
        let value = updates[name];
        if (!this.writeGate && this.scenarioFaults.size > 0) {
          const entry = this.scenarioFaults.get(name);
          if (entry && typeof value !== 'string') {
            if (!this.forced.has(name) && this._gateRejects(name, writer)) continue;
            if (this.overlayClock) this.setScenarioFaultTime(this.overlayClock());
            if (this.rawListeners.size && this.raw.get(name) !== value) rawChangedNames.push(name);
            this.raw.set(name, value);
            const previousDue = entry.nextTransition(this.overlaySimTime);
            value = entry.transform(value, this.overlaySimTime);
            if (entry.nextTransition(this.overlaySimTime) !== previousDue) scenarioFaultsChanged = true;
            this.lastUpdateTs.set(name, now);
            if (this.forced.has(name)) {
              this._recordConflict(name, writer, 'authority-forced');
              continue;
            }
            this._recordWriter(name, OVERLAY_WRITER, now);
            if (this.appliedWrites.has(name)) accepted.push(name);
            if (this.byName.get(name) !== value) {
              this.byName.set(name, value);
              changedNames.push(name);
              changedValues.push(value);
            }
            continue;
          }
        }
        if (!this.writeGate && this.forced.has(name)) {
          // Same rare-branch ranking as _setFromWriter: strict remote passes
          // through the force (remote > forced), everything else is dropped.
          if (writer.writerKind === 'remote' && remoteWriteOverridesForce()) {
            const remoteValue = this._prepareValue(name, updates[name]);
            if (remoteValue === undefined) continue;
            this.forced.set(name, remoteValue);
            this.lastUpdateTs.set(name, now);
            forcePinsChanged = true;
            if (this.appliedWrites.has(name)) accepted.push(name);
            const oldValue = this.byName.get(name);
            if (oldValue !== remoteValue) {
              this.byName.set(name, remoteValue);
              changedNames.push(name);
              changedValues.push(remoteValue);
            }
            continue;
          }
          this._recordConflict(name, writer, 'authority-forced');
          continue;  // forced value wins — drop interface update
        }
        if (!this.writeGate && this._gateRejects(name, writer)) continue;
        // Text boundary: strings (or any batch while text signals exist) are checked/clamped here, in the same
        // pass; a purely numeric model pays one typeof and one size read per value.
        if (typeof value === 'string' || (this.textNames.size !== 0 && this.textNames.has(name))) {
          const prepared = this._prepareValue(name, value);
          if (prepared === undefined) continue;
          value = prepared;
        }
        // Stamp liveness even if the value did not change — the adapter still
        // supplied it this tick. `now` is computed once per batch (no per-entry
        // Date.now() in the hot path).
        this.lastUpdateTs.set(name, now);
        if (this.appliedWrites.has(name)) accepted.push(name);
        const old = this.byName.get(name);
        if (old === value) continue;
        this.byName.set(name, value);
        changedNames.push(name);
        changedValues.push(value);
      }
      if (changedNames.length > 0) this._version++;
      const prevWriter = this._chgWriter; if (this._attrib !== 0) this._chgWriter = writer;
      for (let i = 0; i < changedNames.length; i++) { const subs = this.listeners.get(changedNames[i]); if (subs) for (const cb of subs) cb(changedValues[i]); }
      this._chgWriter = prevWriter;
      for (let i = 0; i < accepted.length; i++) this.appliedWrites.notify(accepted[i], writer); // accepted members incl. unchanged levels, after the apply
      // Remote write-through moved force pins — notify force subscribers once
      // per batch (badges re-read the pinned value).
      if (forcePinsChanged) this._notifyForce();
      if (scenarioFaultsChanged) this.notifyScenarioFaultsChanged();
      for (const name of rawChangedNames) this.rawListeners.get(name)?.forEach(listener => listener());
      if (this.writeObservers.size !== 0 && changedNames.length > 0) {
        const batch = new Map<string, SignalValue>();
        for (let i = 0; i < changedNames.length; i++) batch.set(changedNames[i], this.byName.get(changedNames[i]) ?? changedValues[i]);
        for (const cb of this.writeObservers) cb(batch);
      }
    } finally {
      if (!reentrant) this._setManyActive = false;
    }
  }

  /** Scratch state for setMany (see above). */
  private _setManyActive = false;
  private readonly _setManyNames: string[] = [];
  private readonly _setManyAccepted: string[] = []; // accepted members with an applied-write observer
  private readonly _setManyValues: (SignalValue)[] = [];

  private _recordWriter(name: string, writer: WriterIdentity, now: number): void {
    let writers = this.writerInventory.get(name);
    if (!writers) {
      writers = new Map();
      this.writerInventory.set(name, writers);
    }
    const existing = writers.get(writer.writerId);
    if (existing) {
      existing.writeCount++;
      return;
    }
    const entry: WriterInventoryEntry = {
      signal: name,
      writerId: writer.writerId,
      writerKind: writer.writerKind,
      slotContext: writer.slotContext,
      firstSeenAt: now,
      writeCount: 1,
    };
    if (writer.writerId === 'unknown' && import.meta.env.DEV) {
      const stack = new Error('[SignalStore] unclassified raw write').stack;
      if (stack) Object.defineProperty(entry, 'stack', { value: stack, enumerable: true });
    }
    writers.set(writer.writerId, entry);
  }

  // ── Registration ──

  /**
   * Register a signal with initial value (does not trigger listeners).
   * @param name Signal name (Signal.Name if set, otherwise node name)
   * @param path Full hierarchy path
   * @param initialValue Default value
   */
  register(name: string, path: string, initialValue: SignalValue, plcType?: string): void {
    if (plcType) {
      if (plcType === 'PLCInputText' || plcType === 'PLCOutputText') {
        this.textNames.add(name);
        if (typeof initialValue === 'string') initialValue = this._clampText(name, initialValue);
      } else {
        this._clearTextState(name);
      }
    }
    // plan-673: "this name was not in the store a moment ago" — the one fact
    // a late-binding consumer needs (see {@link onSignalAdded}). Taken BEFORE
    // the insert, announced after the registration is complete.
    const isNewName = !this.byName.has(name);
    if (isNewName) {
      this.byName.set(name, initialValue);
    }
    // plan-589 spike: a path re-registered under ANOTHER name moves its
    // ownership — the previous name loses this owner (and is removed when it
    // was the last one, see `_releaseOwner`). Before, the previous name stayed
    // behind as a ghost whose `getPath()` pointed at a path that no longer
    // resolved to it (characterised in spike-589-signal-ist).
    const previous = this.pathToName.get(path);
    if (previous !== undefined && previous !== name && this.pathsByName.get(previous)?.has(path)) {
      this.pathToName.delete(path);
      this._releaseOwner(previous, path);
    }
    let owners = this.pathsByName.get(name);
    if (!owners) { owners = new Set(); this.pathsByName.set(name, owners); }
    owners.add(path);
    this.pathToName.set(path, name);
    this.nameToPath.set(name, path);
    if (plcType) this.typeByName.set(name, plcType);
    debug('signal', `register "${name}" path="${path}" initial=${initialValue}`);
    if (isNewName && this.signalAddedListeners.size > 0) this._notifySignalAdded(name);
  }

  /**
   * Subscribe while awaiting late registration, then release to keep register()
   * cheap. Fires per new name, not per value (use subscribe()). Listener errors
   * do not stop registration.
   */
  onSignalAdded(cb: (name: string) => void): () => void {
    this.signalAddedListeners.add(cb);
    return () => { this.signalAddedListeners.delete(cb); };
  }

  private _notifySignalAdded(name: string): void {
    for (const cb of [...this.signalAddedListeners]) {
      try { cb(name); } catch (e) { console.warn('[signal-store] signal-added listener failed:', e); }
    }
  }

  /**
   * Add a canonical owner without changing an existing preferred path. Last-owner
   * removal follows unregisterPath(), including interface ownership. Returns
   * false if the path is already claimed.
   */
  addOwnerPath(name: string, path: string, initialValue: SignalValue): boolean {
    if (!path || this.pathToName.has(path)) return false;
    if (!this.byName.has(name)) this.byName.set(name, initialValue);
    let owners = this.pathsByName.get(name);
    if (!owners) { owners = new Set(); this.pathsByName.set(name, owners); }
    owners.add(path);
    this.pathToName.set(path, name);
    if (!this.nameToPath.has(name)) this.nameToPath.set(name, path);
    this.resolveCache.delete(path);
    return true;
  }

  /**
   * Add a resolution alias for an existing signal. First path claim wins; unknown
   * signals are ignored. Unlike register(), this never changes nameToPath, so
   * historical spellings cannot become canonical.
   */
  registerPathAlias(name: string, aliasPath: string): boolean {
    if (!aliasPath || !this.byName.has(name)) return false;
    if (this.pathToName.has(aliasPath)) return false;
    this.pathToName.set(aliasPath, name);
    // The alias path may have been probed (and cached as "unknown") before it
    // existed — drop that negative entry so the alias resolves immediately.
    this.resolveCache.delete(aliasPath);
    debug('signal', `registerPathAlias "${name}" alias="${aliasPath}"`);
    return true;
  }

  // ── Indexing ──

  /**
   * Index proper path suffixes after registration. Incremental additions skip
   * indexed paths to avoid quadratic placement loading. Any removal forces a
   * full rebuild: a freed suffix may belong to another path (first claim wins).
   */
  buildIndex(): void {
    if (this._indexedAtRemovals !== this.pathToName.removals) {
      this._indexedPaths.clear();
      this._indexedAtRemovals = this.pathToName.removals;
    }
    const additions = new Map<string, string>();
    for (const [registeredPath, name] of this.pathToName) {
      if (this._indexedPaths.has(registeredPath)) continue;
      this._indexedPaths.add(registeredPath);
      const parts = registeredPath.split('/');
      for (let i = 1; i < parts.length; i++) {
        const suffix = parts.slice(i).join('/');
        // First-wins: skip if suffix already claimed by another signal
        if (!this.pathToName.has(suffix) && !additions.has(suffix)) {
          additions.set(suffix, name);
        }
      }
    }
    for (const [path, name] of additions) {
      this.pathToName.set(path, name);
    }
    // The added suffix keys are processed too in a full rebuild; theirs are
    // sub-suffixes of the same path, all present now — nothing left to add.
    for (const path of additions.keys()) this._indexedPaths.add(path);
    this.resolveCache.clear();
    if (additions.size > 0) {
      debug('signal', `buildIndex: added ${additions.size} suffix entries (${this.pathToName.size} total path mappings)`);
    }
  }

  /**
   * Update pathToName entries using an oldPath→newPath remap.
   * Call after kinematic re-parenting recomputes registry paths.
   */
  remapPaths(remap: Map<string, string>): number {
    let updated = 0;
    for (const [oldPath, newPath] of remap) {
      const name = this.pathToName.get(oldPath);
      if (name !== undefined) {
        this.pathToName.delete(oldPath);
        this.pathToName.set(newPath, name);
        const owners = this.pathsByName.get(name);
        if (owners?.delete(oldPath)) owners.add(newPath);
        // Keep the reverse index in sync — but only when the remapped entry is
        // the canonical registration (pathToName also holds suffix aliases).
        if (this.nameToPath.get(name) === oldPath) {
          this.nameToPath.set(name, newPath);
        }
        updated++;
      }
    }
    this.resolveCache.clear();
    if (updated > 0) {
      debug('signal', `remapPaths: updated ${updated} signal paths`);
    }
    return updated;
  }

  // ── Ownership / catalog (plan-589 spike) ──

  /** Canonical registration paths of a name (model nodes and `__iface__/<name>`). */
  registeredPaths(name: string): readonly string[] {
    return [...(this.pathsByName.get(name) ?? [])];
  }

  /**
   * How many canonical paths own `name` — the allocation-free form of
   * {@link registeredPaths}`.length`. `registerSignal` asks this for every
   * signal of every load, where a throwaway array per call would be real GC
   * pressure (20 000 signals is a realistic model).
   */
  ownerPathCount(name: string): number {
    return this.pathsByName.get(name)?.size ?? 0;
  }

  /**
   * Interface ownership comes from provider registration or an __iface__
   * placeholder. Model-owned names may have no placeholder, so check both.
   */
  hasInterfaceOwner(name: string): boolean {
    if ((this.providersBySignal.get(name)?.size ?? 0) > 0) return true;
    for (const p of this.pathsByName.get(name) ?? []) if (p.startsWith(IFACE_PATH_PREFIX)) return true;
    return false;
  }

  /**
   * Release one model owner; remove the name only when no model/interface owner
   * remains. Interface-only survivors use an __iface__ placeholder. Retain
   * subscribers so undo can re-register without rebinding; remove suffixes only
   * when no remaining owner supplies them.
   * @param expectedName Refuse release if another name reused the path.
   * @returns 'none', 'path' (name retained), or 'name' (last owner removed).
   */
  unregisterPath(path: string, expectedName?: string): 'none' | 'path' | 'name' {
    const name = expectedName ?? this.pathToName.get(path);
    if (name === undefined) return 'none';
    const owners = this.pathsByName.get(name);
    const owned = !!owners?.has(path);
    if (this.pathToName.get(path) === name && (owned || expectedName === undefined)) {
      this.pathToName.delete(path);
    }
    // Suffix entries of the released path go regardless of `owned`: after a
    // `remapPaths()` the canonical key already moved, but the `buildIndex()`
    // suffixes of the OLD path are still there (characterised in IST B).
    this._dropSuffixes(path, name);
    this.resolveCache.clear();
    if (!owned) return 'none';
    return this._releaseOwner(name, path);
  }

  /**
   * Add the `buildIndex()` suffix entries of ONE canonical path (first wins,
   * like `buildIndex`). Lets the editor sync index a re-keyed path without a
   * full index rebuild.
   */
  indexPathSuffixes(path: string): void {
    const name = this.pathToName.get(path);
    if (name === undefined) return;
    const parts = path.split('/');
    for (let i = 1; i < parts.length; i++) {
      const suffix = parts.slice(i).join('/');
      if (!this.pathToName.has(suffix)) this.pathToName.set(suffix, name);
    }
    this.resolveCache.clear();
  }

  /** Subscribe to catalog changes (names/paths registered or released by the editor sync). */
  onCatalogChanged(cb: (change: SignalCatalogChange) => void): () => void {
    this.catalogListeners.add(cb);
    return () => { this.catalogListeners.delete(cb); };
  }

  /** Emit ONE catalog change for a whole wave (editor sync calls this once per op). */
  notifyCatalogChanged(change: SignalCatalogChange): void {
    for (const cb of this.catalogListeners) {
      try { cb(change); } catch (e) { console.warn('[signal-store] catalog listener failed:', e); }
    }
  }

  // ── Rename (plan-590) ──

  /**
   * Move all name-keyed state, owner/suffix paths, providers and subscriptions,
   * preserving unsubscribe references. Overlay/raw state travels too. No value
   * edge; one catalog rename with registered:[newName], removed:[oldName].
   * Missing oldName is an idempotent false/no-op.
   * @throws SignalRenameCollisionError if both names exist.
   * @returns true when moved.
   */
  renameSignal(oldName: string, newName: string): boolean {
    if (!oldName || !newName || oldName === newName) return false;
    const oldKnown = this.byName.has(oldName) || this.pathsByName.has(oldName) || this.typeByName.has(oldName);
    const newKnown = this.byName.has(newName) || this.pathsByName.has(newName) || this.typeByName.has(newName);
    if (!oldKnown) return false;
    if (newKnown) throw new SignalRenameCollisionError(oldName, newName);
    // Retained authority state (owners incl. a pending release, listeners, instances) of the target is a collision too.
    if (hasLiveControlState(newName)) throw new SignalRenameCollisionError(oldName, newName);

    moveKey(this.byName, oldName, newName);
    moveKey(this.typeByName, oldName, newName);
    moveKey(this.textMax, oldName, newName);
    if (this.textNames.delete(oldName)) this.textNames.add(newName);
    if (this.truncatedText.delete(oldName)) {
      this.truncatedText.add(newName);
      const problem = getProblem(`signal-text-truncated:${oldName}`);
      clearProblem(`signal-text-truncated:${oldName}`);
      if (problem) reportProblem({
        ...problem,
        id: `signal-text-truncated:${newName}`,
        title: `Signal "${newName}" text was truncated`,
        detail: problem.detail.replace(`"${oldName}"`, `"${newName}"`),
      });
    }
    moveKey(this.metaByName, oldName, newName);
    moveKey(this.lastUpdateTs, oldName, newName);
    this.appliedWrites.rename(oldName, newName);
    // Owners, instance registrations and transition listeners of the slot authority follow the name (signals rule 8).
    renameLiveControlSignal(oldName, newName);
    const forced = moveKey(this.forced, oldName, newName);
    const overlay = this.forced.renameFault(this.scenarioFaults, oldName, newName);
    moveKey(this.raw, oldName, newName);
    const rawSubs = this.rawListeners.get(oldName);
    if (rawSubs) {
      const target = this.rawListeners.get(newName) ?? rawSubs;
      if (target !== rawSubs) for (const cb of rawSubs) target.add(cb);
      this.rawListeners.delete(oldName); this.rawListeners.set(newName, target);
      for (const ref of this.rawListenerRefs) if (ref.name === oldName) { ref.name = newName; ref.set = target; }
    }

    // Listeners: the Set object travels (or merges into subscribers that were
    // already waiting on the new name); every unsubscribe ref is re-pointed.
    const subs = this.listeners.get(oldName);
    if (subs) {
      this.listeners.delete(oldName);
      const target = this.listeners.get(newName);
      if (target) for (const cb of subs) target.add(cb);
      else this.listeners.set(newName, subs);
      const finalSet = target ?? subs;
      const refs = this.listenerRefs.get(oldName);
      if (refs) {
        this.listenerRefs.delete(oldName);
        let into = this.listenerRefs.get(newName);
        if (!into) { into = new Set(); this.listenerRefs.set(newName, into); }
        for (const ref of refs) {
          ref.name = newName;
          if (ref.set === subs) ref.set = finalSet;
          into.add(ref);
        }
      }
    }

    // Paths: the canonical owners move to the new name; the interface
    // placeholder is re-keyed to `__iface__/<newName>` so its path keeps
    // spelling the name it stands for.
    const owners = this.pathsByName.get(oldName);
    const oldPlaceholder = `${IFACE_PATH_PREFIX}${oldName}`;
    const newPlaceholder = `${IFACE_PATH_PREFIX}${newName}`;
    if (owners) {
      this.pathsByName.delete(oldName);
      const moved = new Set<string>();
      for (const p of owners) moved.add(p === oldPlaceholder ? newPlaceholder : p);
      this.pathsByName.set(newName, moved);
    }
    if (this.pathToName.get(oldPlaceholder) === oldName) {
      this.pathToName.delete(oldPlaceholder);
      this.pathToName.set(newPlaceholder, newName);
    }
    for (const [p, n] of this.pathToName) if (n === oldName) this.pathToName.set(p, newName);
    const canonical = this.nameToPath.get(oldName);
    if (canonical !== undefined) {
      this.nameToPath.delete(oldName);
      this.nameToPath.set(newName, canonical === oldPlaceholder ? newPlaceholder : canonical);
    }
    this.resolveCache.clear();

    // Providers: every provider key that advertised the old name now advertises the new one.
    const providers = this.providersBySignal.get(oldName);
    if (providers) {
      this.providersBySignal.delete(oldName);
      let into = this.providersBySignal.get(newName);
      if (!into) { into = new Set(); this.providersBySignal.set(newName, into); }
      for (const key of providers) {
        into.add(key);
        const signals = this.providerSignals.get(key);
        if (signals?.delete(oldName)) signals.add(newName);
      }
    }

    // Writer telemetry: the entries carry their signal name.
    const writers = this.writerInventory.get(oldName);
    if (writers) {
      this.writerInventory.delete(oldName);
      const next = new Map<string, WriterInventoryEntry>();
      for (const [id, entry] of writers) next.set(id, { ...entry, signal: newName });
      this.writerInventory.set(newName, next);
    }
    const conflicts = this.writeConflicts.get(oldName);
    if (conflicts) {
      this.writeConflicts.delete(oldName);
      for (const reasons of conflicts.values()) {
        for (const [reason, entry] of reasons) reasons.set(reason, { ...entry, slotId: newName });
      }
      this.writeConflicts.set(newName, conflicts);
    }

    this._version++;
    debug('signal', `rename "${oldName}" -> "${newName}"`);
    // The force PIN moved to another name — badges must re-read it. The force
    // sink is NOT told: the gateway moves its own force with its own rename.
    if (forced) this._notifyForce();
    if (overlay) this.notifyScenarioFaultsChanged();
    this.notifyCatalogChanged({
      registered: [newName], released: [], removed: [oldName], metaChanged: [],
      renamed: [{ from: oldName, to: newName }],
    });
    return true;
  }

  /**
   * Announce a rename that is about to happen (plan-590 Rename-/Sync-Vertrag).
   * While it is open, the editor sync turns "node snapshot `oldName`, desired
   * `newName`" into {@link renameSignal} instead of register + release, and
   * interface rediscovery neither registers `newName` nor unregisters
   * `oldName`. The reverse phase is the same call with the names swapped.
   */
  beginRename(oldName: string, newName: string): void {
    if (!oldName || !newName || oldName === newName) return;
    this.pendingRenames.set(oldName, newName);
    this.pendingRenameTargets.set(newName, oldName);
  }

  /**
   * Close a rename opened by {@link beginRename}. `abort` restores NOTHING —
   * taking a rename back is always a reverse phase (`beginRename(new, old)`).
   * Notifies {@link onRenameEnded} so deferred catalog work can run now.
   */
  endRename(oldName: string, newName: string, outcome: 'commit' | 'abort' = 'commit'): void {
    if (this.pendingRenames.get(oldName) !== newName) return;
    this.pendingRenames.delete(oldName);
    if (this.pendingRenameTargets.get(newName) === oldName) this.pendingRenameTargets.delete(newName);
    const end: SignalRenameEnd = { oldName, newName, outcome };
    for (const cb of this.renameEndListeners) {
      try { cb(end); } catch (e) { console.warn('[signal-store] rename-end listener failed:', e); }
    }
  }

  /** The target of the open rename of `oldName`, or undefined. */
  pendingRenameOf(oldName: string): string | undefined {
    return this.pendingRenames.get(oldName);
  }

  /** True while `name` is the old OR the new name of an open rename. */
  isRenamePending(name: string): boolean {
    return this.pendingRenames.size > 0
      && (this.pendingRenames.has(name) || this.pendingRenameTargets.has(name));
  }

  /** True while any rename is open. */
  get hasPendingRename(): boolean {
    return this.pendingRenames.size > 0;
  }

  /** Subscribe to {@link endRename}. Returns an unsubscribe function. */
  onRenameEnded(cb: (end: SignalRenameEnd) => void): () => void {
    this.renameEndListeners.add(cb);
    return () => { this.renameEndListeners.delete(cb); };
  }

  /**
   * Withdraw ONE signal from one provider key (plan-590 F4): the interface no
   * longer lists it. The provider key itself stays known while it has signals.
   */
  unregisterSignalProviderSignal(source: SignalSourceRef): void {
    const key = signalProviderKey(source);
    const signals = this.providerSignals.get(key);
    if (signals?.delete(source.signal) && signals.size === 0) this.providerSignals.delete(key);
    const providers = this.providersBySignal.get(source.signal);
    if (providers?.delete(key) && providers.size === 0) this.providersBySignal.delete(source.signal);
  }

  /** Drop `path` from the owners of `name`; remove or re-point the name per the ownership rule. */
  private _releaseOwner(name: string, path: string): 'path' | 'name' {
    const owners = this.pathsByName.get(name);
    owners?.delete(path);
    if (owners && owners.size > 0) {
      if (this.nameToPath.get(name) === path || !this.nameToPath.has(name)) {
        // Prefer a model path over the interface placeholder.
        let next: string | undefined;
        for (const p of owners) { if (!p.startsWith(IFACE_PATH_PREFIX)) { next = p; break; } }
        this.nameToPath.set(name, next ?? owners.values().next().value!);
      }
      return 'path';
    }
    if (this.hasInterfaceOwner(name)) {
      const placeholder = `${IFACE_PATH_PREFIX}${name}`;
      let set = owners;
      if (!set) { set = new Set(); this.pathsByName.set(name, set); }
      set.add(placeholder);
      this.pathToName.set(placeholder, name);
      this.nameToPath.set(name, placeholder);
      return 'path';
    }
    this.pathsByName.delete(name);
    this.byName.delete(name);
    this.nameToPath.delete(name);
    this.typeByName.delete(name);
    this._clearTextState(name);
    this.metaByName.delete(name);
    this.lastUpdateTs.delete(name);
    this.writerInventory.delete(name);
    this.writeConflicts.delete(name);
    this.raw.delete(name);
    if (this.forced.deleteFault(this.scenarioFaults, name)) this.notifyScenarioFaultsChanged();
    for (const [p, n] of [...this.pathToName]) if (n === name) this.pathToName.delete(p);
    this.resolveCache.clear();
    if (this.forced.delete(name)) {
      this.forceSink?.(name, null);
      this._notifyForce();
    }
    this._version++;
    return 'name';
  }

  /** Remove suffix entries of `path` mapped to `name` that no remaining owner path produces. */
  private _dropSuffixes(path: string, name: string): void {
    const owners = this.pathsByName.get(name);
    const parts = path.split('/');
    for (let i = 1; i < parts.length; i++) {
      const suffix = parts.slice(i).join('/');
      if (this.pathToName.get(suffix) !== name) continue;
      let stillProduced = false;
      for (const p of owners ?? []) {
        if (p !== path && (p === suffix || p.endsWith('/' + suffix))) { stillProduced = true; break; }
      }
      if (!stillProduced) this.pathToName.delete(suffix);
    }
  }

  // ── Utility ──

  /** Get all values by name (for debugging/sync). */
  getAll(): Map<string, SignalValue> {
    return new Map(this.byName);
  }

  /** Get number of registered signals. */
  get size(): number {
    return this.byName.size;
  }

  /** Get all registered path→name mappings (for debugging). */
  getAllPaths(): Map<string, string> {
    return new Map(this.pathToName);
  }

  /**
   * Read-only index sizes and total listeners for leak diagnostics. Allocates one
   * result object; the listener sum is O(number of listener keys).
   */
  /**
   * Count deduplicated callbacks in listeners, not subscribe() calls in
   * listenerRefs. Repeated subscriptions to one callback count once. Read-only;
   * names without listeners are absent.
   */
  listenerCounts(): Map<string, number> {
    const out = new Map<string, number>();
    for (const [name, set] of this.listeners) {
      if (set.size > 0) out.set(name, set.size);
    }
    return out;
  }

  /** Listener count for one signal name; 0 when nothing is subscribed. */
  listenerCount(name: string): number {
    return this.listeners.get(name)?.size ?? 0;
  }

  stats(): SignalStoreStats {
    let listeners = 0;
    for (const set of this.listeners.values()) listeners += set.size;
    return {
      signals: this.byName.size,
      paths: this.pathToName.size,
      types: this.typeByName.size,
      meta: this.metaByName.size,
      listenerKeys: this.listeners.size,
      listeners,
      resolveCache: this.resolveCache.size,
      forced: this.forced.size,
      lastUpdateTs: this.lastUpdateTs.size,
      providers: this.providerRefs.size,
      writerInventory: this.writerInventory.size,
      writeConflicts: this.writeConflicts.size,
      version: this._version,
    };
  }

  /**
   * Remove names starting with prefix and all their index state; preserve other
   * signals. Sweep pathToName by value: suffix aliases need not share the name
   * prefix. Returns the number of removed signals.
   */
  unregisterByPrefix(prefix: string): number {
    if (!prefix) return 0;
    const removed = new Set<string>();
    for (const name of this.byName.keys()) {
      if (name.startsWith(prefix)) removed.add(name);
    }
    // A name can be registered in nameToPath without a byName entry only in
    // pathological cases, but sweep it too so nothing survives the teardown.
    for (const name of this.nameToPath.keys()) {
      if (name.startsWith(prefix)) removed.add(name);
    }
    if (removed.size === 0) return 0;

    let overlaysRemoved = false;
    for (const name of removed) {
      this.byName.delete(name);
      this.nameToPath.delete(name);
      this.pathsByName.delete(name);
      this.typeByName.delete(name);
      this._clearTextState(name);
      this.metaByName.delete(name);
      this.listeners.delete(name);
      this.listenerRefs.delete(name);
      this.appliedWrites.delete(name);
      this.forced.delete(name);
      this.raw.delete(name);
      if (this.forced.deleteFault(this.scenarioFaults, name)) overlaysRemoved = true;
      this.lastUpdateTs.delete(name);
      this.writerInventory.delete(name);
      this.writeConflicts.delete(name);
      // Provider reverse index: drop this signal from every provider that
      // advertised it; a provider left with no signals loses its key too.
      const providers = this.providersBySignal.get(name);
      if (providers) {
        for (const key of providers) {
          const signals = this.providerSignals.get(key);
          signals?.delete(name);
          if (signals && signals.size === 0) {
            this.providerSignals.delete(key);
            this.providerRefs.delete(key);
            this.providerConnected.delete(key);
          }
        }
        this.providersBySignal.delete(name);
      }
    }

    for (const [path, name] of [...this.pathToName]) {
      if (removed.has(name)) this.pathToName.delete(path);
    }
    for (const [path, name] of [...this.resolveCache]) {
      if (name !== null && removed.has(name)) this.resolveCache.delete(path);
    }

    this._version++;
    this._notifyForce();
    debug('signal', `unregisterByPrefix "${prefix}": removed ${removed.size} signals`);
    if (overlaysRemoved) this.notifyScenarioFaultsChanged();
    return removed.size;
  }

  /** Clear all signals and listeners. */
  clear(): void {
    for (const name of this.truncatedText) clearProblem(`signal-text-truncated:${name}`);
    this.textNames.clear();
    this.textMax.clear();
    this.truncatedText.clear();
    this._rejectedKind = 0;
    this.rawListeners.clear(); this.rawListenerRefs.clear();
    const hadOverlays = this.scenarioFaults.size > 0;
    this.forced.clearFaults(this.scenarioFaults);
    this.raw.clear();
    this.overlaySimTime = 0;
    this.byName.clear();
    this.pathToName.clear();
    this.nameToPath.clear();
    this.pathsByName.clear();
    this.typeByName.clear();
    this.metaByName.clear();
    this.plcIndex = undefined;
    this.listeners.clear();
    this.listenerRefs.clear();
    this.appliedWrites.clear();
    this.pendingRenames.clear();
    this.pendingRenameTargets.clear();
    this.resolveCache.clear();
    this.forced.clear();
    this.lastUpdateTs.clear();
    this.providerRefs.clear();
    this.providerSignals.clear();
    this.providersBySignal.clear();
    this.providerConnected.clear();
    this.interfaceSynchronized.clear();
    this.transport = undefined;
    this.writerInventory.clear();
    this.writeConflicts.clear();
    if (hadOverlays) this.notifyScenarioFaultsChanged();
    // forceListeners / forceSink / connectionProvider persist across model reloads (owned by UI/adapters).
  }

  private _clearTextState(name: string): void {
    this.textNames.delete(name);
    this.textMax.delete(name);
    if (this.truncatedText.delete(name)) clearProblem(`signal-text-truncated:${name}`);
  }
}

/**
 * Bind a writer against SignalStore-compatible test/legacy surfaces.
 *
 * Production SignalStore instances always take the native branch. The fallback
 * preserves compatibility for existing narrow plugin/component test doubles.
 */
export function createSignalWriter(
  store: {
    createWriter?: SignalStore['createWriter'];
    set(name: string, value: SignalValue, now?: number): void;
    setByPath?(path: string, value: SignalValue, now?: number): void;
    setMany?(updates: Record<string, SignalValue>, now?: number): void;
  },
  writerId: string,
  writerKind: SignalWriterKind,
  options: SignalWriterOptions = {},
): SignalWriter {
  if (typeof store.createWriter === 'function') {
    return store.createWriter(writerId, writerKind, options);
  }
  return {
    writerId,
    writerKind,
    slotContext: options.slotContext,
    set: (name, value, now) => {
      if (now === undefined) store.set(name, value);
      else store.set(name, value, now);
    },
    setByPath: (path, value, now) => {
      if (store.setByPath) {
        if (now === undefined) store.setByPath(path, value);
        else store.setByPath(path, value, now);
      } else if (now === undefined) {
        store.set(path, value);
      } else {
        store.set(path, value, now);
      }
    },
    setMany: (updates, now) => {
      if (store.setMany) {
        if (now === undefined) store.setMany(updates);
        else store.setMany(updates, now);
        return;
      }
      for (const name in updates) {
        if (now === undefined) store.set(name, updates[name]);
        else store.set(name, updates[name], now);
      }
    },
  };
}

/** Move one map entry to another key; returns whether something moved. */
function moveKey<V>(map: Map<string, V>, from: string, to: string): boolean {
  if (!map.has(from)) return false;
  const value = map.get(from) as V;
  map.delete(from);
  map.set(to, value);
  return true;
}
