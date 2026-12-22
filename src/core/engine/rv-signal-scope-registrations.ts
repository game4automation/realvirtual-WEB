// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { getPlcInputRefFields } from './rv-component-schemas';
import type { NodeRegistry } from './rv-node-registry';
import type { SignalStore } from './rv-signal-store';
import { RVDriveTo } from './rv-logic-step';
import { directLiveControlOwner, holdsDirectLiveControl, registerInstanceLiveControl, type LiveControlledCarrier } from './rv-slot-authority';
import { beginControlledStopCollection, endControlledStopCollection, isCollectingControlledStops, type StoppedRecord } from './rv-controlled-stop';

type Carrier = Record<string, unknown> & LiveControlledCarrier;

/** What the registrations need of the loaded model; every member is read lazily (the logic engine is built after attach). */
export interface SignalScopeContext {
  readonly registry: NodeRegistry | null;
  readonly signalStore: SignalStore | null;
  /** The logic engine's steps (path -> step values); null while there is no logic. */
  readonly logicSteps: (() => Iterable<unknown>) | null;
}

interface Entry {
  names: string[];
  offs: (() => void)[];
  /** Resolves the CURRENT input names of this entry. */
  readonly namesOf: () => string[];
  readonly targets: readonly LiveControlledCarrier[];
}

/**
 * The single owner of every live-control registration that plan-2406 Phase 3C adds for drive consumers
 * (PLC-input references of drive behaviours, LogicStep_DriveTo destination signals).
 *
 * It exists ONLY while the model runs with Takeover = Signal: the connection-mode controller enters it on
 * attach / on the runtime transition into Signal and releases it on leaving Signal, on attach and on clear.
 * In Model scope and without a ConnectionMode nothing of this exists, so default mode keeps exactly the
 * registrations of the binding manager. Registration is reference counted and order independent (the stop no
 * longer depends on it). Refreshes (an edited or late-resolved reference, a catalog wave, placements, logic
 * subtrees) are cold paths; nothing runs per tick or per write.
 */
export class SignalScopeRegistrations {
  private readonly entries = new Map<object, Entry>();
  private context: SignalScopeContext | null = null;
  /** Receives the axes that a catch-up stop (a consumer newly associated with an already-owned signal) stopped. */
  onStopped: ((stopped: StoppedRecord[]) => void) | null = null;
  private offCatalog: (() => void) | null = null;
  private watchedStore: SignalStore | null = null;

  /** Enter Signal scope for this model: walk, register, subscribe to catalog waves. */
  enter(context: SignalScopeContext): void {
    this.release();
    this.context = context;
    active = this;
    this.rescan();
  }

  /** Release every registration and the catalog subscription. */
  release(): void {
    for (const entry of this.entries.values()) for (const off of entry.offs) off();
    this.entries.clear();
    this.offCatalog?.();
    this.offCatalog = null;
    this.watchedStore = null;
    this.context = null;
    if (active === this) active = null;
  }

  get entered(): boolean { return this.context !== null; }

  /** Re-walk the model: new consumers join, vanished ones leave, changed inputs migrate. */
  rescan(): void {
    if (isCollectingControlledStops()) { this.rescanCore(); return; }
    beginControlledStopCollection();
    try { this.rescanCore(); } finally {
      const stopped = endControlledStopCollection();
      if (stopped.length > 0) this.onStopped?.(stopped);
    }
  }

  private rescanCore(): void {
    const context = this.context;
    const registry = context?.registry;
    const store = context?.signalStore;
    if (!context || !registry || !store) return;
    if (this.watchedStore !== store) {
      this.offCatalog?.();
      this.offCatalog = store.onCatalogChanged(() => this.rescan());
      this.watchedStore = store;
    }
    const seen = new Set<object>();
    for (const type of registry.getTypeNames()) {
      const fields = getPlcInputRefFields(type);
      if (fields.length === 0) continue;
      for (const { path, instance } of registry.getAll<Carrier>(type)) {
        const drive = registry.getByPath<LiveControlledCarrier>('Drive', path);
        if (!drive || !instance || (instance as unknown) === drive) continue;
        seen.add(instance);
        this.sync(instance, () => {
          const names: string[] = [];
          for (const field of fields) {
            const address = instance[field];
            if (typeof address === 'string' && address) names.push(store.nameForPath(address) ?? address);
          }
          return names;
        }, [drive, instance]);
      }
    }
    for (const step of context.logicSteps?.() ?? []) {
      if (!(step instanceof RVDriveTo) || !step.drive || !step.destinationSignal || !step.valueBySignal) continue;
      seen.add(step);
      const address = step.destinationSignal;
      this.sync(step, () => [store.nameForPath(address) ?? address], [step.drive]);
    }
    for (const [key, entry] of [...this.entries]) {
      if (seen.has(key)) continue;
      for (const off of entry.offs) off();
      this.entries.delete(key);
    }
  }

  private sync(key: object, namesOf: () => string[], targets: readonly LiveControlledCarrier[]): void {
    let entry = this.entries.get(key);
    if (!entry) this.entries.set(key, entry = { names: [], offs: [], namesOf, targets });
    const names = entry.namesOf();
    if (names.length === entry.names.length && names.every((name, i) => name === entry!.names[i])) return;
    // A target that holds no direct owner yet but is NEWLY associated with an already directly owned signal
    // gets the controlled-stop edge once (the claim edge it would have seen came before it was registered).
    const added = names.filter(name => !entry!.names.includes(name));
    const before = entry.targets.map(target => holdsDirectLiveControl(target));
    // Register first, so a re-registration never lowers a live flag in between.
    const offs: (() => void)[] = [];
    for (const name of names) for (const target of entry.targets) offs.push(registerInstanceLiveControl(target, name));
    for (const off of entry.offs) off();
    entry.names = names;
    entry.offs = offs;
    for (const name of added) {
      const owner = directLiveControlOwner(name);
      if (!owner) continue;
      entry.targets.forEach((target, index) => {
        if (before[index]) return;
        before[index] = true; // once per target and pass
        target.onLiveControlChanged?.(name, true, owner, false);
      });
    }
  }
}

let active: SignalScopeRegistrations | null = null;

/** An input of a component resolved or was re-assigned after init (edit, undo/redo, late reference) or the logic changed: refresh while in Signal scope. */
export function refreshSignalScope(): void { active?.rescan(); }
