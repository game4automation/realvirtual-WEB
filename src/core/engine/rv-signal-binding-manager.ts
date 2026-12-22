// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * Couples placed element slots to CONNECT signals when plannerSignalLinking is on.
 * TickStage.PRE relays after interface flush and before physics; writes are batched.
 * A present, enabled source makes the element liveControlled (also via the global
 * signal gate for behaviors without instances); unlinked live slots become neutral.
 * Reconnect hold uses accumulated dt (default 800 ms); rebind first unbinds the slot.
 */

import type { SignalValue } from '../../interfaces/base-industrial-interface';
import type { TextBindingVisitor } from './rv-signal-binding-reader';
import { isSignalSourceSynchronized } from './rv-signal-sync';
import type { Object3D } from 'three';
import { registerCapabilities } from './rv-component-registry';
import {
  createSignalWriter,
  type SignalStore,
  type SignalWriter,
} from './rv-signal-store';
import type { RVDrive } from './rv-drive';
import { NodeRegistry } from './rv-node-registry';
import { mappingSourceKind, type SignalMapping } from '../../plugins/layout-planner/rv-layout-store';
import {
  resolveBindableSlots,
  type ActiveBindableSlot,
  type BindableSlot,
  type MappedSignalSlot,
  type SlotScope,
} from './rv-binding-slot-resolver';
import { findRepairCandidate, type RepairRejectReason } from './rv-binding-repair';
import {
  claimBound,
  claimForced,
  clearSlotWriteRole,
  liveControlOwners,
  makeSignalChannelId,
  makeSlotId,
  registerSlotChannel,
  registerSlotWriteRole,
  registerInstanceLiveControl,
  releaseBound,
  releaseForced,
  setInstanceLiveControlled,
  setSignalLiveControlled,
  unregisterSlotChannel,
  SIGNAL_BINDING_RELAY_WRITER_ID,
  type SlotId,
} from './rv-slot-authority';
import { signalSourceKey } from './rv-signal-provider';
import { fromStoredMapping } from './rv-signal-mapping-address';
import { ROOT_OCCURRENCE } from './rv-node-id';
import { clearProblem, reportProblem } from '../hmi/problems-store';

/** Problems code: a signal link whose stored address names nothing (doc-node-paths.md § 5.4). */
export const SIGNAL_BINDING_UNRESOLVED_CODE = 'signal-binding-unresolved';

/** Legacy CONNECT default leaves a model source waiting for a provider (plan-2427 Phase 3b). */
export const SIGNAL_BINDING_WAITS_FOR_CONNECT_CODE = 'signal-binding-waits-for-connect';

/** What {@link SignalBindingManager} remembers of an element's last apply. */
interface RequestedMappings {
  node: Object3D;
  mappings: SignalMapping[];
  /** Per mapping: `_sourceStateOf` at apply time. */
  sources: Array<string | null>;
  /** Per mapping: the object handed to `bind()`, or null. */
  live: Array<SignalMapping | null>;
  /** Per mapping: why it is not bound, or null. */
  unresolvedAt: Array<UnresolvedMapping | null>;
  /** Source addresses with a queued pending wait. */
  waiting: Set<string>;
}

/** plan-769 F19: the slot path of a mapping whose `componentAddress` names no node — matches no slot. */
const UNRESOLVED_ADDRESS_PREFIX = '\u0000unresolved-address:';

/** Default reconnect-hold window in milliseconds. */
export const DEFAULT_HOLD_MS = 800;

/**
 * Max relay-drain cycles per {@link SignalBindingManager._flushWrites} call —
 * cycle guard for relay chains (plan-325 S2). A chain slot←internal←extern
 * settles in 2 cycles; a pathological cycle (A→B→A with non-idempotent values)
 * stops at the cap with a dev warning and defers the residual to the next tick.
 */
export const MAX_FLUSH_DRAIN_CYCLES = 8;

export type ElementBindingState = 'unbound' | 'live' | 'pending' | 'disconnected' | 'conflict';
export type SlotLiveness = 'pending' | 'live' | 'hold' | 'disconnected' | 'conflict';
type SlotRole = 'control' | 'feedback' | 'unknown';

/**
 * One model slot a CONNECT source signal drives — the row shape of
 * {@link SignalBindingManager.getLinksForSource}.
 *
 * `slot` is the IDENTITY (raw slot key); `componentType` + `label` are the
 * display pair added by plan-353 F2 and may be absent (slot fixtures without a
 * resolvable registry instance). A renderer therefore falls back
 * `label ?? slot`, and omits the type prefix entirely when `componentType` is
 * missing — never a placeholder like "Component".
 */
export interface SourceLink {
  path: string;
  slot: string;
  placedId: string;
  /** rv_extras component key of the owning instance (e.g. `Drive_Simple`). */
  componentType?: string;
  /** Human-readable slot name (label SSOT); falls back to `slot` when absent. */
  label?: string;
}

/** One active relay for a single (placedId, slot). */
interface SlotBinding {
  mapping: SignalMapping;
  /** Owned by this binding; retired when the wait ends or the binding is removed. */
  connectWaitProblemId?: string;
  /** Resolved CONNECT source signal name (no `__iface__/` prefix). */
  sourceName: string;
  /** Resolved instance-scoped target slot signal name in the SignalStore. */
  targetName?: string;
  /** Slot value type, for type-mismatch detection. */
  type: 'bool' | 'float' | 'int' | 'text';
  /** Component instance that carries a `liveControlled` flag (or null). */
  instance: { liveControlled?: boolean } | null;
  /** Underlying drive stopped during an atomic live handover. */
  drive: RVDrive | null;
  /** Rising-edge slots never receive a synthetic seed/redispatch event. */
  edgeTriggered: boolean;
  /** Unsubscribe from the source signal. */
  unsub: () => void;
  /** Provider-specific liveness, maintained per binding. */
  liveness: SlotLiveness;
  enabled: boolean;
  holdTimer: number;
  hasBeenLive: boolean;
  role: SlotRole;
  fanInConflict: boolean;
  resolved: ActiveBindableSlot;
  feedbackKey?: string;
  ownerKey: string;
  /**
   * Canonical slot identity (plan-320). Allocated ONCE in bind() (ownerKey
   * pattern) and reused for every claim/release — never rebuilt in tick().
   */
  slotId: SlotId;
  wasForced: boolean;
  hasFeedbackSample: boolean;
  lastFeedbackValue: SignalValue;
  sink:
    | { kind: 'store'; targetName: string }
    | { kind: 'command'; command: (value: SignalValue) => void; reapply?: (value: SignalValue) => void; neutralize: () => void }
    | { kind: 'feedback' };
}

/**
 * A saved mapping the last apply could not bind (plan-425 F4).
 *
 * `candidateComponentPath` present = the case-B second pass found EXACTLY one
 * plausible new home and a human may confirm it. Absent = `reason` says why no
 * offer is being made. Never both: an offer and an excuse are different answers.
 */
export interface UnresolvedMapping {
  mapping: SignalMapping;
  /** The single slot a repair would move this mapping to, when there is one. */
  candidateComponentPath?: string;
  /** Why no repair is offered. Absent exactly when a candidate is present. */
  reason?: RepairRejectReason;
}

/** Shared empty result — `getUnresolvedMappings` is called per render. */
const EMPTY_UNRESOLVED: readonly UnresolvedMapping[] = Object.freeze([]);

interface ElementEntry {
  node: Object3D;
  /** slot → binding. */
  bindings: Map<string, SlotBinding>;
  /** All resolvable slots of this element (for "unbound → off" handling). */
  slots: BindableSlot[];
  gates: Map<string, boolean>;
  /** Current live-controlled state (after hold logic). */
  liveControlled: boolean;
}

/** Listener of {@link SignalBindingManager.addBindingsChangedListener} (plan-512). */
export type BindingsChangedListener = (placedId: string, mappings: readonly SignalMapping[]) => void;

const NO_MAPPINGS: readonly SignalMapping[] = Object.freeze([]);

function bindingKey(componentPath: string, slot: string): string {
  return `${componentPath}\u0000${slot}`;
}

// These authored bindings use the lazy runtime rebind, rather than loader slot resolution.
// The binding metadata is presented by the owning component's standard slot rows.
registerCapabilities('SignalLinks', { ui: { hidden: true }, placementRebindFields: ['Mappings'] });
function readerView(manager: SignalBindingManager | null) {
  return [Object.freeze({
    get version() { return manager?.bindingsVersion ?? -1; },
    forEachTextBinding: (visit: TextBindingVisitor, all?: boolean) => manager?.forEachTextBinding(visit, all),
  }), () => { manager = null; }] as const;
}

const enabled = (mapping: SignalMapping) => () => mapping.enabled;

export class SignalBindingManager {
  private readonly _store: SignalStore;
  private readonly _writer: SignalWriter;
  readonly _registry: NodeRegistry;
  /** Reconnect-hold window in ms (dt-accumulated). */
  holdMs = DEFAULT_HOLD_MS;

  private readonly _elements = new Map<string, ElementEntry>();
  /** Consumer registrations outlive unbinds; an interface can retain ownership. */
  /** Per element key: each retained registration with the node of the INSTANCE it registered (aggregate scope registers nested instances under an ancestor's key). */
  private readonly _liveControlRegistrations = new Map<string, Array<{ off: () => void; node: Object3D }>>();
  /** Per element: what the last applyMappings could NOT bind (plan-425 F4). */
  private readonly _unresolved = new Map<string, UnresolvedMapping[]>();
  /**
   * Resolution scope per element id, registered by whoever creates the bind
   * target (`findSignalBindTarget`): Planner placements aggregate their whole
   * subtree, free nodes own only their own slots. Every later call — badge
   * scan, row models, applyMappings — inherits it, so an element never resolves
   * with two different scopes. Default (unregistered) stays `'aggregate'`.
   */
  private readonly _scopes = new Map<string, SlotScope>();
  /** Batched relay writes collected during a tick, flushed via setMany.
   *  Re-assignable: `_flushWrites()` swaps it against a fresh object per drain
   *  cycle (plan-325 S2) so chain writes queued DURING a setMany notify are
   *  drained in the same tick. */
  private _pendingWrites: Record<string, SignalValue> = {};
  private readonly _feedbackWriters = new Map<string, string>();
  /** Instrumented counter: tick() performs no managed hot-path allocations. */
  readonly hotPathAllocationCount = 0;
  /** Completed PRE evaluations; discovery must be followed by a fresh evaluation. */
  feedbackEvaluationVersion = 0;
  bindingsVersion = 0;
  private readonly _reader = readerView(this);
  readonly reader = this._reader[0];
  /** Changes when feedback becomes live, even if its level did not change. */
  feedbackLiveVersion = 0;
  feedbackReconcileReady = false;

  /** Optional listener fired whenever an element's binding state may have
   *  changed (used by the badge controller to refresh). */
  onStateChanged: ((placedId: string) => void) | null = null;

  /**
   * Listeners told once after a WHOLE change of an element's binding set has
   * completed (plan-512): at the end of {@link applyMappings} and of every public
   * {@link unbindAll} — the undo-to-empty path of the SignalLinks executor calls
   * the latter, not the former. Unlike {@link onStateChanged} (one slot, fired
   * per slot and per liveness tick) this is a set and never fires from `tick`.
   */
  private readonly _bindingsChangedListeners = new Set<BindingsChangedListener>();

  /** Per element: the last applied list — the baseline of `_onCatalogChanged`. */
  readonly _requested = new Map<string, RequestedMappings>();
  /** Per element: its Problems entry ids. */
  private readonly _problemIds = new Map<string, string[]>();
  /** Source addresses whose pending wait was dropped — missing from now on. */
  private readonly _droppedSources = new Set<string>();
  private readonly _unsubCatalog: () => void;
  /** `onSignalAdded` watch, held only while some addressed source is missing or pending. */
  private _unsubAdded: (() => void) | null = null;
  private _addedScheduled = false;

  /** F17 permits local simulation, even when the load cannot use live interfaces. */
  static forInternalLinks(store: SignalStore, registry: NodeRegistry, root: Object3D): SignalBindingManager | null {
    let needed = false;
    root.traverse(node => {
      const mappings = node.userData.realvirtual?.SignalLinks?.Mappings;
      if (!needed && Array.isArray(mappings)) needed = mappings.some(m => m?.sourceKind === 'internal');
    });
    return needed ? new SignalBindingManager(store, registry, 'internal') : null;
  }

  constructor(store: SignalStore, registry: NodeRegistry, private readonly sourceScope: 'all' | 'internal' = 'all') {
    this._store = store;
    this._writer = createSignalWriter(store, SIGNAL_BINDING_RELAY_WRITER_ID, 'component');
    this._registry = registry;
    this._unsubCatalog = store.onCatalogChanged(() => this._onCatalogChanged());
  }

  // ─── Element registration ────────────────────────────────────────────

  /** Registered resolution scope of an element (`'aggregate'` when unknown). */
  getElementScope(placedId: string): SlotScope {
    return this._scopes.get(placedId) ?? 'aggregate';
  }

  /**
   * Register the resolution scope of an element. Changing it invalidates the
   * cached slot set (the element then re-resolves on next access) — bindings
   * whose slot fell outside the new scope are dropped by `applyMappings`.
   */
  setElementScope(placedId: string, scope: SlotScope): void {
    if (this.getElementScope(placedId) === scope) return;
    this._scopes.set(placedId, scope);
    const entry = this._elements.get(placedId);
    if (entry) {
      entry.slots = resolveBindableSlots(entry.node, this._store, this._registry, scope);
      this._registerInstanceGates(placedId, entry.slots, entry.node);
    }
  }

  /** Ensure an element entry exists (resolving its slots once). */
  private _ensureElement(placedId: string, node: Object3D): ElementEntry {
    let entry = this._elements.get(placedId);
    if (!entry) {
      entry = {
        node,
        bindings: new Map(),
        slots: resolveBindableSlots(node, this._store, this._registry, this.getElementScope(placedId)),
        gates: new Map(),
        liveControlled: false,
      };
      for (const slot of entry.slots) {
        if (slot.kind !== 'unavailable') entry.gates.set(slot.componentPath, false);
      }
      this._elements.set(placedId, entry);
      this._registerInstanceGates(placedId, entry.slots, node);
    }
    return entry;
  }

  /** Per-element resolution only, never a whole-scene scan or a tick lookup. */
  private _registerInstanceGates(placedId: string, slots: BindableSlot[], node: Object3D): void {
    const previous = this._liveControlRegistrations.get(placedId);
    const registrations: Array<{ off: () => void; node: Object3D }> = [];
    const nodeOf = (carrier: unknown): Object3D => (carrier as { node?: Object3D } | null)?.node ?? node;
    for (const slot of slots) {
      if (slot.kind !== 'mapped-signal') continue;
      registrations.push({ off: registerInstanceLiveControl(slot.instance, slot.targetName), node: nodeOf(slot.instance) });
      registrations.push({ off: registerInstanceLiveControl(slot.drive, slot.targetName), node: nodeOf(slot.drive) });
    }
    this._liveControlRegistrations.set(placedId, registrations);
    // Register first, so re-resolution cannot transiently lower a live flag.
    if (previous) for (const { off } of previous) off();
  }

  /** Direct-property commands have no signal gate; mapped consumers use edges. */
  private _setDirectInstanceGate(slot: ActiveBindableSlot, controlled: boolean): void {
    if (slot.kind !== 'direct-property') return;
    setInstanceLiveControlled(slot.instance, controlled);
    setInstanceLiveControlled(slot.drive, controlled);
  }

  /**
   * The bindable slots of a placed element (after instance resolution).
   * Passing `scope` registers it for this element (see {@link setElementScope});
   * omitting it uses the registered one.
   */
  getElementSlots(placedId: string, node?: Object3D, scope?: SlotScope): BindableSlot[] {
    if (scope) this.setElementScope(placedId, scope);
    if (this._elements.has(placedId)) return this._elements.get(placedId)!.slots;
    if (node) return resolveBindableSlots(node, this._store, this._registry, this.getElementScope(placedId));
    return [];
  }

  /**
   * Subscribe to "the binding set of an element changed" (see
   * {@link _bindingsChangedListeners}). The listener gets the mapping list the
   * manager was just handed (`[]` after an unbindAll) — the state it installed,
   * which a caller that persists AFTER applying has not written yet. Returns
   * the unsubscribe.
   */
  addBindingsChangedListener(cb: BindingsChangedListener): () => void {
    this._bindingsChangedListeners.add(cb);
    return () => { this._bindingsChangedListeners.delete(cb); };
  }

  private _emitBindingsChanged(placedId: string, mappings: readonly SignalMapping[]): void {
    for (const cb of [...this._bindingsChangedListeners]) {
      try { cb(placedId, mappings); } catch (e) { console.warn('[SignalBindingManager] bindings-changed listener failed:', e); }
    }
  }

  // ─── bind / unbind ───────────────────────────────────────────────────

  private acceptsSource(mapping: SignalMapping): boolean {
    if (this.sourceScope === 'all') return true;
    // Check the resolved model node too. A name in the store alone can belong to an interface.
    if (mapping.sourceKind !== 'internal' || mapping.interfaceId || mapping.topic) return false;
    const path = this._store.getPath(mapping.signal);
    const type = this._store.getType(mapping.signal);
    return !!path && !!type && !!this._registry.getNodeExact(path)?.userData.realvirtual?.[type];
  }

  /**
   * Bind a single slot. Re-bind guard: an existing binding for the same
   * (id, slot) is unbound first → never double-subscribes.
   */
  bind(placedId: string, node: Object3D, mapping: SignalMapping): void {
    if (!this.acceptsSource(mapping)) return;
    const entry = this._ensureElement(placedId, node);
    const requestedKind = mapping.kind ?? 'mapped-signal';
    let resolved = entry.slots.find(s =>
      s.kind === requestedKind
      && s.slot === mapping.slot
      && (mapping.componentPath === undefined || s.componentPath === mapping.componentPath));
    if (!resolved && mapping.kind === undefined && mapping.componentPath === undefined) {
      resolved = entry.slots.find(s => s.kind === 'mapped-signal' && s.slot === mapping.slot);
    }
    if (!resolved || resolved.kind === 'unavailable') return;
    mapping.kind = resolved.kind;
    mapping.componentPath = resolved.componentPath;
    const key = bindingKey(resolved.componentPath, resolved.slot);
    this.unbind(placedId, mapping.slot, resolved.componentPath);

    // Canonical SlotId (plan-320 Phase 1): legacy mappings without kind /
    // componentPath were normalised onto `resolved` above, so old and new
    // persistence formats dock onto the SAME id. componentType comes from the
    // active registry instance via the resolver (plan-317 §2.4: one active
    // instance per node); '' is the defined non-throwing fallback for slot
    // fixtures without a resolvable type. Allocated once here, cached below.
    const slotId = makeSlotId(
      placedId,
      resolved.componentPath,
      resolved.componentType ?? '',
      resolved.slot,
    );

    const sourceName = mapping.signal;
    const role = this._deriveSlotRole(resolved);
    // Mirror the role out to the authority service (plan-353 F6) so the write
    // gate can tell a COMMAND slot from a FEEDBACK slot. The derivation itself
    // stays here — this is a publication, not a second source of truth.
    registerSlotWriteRole(slotId, role);

    let initialLiveness: SlotLiveness = 'pending';
    // Provider auto-resolution applies ONLY to CONNECT sources — an internal
    // model signal (plan-325) must never adopt a same-named CONNECT provider.
    if (resolved.kind !== 'direct-property' && !mapping.interfaceId
      && mappingSourceKind(mapping) === 'connect') {
      const providers = this._store.getSignalProviders(sourceName);
      if (providers.length === 1) {
        mapping.interfaceId = providers[0].interfaceId;
        mapping.topic = providers[0].topic;
      } else if (providers.length > 1) {
        initialLiveness = 'conflict';
      }
    }

    // Relay: when the live CONNECT source changes, queue a write to the element's
    // own slot (batched, flushed at tick end). This is the live override and runs
    // regardless of slot direction — direction only governs viewer→PLC writebacks
    // (see writeToSource). `enabled` is read live so an in-place toggle is honoured.
    let binding!: SlotBinding;
    const unsubSource = this._store.subscribe(sourceName, (value) => {
      if (binding.role !== 'control' || !mapping.enabled || binding.liveness !== 'live') return;
      this._dispatchToSink(binding, value);
    });
    const unsubTarget = resolved.kind === 'mapped-signal'
      ? this._store.subscribe(resolved.targetName, (value) => {
        if (binding.role !== 'feedback' || !mapping.enabled || binding.liveness !== 'live') return;
        if (binding.sourceName === resolved.targetName) return;
        this.writeToSource(placedId, mapping.slot, value, resolved.componentPath);
      })
      : () => {};
    const feedbackSource = resolved.kind === 'direct-feedback' ? resolved.source : null;
    const feedbackCb = feedbackSource
      ? (): void => this._sampleFeedback(binding)
      : null;
    if (feedbackCb && feedbackSource) feedbackSource.addFeedbackListener(feedbackCb);
    const unsub = (): void => {
      unsubSource();
      unsubTarget();
      if (feedbackCb) feedbackSource?.removeFeedbackListener(feedbackCb);
    };
    const sink = resolved.kind === 'mapped-signal'
      ? { kind: 'store' as const, targetName: resolved.targetName }
      : resolved.kind === 'direct-property'
        ? { kind: 'command' as const, command: resolved.command, reapply: resolved.reapply, neutralize: resolved.neutralize }
        : { kind: 'feedback' as const };

    binding = {
      mapping,
      sourceName,
      targetName: resolved.kind === 'mapped-signal' ? resolved.targetName : undefined,
      type: resolved.type,
      instance: resolved.instance,
      drive: resolved.drive ?? null,
      edgeTriggered: resolved.edgeTriggered ?? false,
      unsub,
      liveness: initialLiveness,
      enabled: mapping.enabled,
      holdTimer: 0,
      hasBeenLive: false,
      role,
      fanInConflict: false,
      resolved,
      feedbackKey: resolved.kind !== 'direct-property' ? signalSourceKey({
          interfaceId: mapping.interfaceId ?? '',
          ...(mapping.topic !== undefined ? { topic: mapping.topic } : {}),
          signal: sourceName,
        }) : undefined,
      ownerKey: `${placedId}\u0000${key}`,
      slotId,
      wasForced: resolved.kind === 'mapped-signal' && this._store.isForced(resolved.targetName),
      hasFeedbackSample: false,
      lastFeedbackValue: false,
      sink,
    };
    entry.bindings.set(key, binding);
    this.bindingsVersion++;
    this.feedbackReconcileReady = false;
    // Slot ↔ channel index (plan-320): the channel is the SignalStore name this
    // binding WRITES — the element-side slot signal for mapped slots, the
    // CONNECT source for direct feedback. Direct-property slots write a command
    // (no store channel). Fan-out of two slots onto one channel yields two
    // authority entries with the same channel (test 9.2).
    if (binding.targetName) {
      registerSlotChannel(slotId, makeSignalChannelId(binding.targetName));
    } else if (resolved.kind === 'direct-feedback') {
      registerSlotChannel(slotId, makeSignalChannelId(sourceName));
    }
    this._claimFeedbackWriter(binding);
    this._updateBindingLiveness(binding, 0);
    this._syncConnectWaitProblem(placedId, entry, binding);
    // Authority claims (plan-320 Phase 2): a binding that is already live at
    // bind time claims 'bound' immediately; an active operator force on the
    // target overlays it as a LATENT 'forced' claim (stack — not displacing).
    if (binding.liveness === 'live' || binding.liveness === 'hold') claimBound(binding.slotId);
    if (binding.wasForced) claimForced(binding.slotId);
    if (binding.liveness === 'live') {
      if (binding.role === 'feedback') this.feedbackLiveVersion++;
      this._sampleFeedback(binding, true);
    }
    if (binding.liveness === 'live' && sink.kind === 'command' && sink.reapply) {
      const value = this._store.get(sourceName);
      if (value !== undefined) this._dispatchToSink(binding, value, true);
    }

    // Seed the relay with the current source value (RVConnectSignal pattern), so
    // a binding to an already-stable source applies on the next tick rather than
    // waiting for the source to change.
    this.onStateChanged?.(placedId);
  }

  /** Unbind a single slot. Disposes its relay subscription. */
  unbind(placedId: string, slot: string, componentPath?: string): void {
    const entry = this._elements.get(placedId);
    if (!entry) return;
    const key = componentPath !== undefined
      ? bindingKey(componentPath, slot)
      : [...entry.bindings].find(([, candidate]) => candidate.mapping.slot === slot)?.[0];
    const binding = key ? entry.bindings.get(key) : undefined;
    if (!binding || !entry) return;
    binding.unsub();
    if (binding.connectWaitProblemId) clearProblem(binding.connectWaitProblemId);
    this._releaseFeedbackWriter(binding);
    // Authority (plan-320): unbinding releases BOTH claims — without a binding
    // there is no wasForced tracker left to maintain a latent forced claim.
    // The store-level force itself (channel) is untouched.
    releaseForced(binding.slotId);
    releaseBound(binding.slotId);
    // The role is binding state too (plan-353 F6): without the binding there is
    // nothing to keep it in step, and a stale `feedback` would keep granting a
    // write right to a slot nobody drives any more.
    clearSlotWriteRole(binding.slotId);
    unregisterSlotChannel(binding.slotId);
    entry.bindings.delete(key!);
    this.bindingsVersion++;
    if (binding.sink.kind === 'command') binding.sink.neutralize();
    // Drop any not-yet-flushed relay write queued for this target (e.g. the
    // bind-time seed) so an unbind never lands a stale value on the next tick.
    if (binding.targetName) delete this._pendingWrites[binding.targetName];
    // Drop any live-control state for this slot immediately.
    if (binding.targetName) setSignalLiveControlled(binding.targetName, false);
    let componentLive = false;
    for (const candidate of entry.bindings.values()) {
      if (candidate.resolved.componentPath === binding.resolved.componentPath
        && candidate.role === 'control'
        && (candidate.liveness === 'live' || candidate.liveness === 'hold')) {
        componentLive = true;
        break;
      }
    }
    entry.gates.set(binding.resolved.componentPath, componentLive);
    for (const slotEntry of entry.slots) {
      if (slotEntry.kind === 'unavailable') continue;
      if (slotEntry.componentPath !== binding.resolved.componentPath) continue;
      if (slotEntry.kind === 'mapped-signal') {
        setSignalLiveControlled(slotEntry.targetName, componentLive);
      }
      this._setDirectInstanceGate(slotEntry, componentLive);
    }
    entry.liveControlled = false;
    for (const live of entry.gates.values()) entry.liveControlled ||= live;
    this.onStateChanged?.(placedId);
  }

  /** Release the live-control registrations an element retained after its unbind (placement retirement). */
  releaseElementRegistrations(placedId: string): void {
    const registrations = this._liveControlRegistrations.get(placedId);
    if (!registrations) return;
    this._liveControlRegistrations.delete(placedId);
    for (const { off } of registrations) off();
  }

  /**
   * Release every retained live-control registration whose element node lies in the removed subtree
   * (placement retirement / subtree teardown), whatever its element key (planner id, node path, an earlier
   * unbindAll). A consumer that is still present keeps its registration. Cold path.
   */
  releaseRegistrationsUnder(root: Object3D): void {
    const inside = (node: Object3D): boolean => { for (let p: Object3D | null = node; p; p = p.parent) if (p === root) return true; return false; };
    for (const [id, registrations] of [...this._liveControlRegistrations]) {
      // Release exactly the registrations of instances inside the removed subtree; still-present instances under the same key stay.
      const kept = registrations.filter(({ off, node }) => { if (!inside(node)) return true; off(); return false; });
      if (kept.length === 0) this._liveControlRegistrations.delete(id);
      else if (kept.length !== registrations.length) this._liveControlRegistrations.set(id, kept);
    }
  }

  /** Unbind every slot of an element and forget it (relays + state). */
  unbindAll(placedId: string): void {
    this._unbindAllSilent(placedId);
    this._syncAddedWatch();
    // Also without an element entry: an undo to an empty list must still let a
    // listener clear what it derived from the previous binding set.
    this._emitBindingsChanged(placedId, NO_MAPPINGS);
  }

  /** {@link unbindAll} without the bindings-changed notification (used by applyMappings). */
  _unbindAllSilent(placedId: string): void {
    this._requested.delete(placedId);
    this._retireUnresolvedProblems(placedId);
    const entry = this._elements.get(placedId);
    if (!entry) return;
    for (const binding of [...entry.bindings.values()]) {
      this.unbind(placedId, binding.mapping.slot, binding.resolved.componentPath);
    }
    // Clear any residual live-control flags on its instances/slots.
    for (const s of entry.slots) {
      if (s.kind === 'unavailable') continue;
      if (s.kind === 'mapped-signal') setSignalLiveControlled(s.targetName, false);
      this._setDirectInstanceGate(s, false);
    }
    this._elements.delete(placedId);
    // The finding belongs to the element, not to the session: an element that is
    // gone has no broken links to report. applyMappings re-populates it straight
    // after its own unbindAll, so this does not erase a fresh diagnosis.
    this._unresolved.delete(placedId);
    this.onStateChanged?.(placedId);
  }

  /**
   * Apply a whole list of mappings for an element (used on load / picker save).
   *
   * Mappings that do not resolve are still dropped — that part is unavoidable,
   * a binding to a slot that is not there cannot be honoured. What changed with
   * plan-425 F4 is that they are no longer dropped in SILENCE: each one is
   * recorded, with a second-pass look for where the slot went, and the result is
   * readable via {@link getUnresolvedMappings}. The old `.filter()` swallowed
   * whole broken restores without a word, and the user's report — "my links are
   * gone" — had nothing on the screen to corroborate it.
   */
  applyMappings(placedId: string, node: Object3D, mappings: readonly SignalMapping[]): SignalMapping[] {
    const applied = this._apply(placedId, node, mappings);
    this._emitBindingsChanged(placedId, mappings);
    return applied;
  }

  /** {@link applyMappings} without the bindings-changed notification (also the re-check path). */
  _apply(placedId: string, node: Object3D, mappings: readonly SignalMapping[]): SignalMapping[] {
    this._unbindAllSilent(placedId);
    const entry = this._ensureElement(placedId, node);
    const read = this._readMappings(node, mappings);
    const { applied, unresolved, appliedFrom, unresolvedFrom } = this._resolveMappings(entry.slots, read);
    // Set unconditionally: an element that resolves cleanly must CLEAR a stale
    // finding from an earlier load, or a repaired binding keeps being reported.
    if (unresolved.length > 0) this._unresolved.set(placedId, unresolved);
    else this._unresolved.delete(placedId);
    const request: RequestedMappings = {
      node,
      mappings: mappings.map((m) => ({ ...m })),
      sources: read.map((m) => this._sourceStateOf(m)),
      live: mappings.map(() => null),
      unresolvedAt: mappings.map(() => null),
      waiting: new Set(),
    };
    applied.forEach((m, k) => { request.live[appliedFrom[k]] = m; });
    unresolved.forEach((u, k) => { request.unresolvedAt[unresolvedFrom[k]] = u; });
    this._requested.set(placedId, request);
    this._reportUnresolved(placedId, node, unresolved);
    this._awaitPendingSources(placedId, request, read);
    for (const m of applied) this.bind(placedId, node, m);
    this._syncAddedWatch();
    return applied;
  }

  /**
   * What {@link applyMappings} WOULD bind, without binding anything and without
   * touching the unresolved findings (plan-512). A caller that persists through
   * a document op — whose executor does the real `applyMappings` — uses it to
   * keep the unresolvable links of the same target (`mergeAppliedMappings`).
   * Slots come from the element's cache, or a fresh side-effect-free resolve.
   */
  previewMappings(placedId: string, node: Object3D, mappings: readonly SignalMapping[]): SignalMapping[] {
    const slots = this._elements.get(placedId)?.slots
      ?? resolveBindableSlots(node, this._store, this._registry, this.getElementScope(placedId));
    return this._resolveMappings(slots, this._readMappings(node, mappings)).applied;
  }

  /**
   * plan-769 F19 (Phase 1 — read only): migrate persisted mappings ON READ, in
   * memory. A mapping in the address form (`componentAddress`, no `componentPath`)
   * gets the slot path its address names under the bind target; one whose address
   * names nothing gets a path no slot has, so it lands in the unresolved findings
   * instead of binding by slot name alone. COPIES — the persisted records (layout
   * store, SignalLinks extras) are never touched; nothing is written (F17).
   */
  private _readMappings(node: Object3D, mappings: readonly SignalMapping[]): readonly SignalMapping[] {
    if (!mappings.some((m) => (m.componentPath === undefined && typeof m.componentAddress === 'string' && m.componentAddress)
      || (m.sourceKind === 'internal' && typeof m.sourceAddress === 'string' && m.sourceAddress))) {
      return mappings;
    }
    // plan-769 F15 (Phase 3b): the one reader of the stored form — the component by its
    // address, an internal source by its node's current signal name.
    return mappings.map((m) => {
      const out = fromStoredMapping(m, node, this._registry, this._store);
      if (out.componentPath === undefined && typeof out.componentAddress === 'string' && out.componentAddress) {
        out.componentPath = `${UNRESOLVED_ADDRESS_PREFIX}${out.componentAddress}`;
      }
      return out;
    });
  }

  /** The resolve loop shared by applyMappings and previewMappings — pure over `slots`. */
  private _resolveMappings(
    slots: readonly BindableSlot[],
    mappings: readonly SignalMapping[],
  ): { applied: SignalMapping[]; unresolved: UnresolvedMapping[]; appliedFrom: number[]; unresolvedFrom: number[] } {
    const applied: SignalMapping[] = [];
    const appliedFrom: number[] = [];
    const unresolvedFrom: number[] = [];
    const unresolved: UnresolvedMapping[] = [];
    for (let i = 0; i < mappings.length; i++) {
      const mapping = mappings[i];
      // Address names no signal: not bound, not repaired by name (doc-node-paths.md § 5.4).
      if (mapping.sourceUnresolved) {
        unresolved.push({ mapping: { ...mapping }, reason: 'source-unresolved' });
        unresolvedFrom.push(i);
        continue;
      }
      if (!this.acceptsSource(mapping)) continue;
      const requestedKind = mapping.kind ?? 'mapped-signal';
      const resolves = slots.some((slot) =>
        slot.kind !== 'unavailable'
        && slot.kind === requestedKind
        && slot.slot === mapping.slot
        && (mapping.componentPath === undefined || slot.componentPath === mapping.componentPath));
      if (resolves) {
        applied.push({ ...mapping });
        appliedFrom.push(i);
        continue;
      }
      // Second pass (case B). It NEVER binds — `findRepairCandidate` returning a
      // path means "a human could confirm this", not "this is it". See
      // rv-binding-repair for why an apparently unique match is not proof.
      const lookup = findRepairCandidate(mapping, slots.filter(
        (slot): slot is Exclude<BindableSlot, { kind: 'unavailable' }> =>
          slot.kind !== 'unavailable' && slot.kind === requestedKind));
      unresolved.push({
        mapping: { ...mapping },
        ...(lookup.found
          ? { candidateComponentPath: lookup.componentPath }
          : { reason: lookup.reason }),
      });
      unresolvedFrom.push(i);
    }
    return { applied, unresolved, appliedFrom, unresolvedFrom };
  }

  /**
   * Mappings the last {@link applyMappings} for this element could not bind.
   *
   * Empty is the normal answer. A non-empty one is the raw material for the
   * orphan notice and the bindings overview — including, where the second pass
   * found exactly one, the slot a repair would move the mapping to.
   */
  getUnresolvedMappings(placedId: string): readonly UnresolvedMapping[] {
    return this._unresolved.get(placedId) ?? EMPTY_UNRESOLVED;
  }

  /** Every element with unbindable mappings, for whole-scene reporting. */
  getAllUnresolvedMappings(): ReadonlyMap<string, readonly UnresolvedMapping[]> {
    return this._unresolved;
  }

  // ─── address-bound internal sources (doc-node-paths.md § 5.4) ──

  /** Signal name, NUL+pending / NUL+missing, or null when not addressed. */
  private _sourceStateOf(m: SignalMapping): string | null {
    if (m.sourceKind !== 'internal' || typeof m.sourceAddress !== 'string' || !m.sourceAddress) return null;
    if (m.sourceUnresolved) return `\u0000${m.sourceUnresolved}`;
    return m.signal;
  }

  /** Re-checks addressed sources (viewer: on placement content). */
  recheckSources(): void {
    this._onCatalogChanged();
  }

  /** Re-checks every element with addressed sources (delete, undo, rename, arrival). */
  private _onCatalogChanged(): void {
    if (this._requested.size === 0) return;
    for (const [placedId, request] of [...this._requested]) {
      if (request.sources.some((x) => x !== null)) this._reconcile(placedId, request, false);
    }
  }

  /**
   * Re-binds ONLY the mappings whose addressed source resolves differently now; every
   * other binding of the element stays untouched (no handover, no stopped drive).
   */
  private _reconcile(placedId: string, request: RequestedMappings, force: boolean): void {
    const entry = this._elements.get(placedId);
    if (!entry || this._requested.get(placedId) !== request) return;
    const read = this._readMappings(request.node, request.mappings);
    let changed = force;
    read.forEach((r, i) => {
      const state = this._sourceStateOf(r);
      if (state === request.sources[i]) return;
      changed = true;
      request.sources[i] = state;
      const prev = request.live[i];
      const was = prev ? entry.bindings.get(bindingKey(prev.componentPath ?? '', prev.slot)) : undefined;
      if (prev) this.unbind(placedId, prev.slot, prev.componentPath);
      request.live[i] = null;
      // A control slot whose source vanished goes neutral (as the hold expiry would), not latched.
      if (was && was.role === 'control' && was.sink.kind === 'store' && r.sourceUnresolved
        && was.mapping.enabled && (was.liveness === 'live' || was.liveness === 'hold')) {
        this._queueWrite(was.sink.targetName, was.type === 'bool' ? false : was.type === 'text' ? '' : 0);
      }
      const { applied, unresolved } = this._resolveMappings(entry.slots, [r]);
      request.unresolvedAt[i] = unresolved[0] ?? null;
      if (applied[0]) {
        this.bind(placedId, request.node, applied[0]);
        request.live[i] = applied[0];
        // A sibling may keep the component live: then no transition seeds this slot.
        const nb = entry.bindings.get(bindingKey(applied[0].componentPath ?? '', applied[0].slot));
        if (nb && nb.role === 'control' && nb.liveness === 'live' && !nb.edgeTriggered
          && (entry.gates.get(nb.resolved.componentPath) ?? false)) {
          const current = this._store.get(nb.sourceName);
          if (current !== undefined) this._dispatchToSink(nb, current, true);
        }
      }
    });
    if (!changed) return;
    const list = request.unresolvedAt.filter((u): u is UnresolvedMapping => u !== null);
    if (list.length > 0) this._unresolved.set(placedId, list);
    else this._unresolved.delete(placedId);
    this._reportUnresolved(placedId, request.node, list);
    this._awaitPendingSources(placedId, request, read);
    this._syncAddedWatch();
  }

  /**
   * A source can come back without a catalog event (placement content restored by
   * undo registers its signals directly): while any addressed source is missing or
   * pending, a NEW signal name schedules one re-check (coalesced per microtask).
   */
  _syncAddedWatch(): void {
    let open = false;
    for (const r of this._requested.values()) {
      if (r.sources.some((x) => x !== null && x.charCodeAt(0) === 0)) { open = true; break; }
    }
    if (open && !this._unsubAdded) {
      this._unsubAdded = this._store.onSignalAdded(() => {
        if (this._addedScheduled) return;
        this._addedScheduled = true;
        queueMicrotask(() => { this._addedScheduled = false; this._onCatalogChanged(); });
      });
    } else if (!open && this._unsubAdded) {
      this._unsubAdded();
      this._unsubAdded = null;
    }
  }

  /** A source in a placement still loading waits (R8); arrival or drop re-checks the element. */
  private _awaitPendingSources(placedId: string, request: RequestedMappings, read: readonly SignalMapping[]): void {
    const root = this._registry.rootOfOccurrence(ROOT_OCCURRENCE);
    if (!root) return;
    for (const m of read) {
      const address = m.sourceAddress;
      // A dropped wait is final; a queued one is not queued twice.
      if (m.sourceUnresolved !== 'pending' || !address || this._droppedSources.has(address) || request.waiting.has(address)) continue;
      request.waiting.add(address);
      this._registry.whenResolved(root, { address }, () => {
        request.waiting.delete(address);
        this._reconcile(placedId, request, false);
      }, () => {
        request.waiting.delete(address);
        this._droppedSources.add(address);
        this._reconcile(placedId, request, true);
      });
    }
  }

  /** Retire-then-report the element's address-based misses in Problems. */
  private _reportUnresolved(placedId: string, node: Object3D, unresolved: readonly UnresolvedMapping[]): void {
    this._retireUnresolvedProblems(placedId);
    const nodePath = this._registry.getPathForNode(node) ?? node.name;
    const ids: string[] = [];
    for (const { mapping } of unresolved) {
      const sourceMissing = mapping.sourceUnresolved === 'missing'
        || (mapping.sourceUnresolved === 'pending' && !!mapping.sourceAddress && this._droppedSources.has(mapping.sourceAddress));
      const componentMissing = !mapping.sourceUnresolved
        && typeof mapping.componentPath === 'string' && mapping.componentPath.startsWith(UNRESOLVED_ADDRESS_PREFIX);
      if (!sourceMissing && !componentMissing) continue;
      const where = componentMissing ? mapping.componentAddress ?? '' : mapping.componentPath ?? '.';
      const id = `${SIGNAL_BINDING_UNRESOLVED_CODE}:${placedId}:${where}:${mapping.slot}`;
      ids.push(id);
      reportProblem({
        id,
        severity: 'error',
        code: SIGNAL_BINDING_UNRESOLVED_CODE,
        title: sourceMissing
          ? `Linked signal not found: ${mapping.signal}`
          : `Linked component not found: ${mapping.slot}`,
        detail: sourceMissing
          ? `Slot "${mapping.slot}" on "${nodePath}" is linked to the model signal at ${mapping.sourceAddress} `
            + `(last known as "${mapping.signal}"). That node carries no signal any more, so the slot stays unlinked; `
            + 'a signal with the same name elsewhere is not used. Link the slot again.'
          : `A signal link on "${nodePath}" names its component by ${mapping.componentAddress}, and no node `
            + `answers that address. The slot "${mapping.slot}" stays unlinked. Link the slot again.`,
        nodePath,
      });
    }
    if (ids.length > 0) this._problemIds.set(placedId, ids);
  }

  private _retireUnresolvedProblems(placedId: string): void {
    const ids = this._problemIds.get(placedId);
    if (!ids) return;
    this._problemIds.delete(placedId);
    for (const id of ids) clearProblem(id);
  }

  // ─── tick ────────────────────────────────────────────────────────────

  /**
   * Per-tick resolve. Runs in TickStage.PRE (after WS flush, before drive
   * physics). Determines live-control per element with a dt-accumulated hold
   * timer, applies the gate, drives unlinked slots to off, then flushes the
   * batched relay writes via `setMany`.
   */
  tick(dt: number): void {
    const dtMs = dt * 1000;
    let feedbackReady = true;

    for (const [placedId, entry] of this._elements) {
      // Source present = ≥1 enabled binding whose CONNECT source exists in the
      // store with a compatible type (mismatch → not a valid live source).
      // `hasEnabledBinding` is folded into the same pass (an early break implies
      // it is already true) — no per-tick `[...values()]` spread allocation.
      const wasLive = entry.liveControlled;
      let stateChanged = false;
      let anyLive = false;
      for (const b of entry.bindings.values()) {
        const previous = b.liveness;
        const previousRole = b.role;
        this._updateBindingLiveness(b, dtMs);
        this._syncConnectWaitProblem(placedId, entry, b);
        if (previous !== b.liveness || previousRole !== b.role || b.enabled !== b.mapping.enabled) this.bindingsVersion++;
        b.enabled = b.mapping.enabled;
        // A missing provider is still unresolved, rather than proof that there
        // is no feedback to send. In particular REST provider discovery may lag WS.
        if (b.mapping.enabled && ((b.role === 'feedback' && b.liveness === 'pending')
          || (mappingSourceKind(b.mapping) === 'connect' && b.mapping.direction === 'plcInput'
            && this._store.signalProviderCount === 0))
          && this._isFeedbackOwner(b)) feedbackReady = false;
        stateChanged ||= previous !== b.liveness;
        // Authority claims (plan-320): claim/release ONLY on liveness edges —
        // the cached SlotId is reused, no string building in the 60Hz tick.
        // 'hold' keeps the bound claim (the live-control gate stays on).
        const wasBound = previous === 'live' || previous === 'hold';
        const nowBound = b.liveness === 'live' || b.liveness === 'hold';
        if (nowBound !== wasBound) {
          if (nowBound) claimBound(b.slotId);
          else releaseBound(b.slotId);
        }
        if (b.role === 'control' && (b.liveness === 'live' || b.liveness === 'hold')) anyLive = true;

        if (b.role === 'control' && b.liveness === 'live' && previous !== 'live'
          && (entry.gates.get(b.resolved.componentPath) ?? false) && !b.edgeTriggered) {
          const current = this._store.get(b.sourceName);
          if (current !== undefined) this._dispatchToSink(b, current, true);
        }

        if (b.role === 'feedback' && b.liveness === 'live' && (previous !== 'live' || previousRole !== 'feedback')) {
          this.feedbackLiveVersion++;
          this._sampleFeedback(b, true);
        }

        if (b.sink.kind === 'store') {
          const forced = this._store.isForced(b.sink.targetName);
          if (b.role === 'control' && b.liveness === 'live' && b.wasForced && !forced && !b.edgeTriggered) {
            const current = this._store.get(b.sourceName);
            if (current !== undefined) this._dispatchToSink(b, current, true);
          }
          // Authority (plan-320): the force overlays as a LATENT claim on the
          // wasForced edge — releasing it restores 'bound' (claim stack); the
          // value redispatch is the dispatch above, unchanged.
          if (forced !== b.wasForced) {
            if (forced) claimForced(b.slotId);
            else releaseForced(b.slotId);
          }
          b.wasForced = forced;
        }

        if (b.role === 'control' && b.liveness === 'disconnected'
          && previous !== 'disconnected' && b.hasBeenLive) {
          this._neutralizeSink(b);
        }
      }

      entry.liveControlled = anyLive;
      this._refreshComponentGates(entry, wasLive);
      if (anyLive) {
        // Reconnect hold only while there IS still an enabled binding whose source
        // was lost — a fully-unbound element drops to self-sim immediately.
        entry.liveControlled = true;
      } else {
        entry.liveControlled = false;
      }

      // Apply the gate to every slot of the element.
      for (const slot of entry.slots) {
        if (slot.kind === 'unavailable') continue;
        const control = this._deriveSlotRole(slot) === 'control';
        const componentOn = entry.gates.get(slot.componentPath) ?? false;
        if (slot.kind === 'mapped-signal') setSignalLiveControlled(slot.targetName, control && componentOn);
        this._setDirectInstanceGate(slot, componentOn);
        // Unlinked slots of a LIVE element → off / neutral (no hold).
        if (componentOn && control && slot.kind === 'mapped-signal'
          && !entry.bindings.has(bindingKey(slot.componentPath, slot.slot))) {
          this._queueWrite(slot.targetName, slot.type === 'bool' ? false : slot.type === 'text' ? '' : 0);
        }
      }

      if (!wasLive && entry.liveControlled) {
        for (const slot of entry.slots) {
          if (slot.kind !== 'unavailable') slot.drive?.stop();
        }

        for (const binding of entry.bindings.values()) {
          if (binding.role !== 'control' || binding.liveness !== 'live' || binding.edgeTriggered) continue;
          const current = this._store.get(binding.sourceName);
          if (current !== undefined) this._dispatchToSink(binding, current, true);
        }
        this._flushWrites();

        for (const binding of entry.bindings.values()) {
          if (binding.role === 'control' && binding.liveness === 'live'
            && !binding.edgeTriggered && binding.sink.kind === 'store') {
            this._store.redispatch(binding.sink.targetName);
          }
        }
      }

      if (stateChanged || wasLive !== entry.liveControlled) this.onStateChanged?.(placedId);
    }

    this._flushWrites();
    this.feedbackReconcileReady = feedbackReady;
    this.feedbackEvaluationVersion++;
  }

  // ─── state query ─────────────────────────────────────────────────────

  /** Current binding state of an element (for the 3D badge). */
  getElementState(placedId: string): ElementBindingState {
    const entry = this._elements.get(placedId);
    if (!entry || entry.bindings.size === 0) return 'unbound';

    let live = false;
    let pending = false;
    for (const b of entry.bindings.values()) {
      if (b.liveness === 'conflict') return 'conflict';
      if (b.liveness === 'live' || b.liveness === 'hold') live = true;
      else if (b.liveness === 'pending') pending = true;
    }
    if (live) return 'live';
    if (pending) return 'pending';
    return 'disconnected';
  }

  /** Provider-specific state of one binding, exposed for status UI and tests. */
  getBindingLiveness(placedId: string, slot: string, componentPath?: string): SlotLiveness | undefined {
    const entry = this._elements.get(placedId);
    if (componentPath !== undefined) return entry?.bindings.get(bindingKey(componentPath, slot))?.liveness;
    for (const binding of entry?.bindings.values() ?? []) {
      if (binding.mapping.slot === slot) return binding.liveness;
    }
    return undefined;
  }

  /** True when the element is currently driven by live signals. */
  isLive(placedId: string): boolean {
    return this._elements.get(placedId)?.liveControlled ?? false;
  }

  /**
   * Canonical SlotId of an active binding (plan-320) — the cached id allocated
   * in bind(), exposed for authority queries and tests. Undefined when the
   * (element, slot) pair has no binding.
   */
  getSlotId(placedId: string, slot: string, componentPath?: string): SlotId | undefined {
    const entry = this._elements.get(placedId);
    if (componentPath !== undefined) return entry?.bindings.get(bindingKey(componentPath, slot))?.slotId;
    for (const binding of entry?.bindings.values() ?? []) {
      if (binding.mapping.slot === slot) return binding.slotId;
    }
    return undefined;
  }

  /**
   * All CONNECT source signal names currently linked (manual or auto-derived,
   * enabled bindings). Used by the interface signal list to flag linked signals.
   */
  getLinkedSourceNames(): Set<string> {
    const names = new Set<string>();
    for (const entry of this._elements.values()) {
      for (const b of entry.bindings.values()) {
        if (b.mapping.enabled) names.add(b.sourceName);
      }
    }
    return names;
  }

  /**
   * For each linked CONNECT source signal, the model element(s) it drives —
   * node path + slot + placedId. Lets the interface signal list show WHAT a
   * signal is linked to and navigate to it on click.
   *
   * `componentType` / `label` are the DISPLAY pair (plan-353 F2), taken from the
   * resolved slot that this binding already holds — no second lookup and no
   * second humanisation: `resolved.label` is the label SSOT
   * (`rv-binding-slot-resolver.ts`, plan-341 Phase 4) and `componentType` is the
   * technical rv_extras key, shown verbatim (`Drive_Simple`, not "Drive").
   * Both stay OPTIONAL — hand-built slot fixtures legitimately have neither, and
   * `slot` above remains the identity a consumer keys on.
   */
  getLinksForSource(): Map<string, SourceLink[]> {
    const map = new Map<string, SourceLink[]>();
    for (const [placedId, entry] of this._elements) {
      const path = NodeRegistry.computeNodePath(entry.node);
      for (const b of entry.bindings.values()) {
        if (!b.mapping.enabled) continue;
        const arr = map.get(b.sourceName) ?? [];
        const link: SourceLink = { path, slot: b.mapping.slot, placedId };
        if (b.resolved.componentType !== undefined) link.componentType = b.resolved.componentType;
        if (b.resolved.label !== undefined) link.label = b.resolved.label;
        arr.push(link);
        map.set(b.sourceName, arr);
      }
    }
    return map;
  }

  /** Visit active text relays without exposing mutable binding state. */
  forEachTextBinding(visit: TextBindingVisitor, includeDisabled = false): void {
    const rows: Parameters<TextBindingVisitor>[] = [];
    for (const entry of this._elements.values()) for (const b of entry.bindings.values()) {
      if (b.type !== 'text'
        || (!includeDisabled && !b.mapping.enabled) || (b.liveness !== 'live' && b.liveness !== 'hold')) continue;
      rows.push([b.instance, b.resolved.slot, b.sourceName, b.targetName, b.role, enabled(b.mapping)]);
    }
    for (const row of rows) visit(...row);
  }

  /**
   * The CONNECT source signal an internal store signal is relayed FROM, or
   * undefined. Display-path helper (plan-325 chain indicator): a slot assigned
   * to an internal signal shows that signal's own external CONNECT mapping
   * (`slot ← internal ← CONNECT`). Never called per tick.
   */
  getConnectSourceForTarget(targetName: string): string | undefined {
    return this._connectBindingForTarget(targetName)?.sourceName;
  }

  /** All active external mappings for a write decision. Display helpers may
   * pick the first one, but adoption must disambiguate by provider and address. */
  connectMappingsForTarget(targetName: string) {
    const refs = [];
    for (const entry of this._elements.values()) {
      for (const b of entry.bindings.values()) {
        if (b.targetName !== targetName || !b.mapping.enabled || mappingSourceKind(b.mapping) !== 'connect') continue;
        refs.push({ signal: b.sourceName, interfaceId: b.mapping.interfaceId, topic: b.mapping.topic });
      }
    }
    return refs;
  }

  /** Provider state of the same relay used by the slot row's chain indicator. */
  getConnectLivenessForTarget(targetName: string): SlotLiveness | undefined {
    return this._connectBindingForTarget(targetName)?.liveness;
  }

  private _connectBindingForTarget(targetName: string): SlotBinding | undefined {
    for (const entry of this._elements.values()) {
      for (const b of entry.bindings.values()) {
        if (b.targetName === targetName
          && b.mapping.enabled
          && mappingSourceKind(b.mapping) === 'connect') {
          return b;
        }
      }
    }
    return undefined;
  }

  /**
   * Write a value FROM the viewer back to a bound CONNECT source (viewer→PLC).
   * Honours the direction guard: only `plcInput` slots are writable; a write to
   * a `plcOutput` (read-only) slot is ignored. Returns true when the write was
   * applied.
   */
  writeToSource(
    placedId: string,
    slot: string,
    value: SignalValue,
    componentPath?: string,
  ): boolean {
    const entry = this._elements.get(placedId);
    const b = componentPath !== undefined
      ? entry?.bindings.get(bindingKey(componentPath, slot))
      : [...(entry?.bindings.values() ?? [])].find(candidate => candidate.mapping.slot === slot);
    if (!b || !b.mapping.enabled) return false;
    // Owner-only feedback (plan-320 Phase 3): a non-owner multiuser client
    // never publishes feedback back to the source.
    if (!this._isFeedbackOwner(b)) return false;
    const standaloneLegacyWrite = this._store.signalProviderCount === 0
      && b.mapping.direction === 'plcInput';
    // Internal source (plan-325): a writable (plcInput) internal binding
    // accepts viewer writes onto its internal source signal regardless of the
    // CONNECT provider situation — the source lives in the store itself.
    const internalWrite = mappingSourceKind(b.mapping) === 'internal'
      && b.mapping.direction === 'plcInput';
    if ((b.role !== 'feedback' && !standaloneLegacyWrite && !internalWrite) || b.fanInConflict) return false;
    this._writer.set(b.sourceName, value);
    return true;
  }

  /**
   * Owner check for feedback publication (plan-320 Phase 3): only the session
   * owner publishes feedback. Checked on BOTH the component instance AND the
   * drive — the MultiuserPlugin sets `isOwner = false` per instance when the
   * server takes authority; an instance without the flag counts as owner.
   */
  private _isFeedbackOwner(b: SlotBinding): boolean {
    if (b.drive && b.drive.isOwner === false) return false;
    const instance = b.instance as { isOwner?: boolean } | null;
    if (instance && instance.isOwner === false) return false;
    return true;
  }

  // ─── dispose ─────────────────────────────────────────────────────────

  dispose(): void {
    this._reader[1]();
    this._unsubCatalog();
    this._unsubAdded?.();
    this._unsubAdded = null;
    for (const [placedId] of [...this._elements]) this.unbindAll(placedId);
    for (const registrations of this._liveControlRegistrations.values()) {
      for (const { off: unregister } of registrations) unregister();
    }
    this._liveControlRegistrations.clear();
    this._elements.clear();
    this._scopes.clear();
    this._unresolved.clear();
    this._requested.clear();
    this._droppedSources.clear();
    for (const placedId of [...this._problemIds.keys()]) this._retireUnresolvedProblems(placedId);
    this._feedbackWriters.clear();
    for (const k in this._pendingWrites) delete this._pendingWrites[k];
  }

  // ─── internal ────────────────────────────────────────────────────────

  /** True when a binding's source type cannot drive the slot type. */
  private _slotConflict(b: SlotBinding): boolean {
    const t = this._store.getType(b.sourceName);
    if (!t) return false; // unknown source type → no conflict claim (suffix etc.)
    const lower = t.toLowerCase();
    const sourceIsText = lower.includes('text');
    if (sourceIsText || b.type === 'text') return sourceIsText !== (b.type === 'text');
    const sourceIsBool = lower.includes('bool');
    const sourceIsFloat = lower.includes('float');
    if (b.type === 'bool' && !sourceIsBool) return true;
    if (b.type === 'float' && sourceIsBool) return true;
    if (b.type === 'int' && sourceIsFloat) return true;
    return false;
  }

  /** Diagnose only the legacy default; neither change the mapping nor resolve a provider. */
  private _syncConnectWaitProblem(placedId: string, entry: ElementEntry, b: SlotBinding): void {
    const waiting = b.mapping.sourceKind === undefined
      && b.resolved.kind === 'direct-property'
      && b.liveness === 'pending'
      && (!b.drive || b.drive.isOwner)
      && this._store.get(b.sourceName) !== undefined
      && this._store.getPath(b.sourceName) !== undefined
      && !this._store.hasInterfaceOwner(b.sourceName);
    if (!waiting) {
      if (b.connectWaitProblemId) {
        clearProblem(b.connectWaitProblemId);
        b.connectWaitProblemId = undefined;
      }
      return;
    }
    if (b.connectWaitProblemId) return;
    const nodePath = this._registry.getPathForNode(entry.node) ?? entry.node.name;
    const id = `${SIGNAL_BINDING_WAITS_FOR_CONNECT_CODE}:${placedId}:${b.resolved.componentPath}:${b.mapping.slot}`;
    b.connectWaitProblemId = id;
    reportProblem({
      id,
      severity: 'warning',
      code: SIGNAL_BINDING_WAITS_FOR_CONNECT_CODE,
      title: 'Signal binding waits for CONNECT',
      detail: `Slot "${b.mapping.slot}" on "${nodePath}" (${placedId}), component "${b.resolved.componentPath}": `
        + `source "${b.sourceName}" has no sourceKind, so it defaults to CONNECT, but no CONNECT/interface `
        + 'provides this model signal and the binding stays pending. Rebind it in the CONNECT panel or re-save the file.',
      nodePath,
    });
  }

  private _updateBindingLiveness(b: SlotBinding, dtMs: number): void {
    const nextRole = this._deriveSlotRole(b.resolved);
    if (nextRole !== b.role) {
      if (b.role === 'feedback') this._releaseFeedbackWriter(b);
      b.role = nextRole;
      // Keep the gate's mirror in step (plan-353 F6). The role really does
      // change at runtime — the derivation depends on the store type and the
      // provider count, both of which arrive after a gateway connect — so a
      // register-once-at-bind mirror would go stale on exactly the transition
      // that matters (unknown → feedback once the PLC type is known).
      registerSlotWriteRole(b.slotId, nextRole);
      b.fanInConflict = false;
      if (b.role === 'feedback') this._claimFeedbackWriter(b);
    } else if (b.role === 'feedback' && b.fanInConflict) {
      this._claimFeedbackWriter(b);
    }
    if (!b.mapping.enabled) {
      b.liveness = 'disconnected';
      b.holdTimer = 0;
      return;
    }

    this._resolveLateProvider(b);

    if (b.role === 'unknown' || b.fanInConflict || this._slotConflict(b)) {
      b.liveness = 'conflict';
      b.holdTimer = 0;
      return;
    }

    const internalSource = mappingSourceKind(b.mapping) === 'internal';

    if (!internalSource && this._store.getSignalProviderCount(b.sourceName) > 1) {
      b.liveness = 'conflict';
      b.holdTimer = 0;
      return;
    }

    if (b.drive && !b.drive.isOwner) {
      b.liveness = 'pending';
      b.holdTimer = 0;
      return;
    }

    let providerRegistered = false;
    let providerConnected = false;
    if (internalSource) {
      // Internal source (plan-325 S1): an internal model signal is its own
      // provider — its presence in the store makes the binding live even while
      // a CONNECT session has providers registered. BOTH flags are derived
      // from the same presence check (re-review R1: setting only
      // providerRegistered would strand the binding in 'disconnected' at the
      // providerConnected gate below).
      providerRegistered = this._store.get(b.sourceName) !== undefined;
      providerConnected = providerRegistered;
    } else if (b.resolved.kind === 'mapped-signal' && this._store.signalProviderCount === 0) {
      // Compatibility for standalone engine use without an interface layer.
      providerRegistered = this._store.get(b.sourceName) !== undefined;
      providerConnected = providerRegistered;
    } else if (b.mapping.interfaceId) {
      providerRegistered = this._store.hasSignalProviderByParts(
        b.mapping.interfaceId,
        b.mapping.topic,
        b.sourceName,
      );
      providerConnected = providerRegistered
        && this._store.isSignalProviderConnectedByParts(b.mapping.interfaceId, b.mapping.topic);
    }

    if (!providerRegistered) {
      // Hold grace period also covers the internal branch (plan-325 S1): a
      // vanished internal source signal (practically only model switch/reload)
      // gets the same reconnect hold as a CONNECT source — no status flicker.
      if ((internalSource || (b.resolved.kind === 'mapped-signal' && this._store.signalProviderCount === 0))
        && b.hasBeenLive && b.holdTimer > 0) {
        b.holdTimer = Math.max(0, b.holdTimer - dtMs);
        b.liveness = b.holdTimer > 0 ? 'hold' : 'disconnected';
        return;
      }
      b.liveness = 'pending';
      b.holdTimer = 0;
      return;
    }

    if (providerConnected) {
      b.liveness = 'live';
      b.holdTimer = this.holdMs;
      b.hasBeenLive = true;
      return;
    }

    if (b.hasBeenLive && b.holdTimer > 0) {
      b.holdTimer = Math.max(0, b.holdTimer - dtMs);
      b.liveness = b.holdTimer > 0 ? 'hold' : 'disconnected';
      return;
    }

    b.liveness = 'disconnected';
  }

  /**
   * Late provider resolution (plan-421 F2) — the fix for "the order must not
   * matter".
   *
   * `bind()` resolves a names-only CONNECT mapping (no `interfaceId`) against
   * the providers that happen to exist AT THAT MOMENT, exactly once. Load the
   * model before CONNECT is up and there are none, so the binding stays
   * `pending` forever — the reported "links are gone after reload". Running the
   * same resolution per tick makes model→connect and connect→model end in the
   * same state, with or without a persisted `interfaceId`.
   *
   * Hot path: a resolved binding costs one truthy check. An unresolved one adds
   * an allocation-free provider COUNT; the allocating identity lookup happens
   * ONCE, at the transition to exactly one provider. More than one provider is
   * left to the conflict branch below — never guess.
   *
   * ATOMIC (SOL-R1-3): the feedback claim is keyed by (interfaceId, topic,
   * signal), which the empty `interfaceId` is part of. The old claim is
   * therefore released BEFORE the identity moves and re-taken after — releasing
   * afterwards would look up a key that no longer exists and strand the writer
   * entry, so fan-in would misreport for the rest of the session.
   *
   * Purely IN-MEMORY: no persistence, no ops, no undo entries, no events
   * (plan-421 decision log; persist-back is the F4 follow-up). A reload simply
   * resolves again. Once resolved, the identity is STABLE: if that provider
   * disappears the binding drops out of `live` rather than silently adopting a
   * different provider of the same signal name (SOL-R2-4 — no guessing).
   */
  private _resolveLateProvider(b: SlotBinding): void {
    if (b.mapping.interfaceId) return;
    if (b.resolved.kind === 'direct-property') return;
    if (mappingSourceKind(b.mapping) !== 'connect') return;
    if (this._store.getSignalProviderCount(b.sourceName) !== 1) return;
    const providers = this._store.getSignalProviders(b.sourceName);
    const provider = providers.length === 1 ? providers[0] : undefined;
    // An empty interfaceId would stay falsy and re-enter this path every tick.
    if (!provider?.interfaceId) return;

    this._releaseFeedbackWriter(b);
    b.mapping.interfaceId = provider.interfaceId;
    b.mapping.topic = provider.topic;
    b.feedbackKey = signalSourceKey({
      interfaceId: provider.interfaceId,
      ...(provider.topic !== undefined ? { topic: provider.topic } : {}),
      signal: b.sourceName,
    });
    this._claimFeedbackWriter(b);
  }

  // Role derivation reads ONLY the SLOT side (targetName / descriptor) — an
  // internal source (plan-325) changes nothing here; verified, not modified.
  private _deriveSlotRole(slot: BindableSlot): SlotRole {
    if (slot.kind === 'direct-property') return 'control';
    if (slot.kind === 'direct-feedback') return 'feedback';
    if (slot.kind === 'unavailable') return 'unknown';
    // Preserve the pre-provider standalone engine contract used by legacy
    // embeds. Productive CONNECT routing always has provider registrations and
    // therefore follows the strict three-stage role derivation below.
    if (this._store.signalProviderCount === 0) return 'control';
    const registeredType = this._store.getType(slot.targetName)?.toLowerCase();
    if (registeredType?.includes('plcoutput')) return 'control';
    if (registeredType?.includes('plcinput')) return 'feedback';
    if (!registeredType && slot.descriptorRoleFallback) {
      return slot.direction === 'plcOutput' ? 'control' : 'feedback';
    }
    return 'unknown';
  }

  private _claimFeedbackWriter(b: SlotBinding): void {
    if (b.role !== 'feedback' || !b.feedbackKey) return;
    const existing = this._feedbackWriters.get(b.feedbackKey);
    b.fanInConflict = existing !== undefined && existing !== b.ownerKey;
    if (!b.fanInConflict) this._feedbackWriters.set(b.feedbackKey, b.ownerKey);
  }

  private _releaseFeedbackWriter(b: SlotBinding): void {
    if (b.role !== 'feedback' || !b.feedbackKey) return;
    if (this._feedbackWriters.get(b.feedbackKey) === b.ownerKey) {
      this._feedbackWriters.delete(b.feedbackKey);
    }
  }

  private _refreshComponentGates(entry: ElementEntry, wasElementLive: boolean): void {
    for (const [componentPath, previous] of entry.gates) {
      let current = false;
      for (const binding of entry.bindings.values()) {
        if (binding.resolved.componentPath === componentPath
          && binding.role === 'control'
          && (binding.liveness === 'live' || binding.liveness === 'hold')) {
          current = true;
          break;
        }
      }
      entry.gates.set(componentPath, current);
      if (!wasElementLive || previous || !current) continue;

      for (const slot of entry.slots) {
        if (slot.kind !== 'unavailable' && slot.componentPath === componentPath) slot.drive?.stop();
      }
      for (const binding of entry.bindings.values()) {
        if (binding.resolved.componentPath !== componentPath
          || binding.role !== 'control'
          || binding.liveness !== 'live'
          || binding.edgeTriggered) continue;
        const currentValue = this._store.get(binding.sourceName);
        if (currentValue !== undefined) this._dispatchToSink(binding, currentValue, true);
      }
      this._flushWrites();
      for (const binding of entry.bindings.values()) {
        if (binding.resolved.componentPath === componentPath
          && binding.role === 'control'
          && binding.liveness === 'live'
          && !binding.edgeTriggered
          && binding.sink.kind === 'store') {
          this._store.redispatch(binding.sink.targetName);
        }
      }
    }
  }


  private _queueWrite(name: string, value: SignalValue): void {
    if (this._hasOtherLiveControlOwner(name)) return;
    this._pendingWrites[name] = value;
  }

  /** The relay may write only when no owner other than `binding` holds the signal. */
  private _hasOtherLiveControlOwner(name: string): boolean {
    const owners = liveControlOwners(name);
    return owners.size > (owners.has('binding') ? 1 : 0);
  }

  private _dispatchToSink(b: SlotBinding, value: SignalValue, replay = false): void {
    if (b.sink.kind === 'store') {
      // This level is already effective. Feeding it back into its own channel
      // would apply a non-idempotent transformation twice (single/batch relay).
      if (b.sink.targetName !== b.sourceName) this._queueWrite(b.sink.targetName, value);
    }
    else if (b.sink.kind === 'command') {
      if (b.sink.reapply) {
        const source = this.getConnectSourceForTarget(b.sourceName) ?? b.sourceName;
        const id = b.mapping.interfaceId;
        replay ||= (!!id && !this._store.isInterfaceSynchronized(id))
          || !isSignalSourceSynchronized(this._store, source);
      }
      if (replay && b.sink.reapply) b.sink.reapply(value);
      else b.sink.command(value);
    }
  }

  private _neutralizeSink(b: SlotBinding): void {
    if (b.sink.kind === 'store') {
      this._queueWrite(b.sink.targetName, b.type === 'bool' ? false : b.type === 'text' ? '' : 0);
    } else if (b.sink.kind === 'command') {
      b.sink.neutralize();
    }
  }

  /** Read active feedback authority. Direct feedback is raw; when the source
   * has a transformation it must cross the store once before being reported.
   * storeBacked also protects same-channel model levels awaiting provider discovery;
   * those pending bindings contribute no outgoing values until they become live.
   */
  collectFeedbackLevels(out: Map<string, SignalValue>, storeBacked?: Set<string>): void {
    for (const entry of this._elements.values()) {
      for (const b of entry.bindings.values()) {
        if (storeBacked && b.resolved.kind === 'mapped-signal' && b.resolved.targetName === b.sourceName
          && b.mapping.enabled && !b.fanInConflict && this._isFeedbackOwner(b)
          && ((b.role === 'feedback' && b.liveness === 'pending')
            || (mappingSourceKind(b.mapping) === 'connect' && b.mapping.direction === 'plcInput' && this._store.signalProviderCount === 0))) {
          storeBacked.add(b.sourceName);
        }
        if ((b.resolved.kind !== 'direct-feedback' && b.resolved.kind !== 'mapped-signal')
          || b.role !== 'feedback' || b.liveness !== 'live' || b.fanInConflict
          || !b.mapping.enabled || !this._isFeedbackOwner(b)) continue;
        const value = b.resolved.kind === 'direct-feedback'
          ? b.resolved.source.readFeedbackSlot(b.resolved.slot)
          : this._store.get(b.resolved.targetName);
        if (value === undefined) continue;
        let effective = value;
        if (this._store.isScenarioFaulted(b.sourceName)) {
          if ((b.resolved.kind === 'direct-feedback' || b.resolved.targetName !== b.sourceName)
            && this._store.getRaw(b.sourceName) !== value) {
            this._writer.set(b.sourceName, value);
          }
          effective = this._store.get(b.sourceName) ?? value;
          // The authoritative sample now lives in this channel, including for
          // direct feedback. A gateway snapshot must not replace its raw level
          // between sampling and initial write reconciliation.
          storeBacked?.add(b.sourceName);
        }
        out.set(b.sourceName, effective);
        if (b.resolved.kind === 'mapped-signal' && b.resolved.targetName === b.sourceName) {
          storeBacked?.add(b.sourceName);
        }
      }
    }
  }

  private _sampleFeedback(b: SlotBinding, force = false): void {
    if ((b.resolved.kind !== 'direct-feedback' && b.resolved.kind !== 'mapped-signal')
      || b.role !== 'feedback'
      || b.liveness !== 'live'
      || b.fanInConflict
      || !b.mapping.enabled
      // Owner-only feedback (plan-320 Phase 3): non-owner clients stay silent.
      || !this._isFeedbackOwner(b)) return;
    // A mapped feedback signal can stay unchanged while its provider is away.
    // Replay its held level on bind/reconnect just like direct feedback, without
    // redispatching the store channel to unrelated subscribers.
    const value = b.resolved.kind === 'direct-feedback'
      ? b.resolved.source.readFeedbackSlot(b.resolved.slot)
      : this._store.get(b.resolved.targetName);
    if (value === undefined) return;
    if (!force && b.hasFeedbackSample && value === b.lastFeedbackValue) return;
    b.lastFeedbackValue = value;
    b.hasFeedbackSample = true;
    if (b.resolved.kind === 'mapped-signal' && b.resolved.targetName === b.sourceName) return;
    this._writer.set(b.sourceName, value);
  }

  /**
   * Flush the batched relay writes — DRAIN LOOP (plan-325 S2, binding):
   * `setMany` notifies synchronously, and a chain binding (slot ← internal ←
   * extern) queues NEW writes during that notify. The pending object is
   * swapped against a fresh one BEFORE each setMany, and the loop repeats
   * until nothing is queued — so a chain settles IN THE SAME tick (test 9.11).
   * {@link MAX_FLUSH_DRAIN_CYCLES} caps pathological cycles (A→B→A); residual
   * writes stay queued for the next tick and a dev warning is emitted.
   */
  private _flushWrites(): void {
    for (let cycle = 0; cycle < MAX_FLUSH_DRAIN_CYCLES; cycle++) {
      let any = false;
      for (const _k in this._pendingWrites) { any = true; break; }
      if (!any) return;
      const batch = this._pendingWrites;
      this._pendingWrites = {};
      // An owner may have claimed AFTER enqueue (e.g. an interface batch).
      // Recheck immediately before the relay writer bypasses the store gate.
      for (const name in batch) {
        if (this._hasOtherLiveControlOwner(name)) delete batch[name];
      }
      this._writer.setMany(batch);
    }
    if (import.meta.env.DEV) {
      let residual = false;
      for (const _k in this._pendingWrites) { residual = true; break; }
      if (residual) {
        console.warn('[rv] SignalBindingManager: relay drain cap reached — '
          + 'possible relay cycle (A→B→A); residual writes deferred to the next tick');
      }
    }
  }
}
