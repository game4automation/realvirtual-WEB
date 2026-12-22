// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * rv-connection-mode.ts — Simulation / PLC mode of a model (plan-539 F15 / F15b).
 *
 * The viewer's global connection state gates every logic root with
 * `Active: Connected / Disconnected` (plan-538). It defaults to `Connected`
 * (Unity "Connected mode" parity), so a virtual PLC (`Active: Disconnected`)
 * never ran in a plain viewer. A model now says how it starts:
 *
 *  - **`ConnectionMode` component** (one per model, on a dedicated node) with
 *    `StartMode: 'Simulation' | 'PLC'`. `Simulation` → `Disconnected` (the
 *    virtual PLC runs), `PLC` → `Connected`. Absent → Simulation: a model
 *    without the component starts with its virtual PLC running; a real PLC
 *    still takes over on its first write (below).
 *  - **{@link ConnectionModeController}** — owned by the viewer. Applies the
 *    start mode at load (before the logic starts), switches on demand (the
 *    Simulation / PLC toggle, `web_sim_mode`) and writes `StartMode` back into
 *    the document so the next save keeps it.
 *
 * **Interface takeover (F15b).** A connected interface alone changes nothing
 * — CONNECT may carry an unrelated test interface. An interface TAKES OVER
 * (mode "PLC (interface)", toggle locked) only from its first write of a value
 * to one of the MODEL's PLC output signals (`PLCOutputBool/Float/Int` nodes of
 * the loaded model, `SIM_*` helpers excluded). The takeover switches the logic
 * BEFORE that batch reaches the store (via the host), so the plan-538
 * deactivation of the virtual PLC cannot overwrite what the PLC just wrote.
 *
 * **Connection loss keeps PLC — for every interface.** A takeover ends when the
 * interface disconnects, when its gateway has no enabled and connected source any
 * more (a source that reports stale data counts as not connected), or when its
 * discovered signals no longer contain any model output. The model then STAYS in
 * PLC mode ("PLC · connection lost"): the virtual PLC does not start, the model
 * outputs keep their last values. Falling back to Simulation on its own would let
 * the virtual PLC drive a model whose real controller is only briefly away
 * (download, restart, cable). Only the user (toggle, `sim.setConnectionMode`) or
 * loading a model leaves PLC; the interface takes over again with its next write.
 * The rule lives here, in the one controller every interface reports to, so no
 * interface type can behave differently.
 *
 * Engine layer: no viewer import — the controller talks to a narrow host.
 * Named "Simulation / PLC" on purpose: the workspace mode "Commissioning" is
 * something else.
 */

import type { Object3D } from 'three';
import type { ComponentSchema, RVComponent } from './rv-component-registry';
import { loadSchemaFromSpec, registerComponent, setComponentInstance } from './rv-component-registry';
import { NodeRegistry } from './rv-node-registry';
import { resolveMainConnectionMode, type MainConnectionModeHost } from './rv-connection-mode-resolve';
import { interfaceOwnerKey, type SignalOwner } from './rv-signal-owners';
import { SignalTakeover } from './rv-signal-takeover';
import { SignalScopeRegistrations, type SignalScopeContext } from './rv-signal-scope-registrations';
import { beginControlledStopCollection, endControlledStopCollection, hasResumed, type StoppedRecord } from './rv-controlled-stop';
import { clearProblem, reportProblem } from '../hmi/problems-store';
import { subscribeLiveControlRename, type LiveControlReleaseReason } from './rv-slot-authority';

/** Component type key. */
export const CONNECTION_MODE_TYPE = 'ConnectionMode';

/** The two start modes a model can declare. */
export type ConnectionStartMode = 'Simulation' | 'PLC';
/** Problems id and code of the controlled-stop notice (severity info). */
export const CONTROLLED_STOP_PROBLEM = 'takeover-controlled-stop';

export type ConnectionTakeover = 'Model' | 'Signal';

/** Unknown/missing authored values retain whole-model takeover. */
export function parseTakeover(raw: unknown): ConnectionTakeover {
  return raw === 'Signal' ? 'Signal' : 'Model';
}

/**
 * Where the current mode comes from:
 *  - `default`   — no component, viewer default (connected);
 *  - `model`     — the model's `StartMode`;
 *  - `toggle`    — switched by the user / an agent since the load;
 *  - `interface` — a live interface took over (it writes model outputs; locked).
 */
export type ConnectionModeSource = 'default' | 'model' | 'toggle' | 'interface';

/** Snapshot of the mode for UI / MCP. */
export interface ConnectionModeState {
  /** Effective mode: `Simulation` while disconnected, else `PLC`. */
  mode: ConnectionStartMode;
  source: ConnectionModeSource;
  /** Always false since the user may hold Simulation against a live interface; kept for callers. */
  locked: boolean;
  /**
   * True while the user holds Simulation although an interface is connected: the interface's
   * values for the model outputs are ignored and it cannot take over until the user switches
   * to PLC (or the interface goes away and comes back).
   */
  held: boolean;
  /** True when an interface took over (it writes model PLC outputs). */
  takeover: boolean;
  /**
   * True after a takeover ended through a lost connection: the model is held in PLC mode with
   * no interface writing its outputs, until the interface writes again or the user switches.
   */
  connectionLost: boolean;
  /** True while at least one live interface is connected (taken over or not). */
  interfaceConnected: boolean;
  /** `StartMode` stored in the model, or null without a component. */
  startMode: ConnectionStartMode | null;
  /** Hierarchy path of the component node, or null. */
  componentPath: string | null;
}

/** Label shown in the button for a mode state (plan-539 F15 / F15b). */
export function connectionModeLabel(
  state: Pick<ConnectionModeState, 'mode' | 'source'> & Partial<Pick<ConnectionModeState, 'interfaceConnected' | 'held' | 'connectionLost'>>,
): string {
  if (state.source === 'interface') return 'PLC (interface)';
  if (state.connectionLost) return 'PLC · connection lost';
  if (state.held) return 'Simulation · interface ignored';
  const base = state.mode === 'Simulation' ? 'Simulation' : 'PLC';
  // F15b: connected, but the interface does not write any model output (yet).
  return state.interfaceConnected ? `${base} · interface connected` : base;
}

/**
 * Whether the Simulation / PLC toggle is offered. Plain standalone simulation hides it.
 * In PLC mode it stays visible even without a connected interface: switching to PLC and
 * then disabling the interface otherwise leaves the model in PLC with no way back.
 */
export function connectionModeToggleVisible(
  state: Pick<ConnectionModeState, 'mode' | 'interfaceConnected'>,
): boolean {
  return state.interfaceConnected || state.mode === 'PLC';
}

/** Normalise any authored value; unknown → `Simulation` (the schema default). */
export function parseStartMode(raw: unknown): ConnectionStartMode {
  return raw === 'PLC' ? 'PLC' : 'Simulation';
}

/** The scene-level component (pure data). */
export class RVConnectionMode implements RVComponent {
  static readonly schema: ComponentSchema = loadSchemaFromSpec(CONNECTION_MODE_TYPE);

  readonly node: Object3D;
  isOwner = true;
  StartMode: ConnectionStartMode = 'Simulation';
  private _takeover: ConnectionTakeover = 'Model';
  private _onTakeoverChanged: ((scope: ConnectionTakeover) => void) | null = null;
  get Takeover(): ConnectionTakeover { return this._takeover; }
  set Takeover(raw: ConnectionTakeover) {
    const scope = parseTakeover(raw);
    if (scope === this._takeover) return;
    this._takeover = scope;
    this._onTakeoverChanged?.(scope);
  }

  /** The attached controller owns runtime changes, including schema undo/redo. */
  bindTakeover(listener: ((scope: ConnectionTakeover) => void) | null): void {
    this._onTakeoverChanged = listener;
  }

  setLiveField(field: string, value: unknown): boolean {
    if (field !== 'Takeover') return false;
    this.Takeover = parseTakeover(value);
    return true;
  }

  constructor(node: Object3D) {
    this.node = node;
  }

  init(): void {
    this.StartMode = parseStartMode(this.StartMode);
    this.Takeover = parseTakeover(this.Takeover);
  }
}

registerComponent({
  type: CONNECTION_MODE_TYPE,
  displayName: 'Connection Mode',
  schema: RVConnectionMode.schema,
  capabilities: { authorable: true, ui: { badge: '#26a69a' } },
  create: (node) => new RVConnectionMode(node),
  afterCreate: (instance, node) => setComponentInstance(node, instance),
});

/** What the controller needs from the viewer. */
export interface ConnectionModeHost {
  readonly connectionState: 'Connected' | 'Disconnected';
  setConnectionState(state: 'Connected' | 'Disconnected'): void;
  /**
   * Apply the connection state to the logic NOW (plan-538 transitions), not on
   * the next tick — used on an interface takeover so the virtual PLC is off
   * before the interface's batch is written (F15b). Optional.
   */
  syncLogicConnection?(): void;
  /**
   * Re-apply the CURRENT stored level of exactly these signals to their registered consumers, once
   * (the simulation-reset / reconnect mechanism, scoped; no store write, no change events). Optional.
   */
  reapplySignals?(names: ReadonlySet<string>): void;
  /** Run `callback` once after the next simulation step (one-shot, no permanent per-tick cost). Optional. */
  afterNextStep?(callback: () => void): () => void;
}

/**
 * Persists a `StartMode` change into the active document (the viewer routes it
 * through the edit target, so the next save keeps it). Returns true when the
 * change landed in a document.
 */
export type ConnectionModeWriter = (
  nodePath: string, value: ConnectionStartMode, prev: ConnectionStartMode,
) => boolean;

const stateFor = (mode: ConnectionStartMode): 'Connected' | 'Disconnected' =>
  (mode === 'Simulation' ? 'Disconnected' : 'Connected');

/** Signal types whose nodes are model PLC outputs (F15b). */
const OUTPUT_TYPES = ['PLCOutputBool', 'PLCOutputFloat', 'PLCOutputInt', 'PLCOutputText'] as const;

/** Per connected interface. */
interface InterfaceEntry { takeover: boolean }

/** Owns the Simulation / PLC mode of the loaded model. */
export class ConnectionModeController {
  private _component: RVConnectionMode | null = null;
  private _componentPath: string | null = null;
  private _source: Exclude<ConnectionModeSource, 'interface'> = 'default';
  private readonly _interfaces = new Map<string, InterfaceEntry>();
  /** Interfaces whose gateway currently has no enabled and connected source (see {@link interfaceLive}). */
  private readonly _notLive = new Set<string>();
  /** Per gateway interface: names it carries from a source that is not live. */
  private readonly _staleSignals = new Map<string, ReadonlySet<string>>();
  /** The user chose Simulation while an interface was connected (see `ConnectionModeState.held`). */
  private _simHold = false;
  /** A takeover ended through a lost connection and PLC is held (see `ConnectionModeState.connectionLost`). */
  private _lost = false;
  /** Names of the loaded model's PLC output signals (SIM_* excluded). */
  private _modelOutputs = new Set<string>();
  /** Names of the model's PLC outputs incl. placed content, for Takeover = Signal only (see setModelOutputs). */
  private _signalOutputs = new Set<string>();
  private _takeoverScope: ConnectionTakeover = 'Model';
  private readonly _signalTakeover = new SignalTakeover();
  /** The live-control registrations of Signal scope: exist only while the model runs with Takeover = Signal. */
  private readonly _scope = new SignalScopeRegistrations();
  private _scopeContext: SignalScopeContext | null = null;
  private readonly _announcements = new Map<string, ReadonlyMap<string, readonly SignalOwner[]>>();
  /** Transport ids with an explicit owner supplier must never become owners themselves. */
  private readonly _ownerSuppliers = new Set<string>();
  private readonly _listeners = new Set<() => void>();
  private _offRename: (() => void) | null = null;

  constructor(
    private readonly host: ConnectionModeHost,
    private readonly writer: ConnectionModeWriter | null = null,
  ) {}

  /** True while an interface has taken over. */
  get takenOver(): boolean {
    for (const e of this._interfaces.values()) if (e.takeover) return true;
    return false;
  }

  /** Current state (UI, MCP). */
  get state(): ConnectionModeState {
    const takeover = this.takenOver;
    return {
      mode: this.host.connectionState === 'Disconnected' ? 'Simulation' : 'PLC',
      source: takeover ? 'interface' : this._source,
      locked: false,
      held: this._simHold,
      takeover,
      connectionLost: this._lost && !takeover,
      interfaceConnected: this._interfaces.size > 0,
      startMode: this._component ? parseStartMode(this._component.StartMode) : null,
      componentPath: this._componentPath,
    };
  }

  /**
   * True while the user holds Simulation against a connected interface. The interface drops
   * its incoming values for the model outputs meanwhile, so the virtual PLC and the interface
   * never write the same output.
   */
  get simulationHeld(): boolean { return this._simHold; }
  get takeoverScope(): ConnectionTakeover { return this._takeoverScope; }

  /** Provider supplier snapshot, including labels and per-owner liveness (phase 2). */
  interfaceOwners(id: string, owners: ReadonlyMap<string, readonly SignalOwner[]>): void {
    this._ownerSuppliers.add(id);
    this._announcements.set(id, owners);
    this._reconcileSignalTakeover();
  }

  /**
   * Complete output discovery, supplied after whenSceneReady() and on every layout-content-added. It feeds
   * ONLY the per-signal scope (Takeover = Signal): in Model scope the outputs that count for a whole-model
   * takeover stay the snapshot of {@link attach}, exactly as before plan-2406 (a model with placed content
   * does not start counting the placed outputs).
   */
  setModelOutputs(names: Iterable<string>): void {
    this._signalOutputs = new Set([...names].filter(name => !name.startsWith('SIM_')));
    this._reconcileSignalTakeover();
  }

  /** Model teardown cancels holds and conflicts before slot authority is reset. */
  clearSignalTakeover(): void {
    this.cancelPendingStopNotice();
    clearProblem(CONTROLLED_STOP_PROBLEM);
    this._offRename?.();
    this._offRename = null;
    this._component?.bindTakeover(null);
    this._signalTakeover.clear();
    this._scope.release(); // after the claims are gone: the release edges still reach the registered consumers
    this._scopeContext = null;
    this._modelOutputs.clear();
    this._signalOutputs.clear();
    this._announcements.clear();
    this._ownerSuppliers.clear();
  }

  private _stoppedByTransfer: readonly StoppedRecord[] = [];

  /**
   * ONE notice per claim pass, naming the axes it stopped that are STILL stopped after the next simulation
   * step: polled level consumers (UniDrive jog, Drive_Speed) resume on their next update and are not listed.
   * Without a host step hook the filter runs at once. A generation guards against a model switch in between.
   */
  private _reportControlledStop(stoppedAxes: readonly StoppedRecord[]): void {
    if (stoppedAxes.length === 0) return;
    // A newer notice replaces a pending one; scope changes, simulation resets, attach and clear cancel it.
    this.cancelPendingStopNotice();
    const generation = this._stopGeneration;
    const finalise = (): void => {
      this._cancelPendingStop = null;
      if (generation === this._stopGeneration) this._publishControlledStop(stoppedAxes);
    };
    if (this.host.afterNextStep) this._cancelPendingStop = this.host.afterNextStep(finalise); else finalise();
  }

  private _stopGeneration = 0;
  private _cancelPendingStop: (() => void) | null = null;

  /** Drop a controlled-stop notice that waits for the next simulation step (scope change, reset, attach, clear). */
  cancelPendingStopNotice(): void {
    this._stopGeneration++;
    this._cancelPendingStop?.();
    this._cancelPendingStop = null;
  }

  private _publishControlledStop(stoppedAxes: readonly StoppedRecord[]): void {
    const axes = stoppedAxes.filter(record => !hasResumed(record)).map(record => record.axis.name);
    if (axes.length === 0) return;
    // Every controlled stop is a NEW visible event: the single row is cleared and reported again, so a
    // repeat with identical content still notifies the subscribers (reportProblem suppresses identical re-reports).
    clearProblem(CONTROLLED_STOP_PROBLEM);
    reportProblem({
      id: CONTROLLED_STOP_PROBLEM, code: CONTROLLED_STOP_PROBLEM, severity: 'info',
      title: `Takeover stopped ${axes.length} axis${axes.length === 1 ? '' : 'es'}`,
      detail: `Stopped: ${axes.join(', ')}. Axes driven by newly claimed signals stop; positioning commands need a new start.`,
      componentType: 'ConnectionMode',
    });
  }

  /** Placements arrived or left: refresh the Signal-scope registrations (no-op in Model scope). */
  refreshSignalScope(): void { this._scope.rescan(); }

  /** A signal rename (and its inverse) re-points every name-keyed record of this controller. */
  private _renameSignal(oldName: string, newName: string): void {
    // `_modelOutputs` (the attach snapshot) and `_staleSignals` keep main's semantics in Model scope and are
    // never renamed there; only Signal scope (and the 3C-only sets) follows a rename.
    if (this._takeoverScope === 'Signal' && this._modelOutputs.delete(oldName)) this._modelOutputs.add(newName);
    if (this._signalOutputs.delete(oldName)) this._signalOutputs.add(newName);
    for (const [id, names] of this._announcements) {
      if (!names.has(oldName)) continue;
      const moved = new Map(names);
      moved.set(newName, moved.get(oldName)!);
      moved.delete(oldName);
      this._announcements.set(id, moved);
    }
    for (const [id, names] of this._staleSignals) {
      if (this._takeoverScope !== 'Signal' || !names.has(oldName)) continue;
      const moved = new Set(names);
      moved.delete(oldName); moved.add(newName);
      this._staleSignals.set(id, moved);
    }
    this._signalTakeover.rename(oldName, newName);
  }

  private _reconcileSignalTakeover(claimReason?: LiveControlReleaseReason): string[] | undefined {
    if (this._takeoverScope !== 'Signal') return undefined;
    const announced = new Map<string, SignalOwner[]>();
    for (const [id, names] of this._announcements) {
      if (!this._interfaces.has(id) || this._notLive.has(id)) continue;
      for (const [name, owners] of names) {
        let all = announced.get(name);
        if (!all) announced.set(name, all = []);
        all.push(...owners);
      }
    }
    beginControlledStopCollection();
    const claimed = this._signalTakeover.reconcile(this._signalOutputs, announced, claimReason);
    const stopped = endControlledStopCollection();
    // A scope transfer restores level commands first and reports afterwards, so only axes that really stay stopped are named.
    if (claimReason) this._stoppedByTransfer = stopped; else this._reportControlledStop(stopped);
    return claimed;
  }

  /** False while this gateway interface reports no live source (it only replays stale values). */
  isLive(id: string): boolean { return !this._notLive.has(id); }

  /**
   * A gateway with several sources reports the names it still carries from a source that is NOT
   * live (switched off, stopped, disconnected) — the gateway keeps their last values. Empty = none.
   */
  interfaceStaleSignals(id: string, names: ReadonlySet<string>): void {
    if (names.size === 0) this._staleSignals.delete(id);
    else this._staleSignals.set(id, names);
  }

  /** Whether a value of `name` from this interface comes from a live source. */
  isSignalLive(id: string, name: string): boolean {
    return !this._notLive.has(id) && !(this._staleSignals.get(id)?.has(name) ?? false);
  }

  /** The model output names a takeover is judged by (tests / tooling). */
  get modelOutputs(): ReadonlySet<string> { return this._takeoverScope === 'Signal' ? this._signalOutputs : this._modelOutputs; }

  /** Subscribe to mode changes; returns the unsubscribe function. */
  subscribe(cb: () => void): () => void {
    this._listeners.add(cb);
    return () => { this._listeners.delete(cb); };
  }

  /**
   * Apply the model's start mode — called by the viewer at load, BEFORE the
   * logic starts, with the first `ConnectionMode` of the model (or null) and
   * the model's PLC output names. An interface that took over keeps the state
   * connected. Without a component the model starts in Simulation.
   */
  attach(component: RVConnectionMode | null, modelOutputs: Iterable<string> = [], scopeContext: SignalScopeContext | null = null): void {
    this.cancelPendingStopNotice();
    clearProblem(CONTROLLED_STOP_PROBLEM);
    this._offRename?.();
    this._offRename = subscribeLiveControlRename((from, to) => this._renameSignal(from, to));
    this._component?.bindTakeover(null);
    this._signalTakeover.clear();
    this._takeoverScope = parseTakeover(component?.Takeover);
    this._scope.release();
    this._scope.onStopped = stopped => this._reportControlledStop(stopped);
    this._scopeContext = scopeContext;
    if (this._takeoverScope === 'Signal') {
      if (scopeContext) this._scope.enter(scopeContext);
      for (const entry of this._interfaces.values()) entry.takeover = false;
    }
    this._component = component;
    component?.bindTakeover(scope => this._transitionTakeover(scope));
    this._componentPath = component ? NodeRegistry.computeNodePath(component.node) : null;
    this._source = component ? 'model' : 'default';
    this._modelOutputs = new Set([...modelOutputs].filter((n) => !n.startsWith('SIM_')));
    this._signalOutputs = new Set(this._modelOutputs); // completed by setModelOutputs once the scene is ready
    this._simHold = false; // a freshly loaded model follows a live interface again
    this._lost = false;
    this._reconcileSignalTakeover();
    if (!this.takenOver) {
      // Without a component the model starts in Simulation: a plain viewer has no PLC,
      // and a real one still takes over on its first write (F15b).
      this.host.setConnectionState(component ? stateFor(parseStartMode(component.StartMode)) : 'Disconnected');
    }
    this._notify();
  }

  /** Authored property edit and its inverses use the same transition. No model
   * rescan or reload: the scene-ready output and supplier snapshots are retained. */
  private _transitionTakeover(scope: ConnectionTakeover): void {
    if (scope === this._takeoverScope) return;
    this.cancelPendingStopNotice(); // a notice of the previous scope never describes this transition
    this._takeoverScope = scope;
    this._simHold = false;
    this._lost = false;
    this._source = this._component ? 'model' : 'default';
    const hadWholeModel = this.takenOver;
    let claimed: string[] | undefined;
    for (const entry of this._interfaces.values()) entry.takeover = false;
    if (scope === 'Signal') {
      // Claim before local logic resumes, so its startup writes respect the gate. An existing whole-model
      // takeover becoming per-signal ownership claims with `scope-transfer`.
      // That is a controlled stop: every first claim stops its axis; the re-apply below (after all claims and stops)
      // brings back continuous LEVEL commands (jog, cylinder Out) only. Positioning and edge commands need a new start.
      if (this._scopeContext) this._scope.enter(this._scopeContext); // register BEFORE the claims, so their edges stop the axes
      claimed = this._reconcileSignalTakeover(hadWholeModel ? 'scope-transfer' : undefined);
      this.host.setConnectionState(stateFor(parseStartMode(this._component?.StartMode)));
    } else {
      // Cancel all delayed releases. A callback from the old scope must never
      // release a freshly reacquired owner after undo or redo.
      // Whether a whole-model takeover follows is decided BEFORE the direct claims are released:
      // then the release edge carries `scope-transfer` and consumers keep following the same
      // external source instead of latching a hand-back hold they could never leave. Without a
      // whole-model takeover this is a real hand-back to the simulation and keeps its hold.
      const wholeModel: InterfaceEntry[] = [];
      for (const [id, signals] of this._announcements) {
        const entry = this._interfaces.get(id);
        if (!entry || this._notLive.has(id)) continue;
        for (const [name, owners] of signals) {
          if (this._modelOutputs.has(name) && this.isSignalLive(id, name)
            && owners.some(owner => owner.live)) {
            wholeModel.push(entry);
            break;
          }
        }
      }
      this._signalTakeover.clear(wholeModel.length > 0 ? 'scope-transfer' : undefined);
      this._scope.release(); // after the release edges: the follower hand-back hooks need the registrations
      for (const entry of wholeModel) entry.takeover = true;
      if (this.takenOver) this.host.setConnectionState('Connected');
    }
    this.host.syncLogicConnection?.();
    // Scope transfer only: the stored level of each NEWLY claimed signal goes to its consumers once, through
    // the registered input slots (live levels win over the logic that just resumed, as after a reset).
    if (claimed && claimed.length > 0) this.host.reapplySignals?.(new Set(claimed));
    this._reportControlledStop(this._stoppedByTransfer);
    this._stoppedByTransfer = [];
    this._notify();
  }

  /** Find the first ConnectionMode owned by the main document, excluding placements. */
  static find(viewer: MainConnectionModeHost): RVConnectionMode | null {
    return resolveMainConnectionMode(viewer);
  }

  /** Names of the model's PLC output signal nodes in a registry (F15b). */
  static outputNames(registry: NodeRegistry | null | undefined): string[] {
    if (!registry) return [];
    const names: string[] = [];
    for (const type of OUTPUT_TYPES) {
      for (const { instance } of registry.getAll<{ signalName?: string }>(type)) {
        if (instance?.signalName) names.push(instance.signalName);
      }
    }
    return names;
  }

  /**
   * Switch the mode (toggle, `sim.setConnectionMode`). The user's choice wins over a live
   * interface: `Simulation` while an interface is connected ends its takeover and HOLDS
   * Simulation (the interface's values for the model outputs are ignored) until the user
   * chooses `PLC` again; `PLC` ends the hold, and the interface's next write takes over.
   * While an interface is connected the choice is a runtime switch only and `StartMode`
   * stays as saved; otherwise `StartMode` is written into the model's component (and
   * through the writer into the document) so the next save keeps it.
   * @returns the new state plus whether it was persisted.
   */
  setMode(mode: ConnectionStartMode, owner: RVConnectionMode | null = this._component): (ConnectionModeState & { persisted: boolean }) | { error: string } {
    // Commands resolve the current document again: an editor may have added, removed
    // or rebuilt its controller since load. Unchanged owners retain all runtime holds.
    if (owner !== this._component) this.attach(owner, this._modelOutputs, this._scopeContext);
    this._lost = false; // the user decided; a PLC held after a lost connection ends here
    if (this._interfaces.size > 0) {
      this._simHold = this._takeoverScope === 'Model' && mode === 'Simulation';
      if (this._simHold) for (const entry of this._interfaces.values()) entry.takeover = false;
      this.host.setConnectionState(stateFor(mode));
      this.host.syncLogicConnection?.();
      this._source = 'toggle';
      this._notify();
      return { ...this.state, persisted: false };
    }
    this.host.setConnectionState(stateFor(mode));
    this._source = 'toggle';
    let persisted = false;
    const component = this._component;
    if (component) {
      const prev = parseStartMode(component.StartMode);
      component.StartMode = mode;
      const rv = (component.node.userData.realvirtual ??= {}) as Record<string, Record<string, unknown>>;
      (rv[CONNECTION_MODE_TYPE] ??= {}).StartMode = mode;
      if (prev !== mode && this.writer && this._componentPath) {
        persisted = this.writer(this._componentPath, mode, prev);
      } else {
        persisted = prev === mode;
      }
    }
    this._notify();
    return { ...this.state, persisted };
  }

  /** A live industrial interface connected — no mode change by itself (F15b). */
  interfaceConnected(id = 'default'): void {
    if (this._interfaces.has(id)) return;
    this._interfaces.set(id, { takeover: false });
    this._reconcileSignalTakeover();
    this._notify();
  }

  /**
   * The interface is about to write these signals into the store. The first
   * write to a model PLC output takes over: state connected, logic switched
   * NOW (before the write lands), toggle locked.
   * @returns true when this call took over.
   */
  interfaceWrites(id: string, names: Iterable<string>): boolean {
    if (this._takeoverScope === 'Signal') return false;
    // A gateway without a live source only replays its store (snapshot, last values): no takeover.
    // Neither while the user holds Simulation.
    if (this._notLive.has(id) || this._simHold) return false;
    let entry = this._interfaces.get(id);
    if (entry?.takeover) return false;
    let hit = false;
    for (const n of names) {
      if (this._modelOutputs.has(n)) { hit = true; break; }
    }
    if (!hit) return false;
    if (!entry) {
      entry = { takeover: false };
      this._interfaces.set(id, entry);
    }
    entry.takeover = true;
    this._lost = false;
    this.host.setConnectionState('Connected');
    this.host.syncLogicConnection?.();
    this._notify();
    return true;
  }

  /**
   * A gateway interface (CONNECT) reports whether at least one of its configured sources is
   * enabled AND connected. The transport to the gateway stays up when a source is switched
   * off and the gateway keeps announcing and replaying that source's signals, so neither a
   * disconnect nor the discovery ends the takeover. `live = false` ends a takeover of
   * this interface (the model stays in PLC, "connection lost") and keeps its writes from taking over;
   * `live = true` re-arms it: the next write to a model output takes over again.
   * Interfaces that never call this are live (direct adapters).
   */
  interfaceLive(id: string, live: boolean): void {
    if (live) {
      if (this._notLive.delete(id)) {
        this._reconcileSignalTakeover();
        this._notify();
      }
      return;
    }
    if (this._notLive.has(id)) return;
    this._notLive.add(id);
    this._reconcileSignalTakeover();
    this._simHold = false; // the source went away: when it comes back it takes over again
    const entry = this._interfaces.get(id);
    if (entry?.takeover) {
      entry.takeover = false;
      this._release();
    } else {
      this._notify();
    }
  }

  /**
   * The interface's signal set changed (discovery): when it no longer contains
   * any model output, the takeover ends (F15b); the model stays in PLC.
   */
  interfaceSources(id: string, names: Iterable<string>): void {
    if (!this._ownerSuppliers.has(id)) {
      names = [...names];
      const owner = { key: interfaceOwnerKey(id), label: id, live: true };
      this._announcements.set(id, new Map([...names].map(name => [name, [owner]])));
      this._reconcileSignalTakeover();
    }
    const entry = this._interfaces.get(id);
    if (!entry?.takeover) return;
    for (const n of names) if (this._modelOutputs.has(n)) return;
    entry.takeover = false;
    this._release();
  }

  /**
   * A live interface disconnected. If it had taken over, the model stays in PLC mode
   * ("connection lost") — it never falls back to Simulation on its own.
   */
  interfaceDisconnected(id = 'default'): void {
    const entry = this._interfaces.get(id);
    if (!entry) return;
    this._interfaces.delete(id);
    this._reconcileSignalTakeover();
    this._staleSignals.delete(id);
    if (this._interfaces.size === 0) this._simHold = false;
    if (entry.takeover) this._release();
    else this._notify();
  }

  /**
   * The last takeover ended without the user asking for it: hold PLC. The connection state stays
   * `Connected`, so the virtual PLC stays off and the outputs keep the controller's last values.
   */
  private _release(): void {
    if (!this.takenOver) {
      this._lost = true;
      this.host.setConnectionState('Connected');
      this.host.syncLogicConnection?.();
    }
    this._notify();
  }

  private _notify(): void {
    for (const cb of this._listeners) {
      try { cb(); } catch (e) { console.error('[ConnectionMode] listener failed:', e); }
    }
  }
}
