// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { PluginContext } from '../core/rv-plugin-context';
import type { EventParticipant, SimEventFacade, SignalValue } from '../core/sim-event-facade';
import type { SimRunPreparation } from '../core/sim-run-preparation';
import type { MuArrival, MuIdentity } from '../core/sim-mu-lifecycle';
import type { SnapshotJson, SnapshotProviderFrame, SnapshotSchema } from '../core/sdk/rv-snapshot-contract-types';
import { fromSnapshotData } from '../core/engine/rv-snapshot-contract';
import { canonicalMuDataText, isForbiddenMuDataKey, type MUDataJson } from '../core/engine/rv-mu-data-doc-types';
import { encodeMuDataDocument } from '../core/engine/rv-mu-data-doc-store';
import type { MUDataField } from '../core/engine/rv-mu-data-types';
import { formatMuDataPath, parseMuDataPath } from '../core/engine/rv-mu-data-path';
import { SIGNAL_TEXT_HARD_LIMIT } from '../core/engine/rv-signal-text';
import type { RngStream } from '../core/rv-rng-distribution';
import { RVBarcodeReader, type BarcodeReaderRuntime, type BarcodeReaderStationState } from '../core/engine/rv-barcode-reader';
import { RVMUDataWriter, type MUDataWriterRuntime, type MUDataWriterStationState } from '../core/engine/rv-mu-data-writer';
import { continuousStationHost, type StationHost, type StationTarget } from '../core/engine/rv-mu-data-station-host';
import { resolveStationSensor } from '../core/engine/rv-same-node-sensor';
import { slotCommandListeners, slotFeedbackState } from '../core/engine/rv-slot-io';
import { clearProblem, reportProblem } from '../core/hmi/problems-store';

const OWNER = 'mu.data';
const NO_COMPONENT = 'mu-data-des-no-component';
const OVERFLOW = 'mu-data-stations-overflow';
const WRITER_FIELDS = ['Trigger', 'ValueInt', 'ValueFloat', 'ValueBool', 'ValueText'] as const;
type Field = typeof WRITER_FIELDS[number];
type Inputs = Partial<Record<Field, SignalValue>>;
type Bindings = Partial<Record<Field, string>>;
type Image = Array<[string, SignalValue]>;
interface PendingBatch { before: Image; after: Image }
type Station = RVBarcodeReader | RVMUDataWriter;
type Presence = { id: number; generation: number; arrivalSeq: number; gone?: true; doc?: MUDataJson | null };
interface Pending {
  seq: number;
  kind: 'arrival' | 'departure';
  owner: string;
  id: number;
  generation: number;
  t: number;
  afterBatch: number;
  gone?: true;
  doc?: string | null;
}
interface StationState {
  owner: string;
  componentKey: string | null;
  rebindPending: boolean;
  occupants: Presence[];
  inputs: Inputs;
  triggerLevel: boolean;
  bindings: Bindings;
  configured: boolean;
}
/** Transient context for the component's existing input and target accessors. */
interface Activation {
  owner: string;
  target: StationTarget | null;
  inputs: Inputs;
  t: number;
}
export interface StationRuntimes { writers: MUDataWriterRuntime; readers: BarcodeReaderRuntime }

interface SavedTarget {
  id: number; generation: number; arrivalSeq: number;
  gone?: true; doc?: string | null; muRef?: { id: number; gen: number };
}
type SavedPending = Pending & { muRef?: { id: number; gen: number } };
type ReaderState = Omit<BarcodeReaderStationState, 'target'> & { target: SavedTarget | null };
interface SavedStation extends Omit<StationState, 'occupants'> {
  kind: 'reader' | 'writer';
  occupants: SavedTarget[];
  machine: ReaderState | MUDataWriterStationState;
}
export interface MUDataStationSnapshot {
  stations: SavedStation[];
  pending: SavedPending[];
  seq: number;
  batchesConsumed: number;
  reads: string[];
  slots: Array<{ owner: string; field: Field; value?: SignalValue; unset?: true }>;
  settleOverflowed?: true;
}
export interface PreparedStations { state: MUDataStationSnapshot; image: Image }
export const stationSnapshotSchema: SnapshotSchema = { codecs: {
  ...Object.fromEntries(WRITER_FIELDS.map(field => [`stations[].inputs.${field}`, 'number-tags' as const])),
  ...Object.fromEntries(['DataInt', 'DataFloat', 'ReadCount'].map(field => [`stations[].machine.outputs.${field}`, 'number-tags' as const])),
  ...Object.fromEntries(['counter', 'counterStart', 'readCount', 'remaining', 'timeTolerance', 'due', 'writtenDue']
    .map(field => [`stations[].machine.${field}`, 'number-tags' as const])),
  'slots[].value': 'number-tags',
} };
// core.settle does not export its schema; this is its wire contract, not a plugin dependency.
const settleSnapshotSchema: SnapshotSchema = { codecs: {
  dues: 'map', image: 'map', 'image[][1]': 'map', 'image[][1][][1]': 'number-tags',
  batches: 'map', 'batches[][1][]': 'map', 'batches[][1][][][1]': 'number-tags',
} };
interface IncomingSettle {
  dirty: string[];
  image: Map<string, Map<string, SignalValue>>;
  batches: Map<string, Map<string, SignalValue>[]>;
}
const uint = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) >= 0;
const counter = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 0;
const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const bool = (v: unknown): v is boolean => typeof v === 'boolean';
const signal = (v: unknown): v is SignalValue => typeof v === 'number' || typeof v === 'boolean'
  || typeof v === 'string' && v.length <= SIGNAL_TEXT_HARD_LIMIT;
function invalid(detail: string): never { throw new Error(`mu-data-snapshot: ${detail}`); }
function keys(value: unknown, allowed: readonly string[], required = allowed, label = 'station object'): void {
  if (!object(value) || Object.keys(value).some(key => key === '__proto__' || !allowed.includes(key))
    || required.some(key => !Object.hasOwn(value, key))) invalid(`${label}: key set mismatch`);
}
function encodeHistorical(doc: MUDataJson) {
  // Historical documents retain the store's scalar legacy-field exception for reserved root keys.
  const fields: MUDataField[] = [];
  if (object(doc)) for (const name of Object.keys(doc).filter(isForbiddenMuDataKey)) {
    const value = doc[name];
    if (value !== null && !['string', 'boolean', 'number'].includes(typeof value)) return canonicalMuDataText(doc);
    fields.push({ Name: name, Type: typeof value === 'string' ? 'Text' : typeof value === 'boolean' ? 'Bool' : 'Float',
      Default: null, ShowOnLabel: false });
  }
  return encodeMuDataDocument(fields, doc);
}
function historicalText(doc: MUDataJson | null | undefined): string | null {
  if (doc == null) return null;
  const encoded = encodeHistorical(doc);
  if (!encoded.ok) invalid('invalid historical document');
  return encoded.text;
}
const saveTarget = (target: StationTarget): SavedTarget => ({
  id: target.id, generation: target.generation!, arrivalSeq: target.arrivalSeq!,
  ...(target.gone ? { gone: true, doc: historicalText(target.doc) }
    : { muRef: { id: target.id, gen: target.generation! } }),
});
const loadTarget = (target: SavedTarget): Presence => ({
  id: target.id, generation: target.generation, arrivalSeq: target.arrivalSeq,
  ...(target.gone ? { gone: true, doc: target.doc == null ? null : JSON.parse(target.doc) as MUDataJson } : {}),
});

export function hasStationSnapshot(value: Partial<MUDataStationSnapshot>): boolean {
  for (const field of ['stations', 'pending', 'reads', 'slots'] as const) {
    if (value[field] !== undefined && !Array.isArray(value[field])) invalid(`invalid ${field}`);
  }
  for (const field of ['seq', 'batchesConsumed'] as const) if (value[field] !== undefined && !uint(value[field])) invalid(`invalid ${field}`);
  if (value.settleOverflowed !== undefined && value.settleOverflowed !== true) invalid('invalid settle overflow marker');
  return !!(value.stations?.length || value.pending?.length || value.reads?.length || value.slots?.length || value.seq || value.batchesConsumed || value.settleOverflowed);
}

/** Runtime references are separate from the JSON-only, ordered evaluation state. */
export class MUDataDESStations implements StationHost, EventParticipant {
  readonly synchronousTriggers = false;
  private readonly instances = new Map<string, Station>();
  private readonly owners = new Map<object, string>();
  private readonly streams = new Map<string, RngStream>();
  private readonly releases: Array<() => void> = [];
  private readonly retirementProblems = new Set<string>();
  private readonly states: StationState[] = [];
  private readonly byOwner = new Map<string, StationState>();
  private evaluationOrder: StationState[] = [];
  private pending: Pending[] = [];
  private pendingBatch: PendingBatch | null = null;
  private deferredBatches: PendingBatch[] = [];
  private deliveredImage: Image = [];
  private subscribedReads: string[] = [];
  private resetting = false;
  private inFlightBatches: number | null = null;
  private evaluatingBatch: PendingBatch | null = null;
  private seq = 0;
  private batchesConsumed = 0;
  private settleOverflowed = false;
  private registered = false;
  private disposed = false;
  private evaluationTime: number | null = null;
  private activation: Activation | null = null;
  private inputImage: ReadonlyMap<string, SignalValue> | null = null;

  constructor(private readonly ctx: PluginContext, private readonly events: SimEventFacade,
    private readonly runtimes: StationRuntimes, private readonly living: (target: StationTarget) => boolean) {}

  prepare(run: SimRunPreparation): void {
    run.own(() => this.dispose());
    if (!this.events.onMuArrived || !this.events.onMuDeparted || !this.events.arrivalComponentKeyFor
      || !this.events.registerRandomStream || !this.events.queuedBatches || !this.events.appliedBatch
      || !this.events.refreshEventParticipant) throw new Error('MU data stations require DES event capabilities');
    for (const station of [...this.runtimes.writers.stations, ...this.runtimes.readers.stations]) {
      const address = this.ctx.nodes?.getAddressForNode(station.node);
      if (!address) throw new Error('MU data station requires a stored node address');
      const type = station instanceof RVMUDataWriter ? 'writer' : 'reader';
      const owner = `${type}:${address}:${station.extrasKey}`;
      if (this.instances.has(owner)) throw new Error(`Duplicate MU data station ${owner}`);
      this.instances.set(owner, station); this.owners.set(station, owner);
      const state: StationState = { owner, componentKey: null, rebindPending: false, occupants: [],
        inputs: {}, triggerLevel: false, bindings: {}, configured: false };
      this.states.push(state); this.byOwner.set(owner, state);
    }
    this.states.sort((a, b) => a.owner < b.owner ? -1 : a.owner > b.owner ? 1 : 0);
    this.evaluationOrder = this.states.slice().sort((a, b) => {
      const kindA = this.instances.get(a.owner) instanceof RVMUDataWriter ? 0 : 1;
      const kindB = this.instances.get(b.owner) instanceof RVMUDataWriter ? 0 : 1;
      return kindA - kindB || (a.owner < b.owner ? -1 : a.owner > b.owner ? 1 : 0);
    });
    for (const { owner } of this.states) if (this.instances.get(owner) instanceof RVBarcodeReader) {
      const handle = this.events.registerRandomStream(OWNER, owner);
      this.streams.set(owner, handle.stream); this.releases.push(() => handle.release());
    }
    this.releases.push(this.runtimes.writers.useHost(this));
    this.releases.push(this.runtimes.readers.useHost(this));
    for (const state of this.states) this.instances.get(state.owner)!.reapplyConfig();
    // core.logic (10) publishes synchronously; its outputs are still consumed only as ordered batches.
    this.releases.push(this.events.registerEventParticipant(OWNER, 20, this));
    this.registered = true;
    this.releases.push(this.events.onMuArrived(OWNER, event => this.enqueue('arrival', event)));
    this.releases.push(this.events.onMuDeparted(OWNER, event => this.enqueue('departure', event)));
    const directChanged = (): void => {
      if (this.states.some(state => {
        const station = this.instances.get(state.owner)!;
        return state.componentKey !== null && this.fields(station).some(field => {
          const address = (station as RVMUDataWriter)[field];
          return (typeof address !== 'string' || !address)
            && continuousStationHost.read(station, field, null) !== state.inputs[field];
        });
      })) this.events.wake(OWNER);
    };
    slotCommandListeners.add(directChanged);
    this.releases.push(() => slotCommandListeners.delete(directChanged));
    run.resetState(() => this.reset());
  }

  private state(station: object): StationState | undefined {
    const owner = this.owners.get(station);
    return owner === undefined ? undefined : this.byOwner.get(owner);
  }

  reapply(station: object): void {
    const state = this.state(station), instance = this.instances.get(state?.owner ?? '');
    if (!state || !instance || this.disposed) return;
    // The shared resolver alone distinguishes an empty authored reference from an unresolved one.
    const resolution = resolveStationSensor(instance.node, undefined, instance.Sensor, instance.extrasKey);
    const componentKey = resolution.unresolved ? null
      : this.events.arrivalComponentKeyFor!(resolution.sensor?.node ?? instance.node);
    const problemId = `${NO_COMPONENT}:${state.owner}`;
    if (!resolution.unresolved && componentKey === null) reportProblem({
      id: problemId, code: NO_COMPONENT, severity: 'warning', title: 'MU data station has no DES component',
      detail: 'The station or its referenced sensor must belong to a DES component with an MU arrival point.',
      nodePath: this.ctx.nodes?.getPathForNode(instance.node) ?? undefined, componentType: instance.extrasKey,
      at: this.events.now * 1000,
    });
    else clearProblem(problemId);
    const componentChanged = state.componentKey !== componentKey;
    if (componentChanged) {
      // Known limitation, plan-2464 decision log: MUs already at the new component are not adopted.
      state.rebindPending = true;
      this.pending = this.pending.filter(entry => entry.owner !== state.owner);
    }
    state.componentKey = componentKey;
    const fresh = this.inputs(instance), bindings: Bindings = {};
    for (const field of this.fields(instance)) {
      const address = (instance as RVMUDataWriter)[field];
      if (typeof address === 'string' && address) bindings[field] = this.ctx.signals?.exactNameForPath(address) ?? address;
      if (!state.configured || componentChanged || state.bindings[field] !== bindings[field]) {
        if (fresh[field] === undefined) delete state.inputs[field]; else state.inputs[field] = fresh[field];
        if (field === 'Trigger') state.triggerLevel = fresh.Trigger === true;
      }
    }
    const orderedInputs: Inputs = {};
    for (const field of this.fields(instance)) if (state.inputs[field] !== undefined) orderedInputs[field] = state.inputs[field];
    state.inputs = orderedInputs;
    state.bindings = bindings; state.configured = true;
    if (!this.resetting) this.syncReads();
    if (this.registered && componentChanged) this.events.wake(OWNER);
  }

  bound(station: object): boolean { return this.state(station)?.componentKey != null; }
  replayTrigger(station: object, level: boolean): void {
    const state = this.state(station);
    if (state) { state.triggerLevel = level; state.inputs = this.inputs(this.instances.get(state.owner)!); }
  }
  current(station: object): StationTarget | null {
    if (this.activation && this.activation.owner === this.owners.get(station)) return this.activation.target;
    return this.state(station)?.occupants[0] ?? null;
  }
  alive(_station: object, target: StationTarget): boolean { return !target.gone && this.living(target); }
  present(station: object, target: StationTarget): boolean {
    return !target.gone && this.living(target) && (this.state(station)?.occupants.some(p => p.id === target.id
      && p.generation === target.generation && p.arrivalSeq === target.arrivalSeq) ?? false);
  }
  now(): number { return this.activation?.t ?? this.evaluationTime ?? this.events.now; }
  scheduleDue(_station: object, _t: number): void { /* Station state owns the absolute deadline. */ }
  read(station: object, field: string, address: string | null): SignalValue | undefined {
    if (this.activation && this.activation.owner === this.owners.get(station)) return this.activation.inputs[field as Field];
    const instance = this.instances.get(this.owners.get(station) ?? '');
    if (!instance) return undefined;
    // Direct changes have no ordered history in 4c; the snapshot carries only the last observed values.
    if (typeof address !== 'string' || !address) return continuousStationHost.read(station, field, null);
    const name = this.ctx.signals?.exactNameForPath(address) ?? address;
    return this.inputImage ? this.inputImage.get(name) : this.state(station)?.inputs[field as Field];
  }
  random(station: object): number { return this.streams.get(this.owners.get(station)!)!.next(); }

  private fields(station: Station): readonly Field[] { return station instanceof RVMUDataWriter ? WRITER_FIELDS : ['Trigger']; }
  private inputs(station: Station, image?: ReadonlyMap<string, SignalValue>): Inputs {
    const result: Inputs = {};
    for (const field of this.fields(station)) {
      const address = (station as RVMUDataWriter)[field];
      const name = typeof address === 'string' && address ? this.ctx.signals?.exactNameForPath(address) ?? address : null;
      // Direct values are sampled live; their ordering relative to material and batches is a known 4c limitation.
      const value = name ? image ? image.get(name) : this.ctx.signals?.get(name)
        : continuousStationHost.read(station, field, null);
      if (value !== undefined) result[field] = value;
    }
    return result;
  }
  readSet(): Iterable<string> { return this.subscribedReads; }

  assertReadInventory(raw: SnapshotProviderFrame): void {
    const saved = raw.parts.find(part => part.key === OWNER)?.state as unknown as Partial<MUDataStationSnapshot> | undefined;
    const reads = saved?.reads;
    if (saved?.stations?.length && Array.isArray(reads) && (reads.length !== this.subscribedReads.length
      || reads.some((name, i) => name !== this.subscribedReads[i])))
      invalid('mu-data-snapshot-read-inventory: snapshot and target world have different prepared read inventories; a rebind may retain previous signal names until queued batches drain');
  }

  get evaluating(): boolean {
    return this.evaluationTime !== null || this.pendingBatch !== null
      || [...this.instances.values()].some(station => station.stationOperating);
  }

  references(identity: MuIdentity): boolean {
    const matches = (target: { id: number; generation?: number } | null) => target?.id === identity.id && target.generation === identity.generation;
    return this.pending.some(matches) || this.states.some(state => state.occupants.some(matches)
      || (this.instances.get(state.owner) instanceof RVBarcodeReader
        && (this.instances.get(state.owner) as RVBarcodeReader).hasStationTarget(identity)));
  }

  reportRetirementProblem(identity: MuIdentity, issue: string): void {
    if (this.disposed) return;
    const id = `mu-data-retirement-document:${identity.id}:${identity.generation}`;
    this.retirementProblems.add(id);
    reportProblem({ id, code: 'mu-data-value', severity: 'warning', title: 'MU data retirement document unavailable',
      detail: `${issue} Deferred station reads will see no document.`, at: this.events.now * 1000 });
  }

  private clearRetirementProblems(): void {
    for (const id of this.retirementProblems) clearProblem(id);
    this.retirementProblems.clear();
  }

  retire(identity: MuIdentity, doc: string | null): void {
    const matches = (target: { id: number; generation?: number }) => target.id === identity.id && target.generation === identity.generation;
    for (const entry of this.pending) if (matches(entry)) {
      entry.gone = true;
      if (entry.kind === 'arrival') entry.doc = doc;
    }
    for (const state of this.states) {
      for (const target of state.occupants) if (matches(target)) {
        target.gone = true; target.doc = doc === null ? null : JSON.parse(doc) as MUDataJson;
      }
      const instance = this.instances.get(state.owner)!;
      if (instance instanceof RVBarcodeReader) instance.hostRetired({ ...identity, gone: true,
        doc: doc === null ? null : JSON.parse(doc) as MUDataJson });
    }
  }

  private desiredReads(): string[] {
    const reads = new Set<string>();
    for (const state of this.states) {
      const station = this.instances.get(state.owner)!;
      if (!state.componentKey || !station.isOwner) continue;
      for (const field of this.fields(station)) {
        const address = (station as RVMUDataWriter)[field];
        if (typeof address === 'string' && address) reads.add(this.ctx.signals?.exactNameForPath(address) ?? address);
      }
    }
    return [...reads].sort();
  }

  /** Keep old names until their batches drain: refresh must never delete a batch and renumber A1 history. */
  private syncReads(): void {
    const desired = this.desiredReads();
    const outstanding = this.registered && (this.events.queuedBatches!(OWNER) > 0
      || this.pendingBatch !== null || (this.inFlightBatches ?? 0) > 0);
    const next = outstanding ? [...new Set([...this.subscribedReads, ...desired])].sort() : desired;
    if (next.length === this.subscribedReads.length && next.every((name, i) => name === this.subscribedReads[i])) return;
    const old = new Set(this.subscribedReads);
    this.subscribedReads = next;
    const adjust = (image: Image): Image => {
      const values = new Map(image);
      for (const name of next) if (!old.has(name)) {
        const value = this.ctx.signals?.get(name);
        if (value !== undefined) values.set(name, value);
      }
      return next.filter(name => values.has(name)).map((name): [string, SignalValue] => [name, values.get(name)!]);
    };
    this.deliveredImage = adjust(this.deliveredImage);
    for (const batch of [this.pendingBatch, ...this.deferredBatches, this.evaluatingBatch]) if (batch) {
      batch.before = adjust(batch.before); batch.after = adjust(batch.after);
    }
    if (this.registered) this.events.refreshEventParticipant!(OWNER, this);
  }

  private lastQueuedBatch(): number {
    return this.batchesConsumed + (this.inFlightBatches ?? ((this.pendingBatch ? 1 : 0) + this.deferredBatches.length))
      + this.events.queuedBatches!(OWNER);
  }

  private enqueue(kind: Pending['kind'], event: MuArrival): void {
    const afterBatch = this.lastQueuedBatch();
    const arrivals: Pending[] = [];
    for (const state of this.evaluationOrder) if (state.componentKey === event.componentKey && state.componentKey !== null) {
      const seq = ++this.seq;
      const gone = !this.living(event);
      const entry: Pending = { seq, kind, owner: state.owner, id: event.id, generation: event.generation, t: event.t, afterBatch,
        ...(gone ? { gone: true, ...(kind === 'arrival' ? { doc: null } : {}) } : {}) };
      this.pending.push(entry);
      if (kind === 'arrival') arrivals.push(entry);
    }
    this.orderArrivals(arrivals);
    if (this.pending.length) this.events.wake(OWNER);
  }

  /** An accept hook can forward synchronously before its own arrival is reported. */
  private orderArrivals(arrivals: Pending[]): void {
    if (!arrivals.length) return;
    const first = arrivals[0];
    let beforeSeq = first.seq;
    for (const arrival of arrivals) {
      let present = this.byOwner.get(arrival.owner)!.occupants.filter(target => target.id === arrival.id
        && target.generation === arrival.generation).length;
      for (const entry of this.pending) {
        if (entry.seq >= first.seq) break;
        if (entry.owner !== arrival.owner || entry.id !== arrival.id || entry.generation !== arrival.generation) continue;
        if (entry.kind === 'arrival') present++;
        else if (present > 0) present--;
        // A type that reports no arrival in this state also leaves an unmatched departure.
        else if (entry.t === arrival.t && entry.afterBatch === arrival.afterBatch) beforeSeq = Math.min(beforeSeq, entry.seq);
      }
    }
    if (beforeSeq === first.seq) return;
    // Move the arrival before its unmatched departure and downstream work, within this MU/time/batch only.
    // Reuse the same seq slots: other MUs, batch boundaries and snapshot validation retain their order.
    // Other MUs keep their slots, so evaluation can briefly show two occupants at capacity one;
    // signal triggers run only after all material entries of the round, when occupancy is consistent.
    // Never cross a batch boundary: a hook writing a read signal between departure and delayed arrival
    // conservatively leaves that arrival behind its departure.
    const indices: number[] = [];
    this.pending.forEach((entry, index) => {
      if (entry.seq >= beforeSeq && entry.id === first.id && entry.generation === first.generation
        && entry.t === first.t && entry.afterBatch === first.afterBatch) indices.push(index);
    });
    const sequences = indices.map(index => this.pending[index].seq);
    const arrived = new Set(arrivals);
    const ordered = [...arrivals, ...indices.map(index => this.pending[index]).filter(entry => !arrived.has(entry))];
    indices.forEach((index, i) => { ordered[i].seq = sequences[i]; this.pending[index] = ordered[i]; });
  }

  private activate(action: Activation, apply: (station: Station) => void): void {
    this.activation = action;
    try { apply(this.instances.get(action.owner)!); }
    finally { this.activation = null; }
  }

  settle(t: number, image: ReadonlyMap<string, SignalValue>): boolean {
    this.evaluationTime = t;
    let changed = false;
    try {
      const incoming: PendingBatch | null = this.events.appliedBatch!(OWNER)
        ? { before: this.deliveredImage, after: [...image].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0) } : null;
      this.inFlightBatches = (this.pendingBatch ? 1 : 0) + this.deferredBatches.length + (incoming ? 1 : 0);
      const expired = this.evaluationOrder.filter(state => {
        const station = this.instances.get(state.owner)!;
        const due = station instanceof RVMUDataWriter ? station.stationDue : null;
        return due !== null && due <= t;
      });
      if (expired.length) {
        // All old pulses end together. No material, reader or logical batch advances in this round.
        // Reentrant feedback can reopen a pulse; retain every intervening batch in FIFO order.
        if (incoming) {
          if (this.pendingBatch) this.deferredBatches.push(incoming);
          else this.pendingBatch = incoming;
        }
        for (const state of expired) this.instances.get(state.owner)!.hostDue(t);
        return true;
      }
      const batch = this.pendingBatch ?? incoming;
      if (this.pendingBatch) {
        if (incoming) this.deferredBatches.push(incoming);
        this.pendingBatch = this.deferredBatches.shift() ?? null;
      }
      this.evaluatingBatch = batch;
      const batchNumber = batch ? this.batchesConsumed + 1 : null;
      for (const state of this.evaluationOrder) {
        const station = this.instances.get(state.owner)!;
        if (station instanceof RVBarcodeReader && station.hostDiscardInactive()) changed = true;
        if (state.rebindPending) {
          if (state.occupants.length) changed = true;
          for (const target of state.occupants) if (station instanceof RVBarcodeReader) station.hostDeparted(target, t);
          state.occupants = []; state.rebindPending = false;
        }
      }
      const before = batch ? new Map(batch.before) : image;
      const after = batch ? new Map(batch.after) : image;
      const entries = this.pending.filter(entry => batchNumber === null || entry.afterBatch < batchNumber);
      this.pending = this.pending.filter(entry => batchNumber !== null && entry.afterBatch >= batchNumber);
      this.inputImage = before;
      for (const entry of entries) {
        const state = this.byOwner.get(entry.owner)!;
        const station = this.instances.get(entry.owner)!;
        this.evaluationTime = entry.t;
        if (entry.kind === 'departure') {
          const index = state.occupants.findIndex(p => p.id === entry.id && p.generation === entry.generation);
          if (index >= 0) {
            if (station instanceof RVBarcodeReader) station.hostDeparted(state.occupants[index], entry.t);
            state.occupants.splice(index, 1);
          }
        } else {
          const target: Presence = { id: entry.id, generation: entry.generation, arrivalSeq: entry.seq,
            ...(entry.gone ? { gone: true, doc: entry.doc == null ? null : JSON.parse(entry.doc) as MUDataJson } : {}) };
          state.occupants.push(target);
          this.activate({ owner: entry.owner, target, inputs: this.inputs(station, before), t: entry.t },
            component => component.hostArrival(target));
        }
        changed = true;
      }
      this.evaluationTime = t;
      this.inputImage = after;
      for (const state of this.evaluationOrder) {
        const station = this.instances.get(state.owner)!;
        if (!state.componentKey || !station.isOwner) continue;
        const inputs = this.inputs(station, after), level = inputs.Trigger === true;
        if (level !== state.triggerLevel) {
          this.activate({ owner: state.owner, target: state.occupants[0] ?? null, inputs, t },
            component => component.hostTrigger(level));
          changed = true;
        }
        state.inputs = inputs; state.triggerLevel = level;
      }
      if (batch) { this.batchesConsumed++; this.inFlightBatches = this.inFlightBatches! - 1; }
      for (const state of this.evaluationOrder) {
        const station = this.instances.get(state.owner)!;
        const due = station.stationDue;
        if (due !== null && due <= t) {
          station.hostDue(t);
          if (station.stationDue !== due) changed = true;
        }
      }
      this.syncReads();
      if (!this.pending.length) this.settleOverflowed = false;
      return changed || this.pending.length > 0 || this.pendingBatch !== null;
    } catch (error) {
      this.pendingBatch = null; this.deferredBatches = [];
      throw error;
    } finally {
      if (!this.disposed) this.deliveredImage = [...image].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
      this.evaluationTime = null; this.inputImage = null; this.activation = null;
      this.inFlightBatches = null; this.evaluatingBatch = null;
    }
  }

  dueTime(now: number): number | null {
    // Overflow deliberately waits for a regular wake (material, signal or a future station deadline).
    // Retrying retained material automatically could restart the same nonconvergent settle forever.
    let earliest = Infinity;
    for (const state of this.evaluationOrder) {
      const station = this.instances.get(state.owner)!;
      if (station instanceof RVBarcodeReader) station.hostDiscardInactive();
      const due = station.stationDue;
      if (due !== null && due > now) earliest = Math.min(earliest, due);
    }
    return earliest === Infinity ? null : earliest;
  }

  onSettleOverflow(message: string): void {
    const discarded = (this.pendingBatch ? 1 : 0) + this.deferredBatches.length;
    this.pendingBatch = null; this.deferredBatches = [];
    // The controller drops the signal history, but deferred material must keep its sequence and presences.
    for (const entry of this.pending) entry.afterBatch = this.batchesConsumed;
    this.settleOverflowed = true;
    this.reportOverflow(`${message}; discarded ${discarded} deferred batches; retained ${this.pending.length} material actions.`);
  }

  private reportOverflow(detail: string): void {
    reportProblem({ id: `${OVERFLOW}:${OWNER}`, code: OVERFLOW, severity: 'error', title: 'MU data stations did not settle',
      detail, at: this.events.now * 1000 });
  }

  captureSnapshot(): MUDataStationSnapshot | undefined {
    if (!this.states.length) return undefined;
    const stations: SavedStation[] = this.states.map((state): SavedStation => {
      const instance = this.instances.get(state.owner)!;
      const machine = instance.captureStationState();
      // Synchronous input callbacks may be ahead of queued batches; only the participant's evaluated level is persistent.
      const savedMachine = 'target' in machine
        ? { ...machine, target: machine.target ? saveTarget(machine.target) : null, triggerLevel: state.triggerLevel }
        : { ...machine, triggerLevel: state.triggerLevel };
      return { owner: state.owner, componentKey: state.componentKey, rebindPending: state.rebindPending,
        occupants: state.occupants.map(saveTarget), inputs: { ...state.inputs }, triggerLevel: state.triggerLevel,
        bindings: { ...state.bindings }, configured: state.configured,
        kind: instance instanceof RVBarcodeReader ? 'reader' : 'writer', machine: savedMachine };
    });
    const slots = this.states.flatMap(state => this.fields(this.instances.get(state.owner)!)
      .filter(field => !state.bindings[field]).map(field => ({ owner: state.owner, field,
        ...(state.inputs[field] === undefined ? { unset: true as const } : { value: state.inputs[field]! }) })));
    return { stations, pending: this.pending.map(entry => ({ ...entry,
      ...(entry.gone ? {} : { muRef: { id: entry.id, gen: entry.generation } }) })),
      seq: this.seq, batchesConsumed: this.batchesConsumed, reads: this.subscribedReads.slice(), slots,
      ...(this.settleOverflowed ? { settleOverflowed: true } : {}) };
  }

  prepareSnapshot(value: Partial<MUDataStationSnapshot>, raw: SnapshotProviderFrame | undefined,
    live: ReadonlyMap<number, MuIdentity>): PreparedStations | undefined {
    const present = hasStationSnapshot(value);
    const worked = this.settleOverflowed || this.seq > 0 || this.batchesConsumed > 0 || this.states.some(state => {
      const machine = this.instances.get(state.owner)!.captureStationState();
      return 'phase' in machine ? machine.phase === 'reading' || machine.readCount > 0
        : machine.written || machine.counter !== machine.counterStart;
    });
    if (!present && worked) invalid('missing station inventory after station work');
    const next = present ? value as MUDataStationSnapshot : this.captureSnapshot();
    if (!next) return undefined;
    if (!Array.isArray(next.stations) || next.stations.length !== this.states.length || !Array.isArray(next.pending)
      || !Array.isArray(next.slots) || !Array.isArray(next.reads) || !uint(next.seq) || !uint(next.batchesConsumed)) invalid('invalid station inventory');
    // The controller caches read sets at registration, before any snapshot validator runs. Restore never refreshes them.
    if (next.reads.length !== this.subscribedReads.length || next.reads.some((name, i) => name !== this.subscribedReads[i]))
      invalid('mu-data-snapshot-read-inventory: snapshot and target world have different prepared read inventories after rebind');
    const encoded = raw?.parts.find(part => part.key === 'core.settle')?.state;
    const core = encoded === undefined ? undefined
      : fromSnapshotData(encoded, { participant: 'core.settle', ...settleSnapshotSchema }) as IncomingSettle;
    if (raw && (!core || !(core.batches instanceof Map) || !(core.image instanceof Map) || !Array.isArray(core.dirty)))
      invalid('invalid incoming core.settle state');
    const queued = raw ? core?.batches.get(OWNER)?.length : this.events.queuedBatches!(OWNER);
    if (queued === undefined) invalid('missing incoming station batch queue');
    let image = this.deliveredImage.map(([name, value]): [string, SignalValue] => [name, value]);
    if (raw) {
      const incoming = core?.image.get(OWNER);
      if (!(incoming instanceof Map)) invalid('missing incoming station image');
      image = [...incoming];
      const names = new Set<string>();
      for (const pair of image) {
        if (!Array.isArray(pair) || pair.length !== 2 || !next.reads.includes(pair[0]) || names.has(pair[0]) || !signal(pair[1])) invalid('invalid incoming station image');
        names.add(pair[0]);
      }
      image.sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
    }
    if (!present) {
      // An empty legacy inventory starts with no presences; rebase bound levels to the incoming image without an edge.
      const baseline = new Map(image);
      for (const saved of next.stations) {
        for (const field of this.fields(this.instances.get(saved.owner)!)) if (saved.bindings[field]) {
          const input = baseline.get(saved.bindings[field]!);
          if (input === undefined) delete saved.inputs[field]; else saved.inputs[field] = input;
        }
        saved.triggerLevel = saved.inputs.Trigger === true;
        saved.machine.triggerLevel = saved.triggerLevel;
      }
    }
    const checkDoc = (doc: unknown): void => {
      if (doc === null) return;
      if (typeof doc !== 'string') invalid('invalid historical document');
      let parsed: unknown;
      try { parsed = JSON.parse(doc); } catch { invalid('invalid historical JSON'); }
      const encoded = encodeHistorical(parsed as MUDataJson);
      if (!encoded.ok || encoded.text !== doc) invalid('noncanonical or oversized historical document');
    };
    const identity = (target: unknown, presence: boolean): void => {
      keys(target, presence ? ['id', 'generation', 'arrivalSeq', 'gone', 'doc', 'muRef']
        : ['seq', 'kind', 'owner', 'id', 'generation', 't', 'afterBatch', 'gone', 'doc', 'muRef'],
      presence ? ['id', 'generation', 'arrivalSeq'] : ['seq', 'kind', 'owner', 'id', 'generation', 't', 'afterBatch'],
      presence ? 'station target' : 'pending action');
      if (!object(target) || !uint(target.id) || !uint(target.generation)
        || presence && (!uint(target.arrivalSeq) || target.arrivalSeq < 1 || target.arrivalSeq > next.seq)) invalid('invalid station MU identity');
      const ref = target as unknown as SavedTarget;
      if (ref.muRef !== undefined) keys(ref.muRef, ['id', 'gen'], undefined, 'MU reference');
      if (ref.gone !== undefined && ref.gone !== true) invalid('invalid gone marker');
      if (ref.gone) {
        if (live.get(ref.id)?.generation === ref.generation || ref.muRef !== undefined) invalid('gone station MU is alive');
        if (ref.doc !== undefined) checkDoc(ref.doc);
        if (presence && ref.doc === undefined) invalid('historical target has no document');
      } else if (live.get(ref.id)?.generation !== ref.generation || ref.muRef?.id !== ref.id
        || ref.muRef?.gen !== ref.generation || ref.doc !== undefined) invalid('station MU is not alive in incoming des.mus');
    };
    const deadlines: number[] = [];
    const arrivals = new Map<number, SavedTarget & { owner: string }>();
    const claimArrival = (target: SavedTarget, owner: string, occupant: boolean): void => {
      const previous = arrivals.get(target.arrivalSeq);
      if (previous && (occupant || previous.owner !== owner || previous.id !== target.id || previous.generation !== target.generation
        || previous.gone !== target.gone || previous.doc !== target.doc)) invalid('duplicate or inconsistent arrivalSeq');
      arrivals.set(target.arrivalSeq, { ...target, owner });
    };
    for (let i = 0; i < next.stations.length; i++) {
      const saved = next.stations[i], current = this.states[i];
      keys(saved, ['owner', 'componentKey', 'rebindPending', 'occupants', 'inputs', 'triggerLevel', 'bindings', 'configured', 'kind', 'machine'], undefined, 'station');
      if (!saved || saved.owner !== current.owner) invalid('unknown, duplicate or unordered station owner');
      const instance = this.instances.get(saved.owner)!;
      if (saved.kind !== (instance instanceof RVBarcodeReader ? 'reader' : 'writer') || saved.componentKey !== current.componentKey
        || !bool(saved.rebindPending) || !bool(saved.configured) || !bool(saved.triggerLevel) || !object(saved.inputs)
        || !object(saved.bindings) || !Array.isArray(saved.occupants)) invalid('invalid station configuration');
      const fields = this.fields(instance);
      keys(saved.bindings, fields, [], 'bindings'); keys(saved.inputs, fields, [], 'inputs');
      if (Object.keys(saved.bindings).length !== Object.keys(current.bindings).length
        || fields.some(field => saved.bindings[field] !== current.bindings[field])
        || Object.keys(saved.bindings).some(field => !fields.includes(field as Field))) invalid('station bindings differ');
      for (const [field, input] of Object.entries(saved.inputs)) {
        // Capture retains raw signal values; the writer applies the target type when it writes.
        if (!fields.includes(field as Field) || !signal(input)) invalid(`invalid station input ${field}`);
      }
      if (saved.triggerLevel !== (saved.inputs.Trigger === true)) invalid('station trigger shadow mismatch');
      let arrivalSeq = 0;
      for (const target of saved.occupants) {
        identity(target, true);
        claimArrival(target, saved.owner, true);
        if (target.arrivalSeq <= arrivalSeq) invalid('unordered station occupants');
        arrivalSeq = target.arrivalSeq;
      }
      if (!saved.machine || typeof saved.machine !== 'object' || Array.isArray(saved.machine)
        || !bool(saved.machine.triggerLevel)) invalid('invalid station machine');
      if (saved.machine.triggerLevel !== saved.triggerLevel) invalid('station machine trigger level mismatch');
      if (instance instanceof RVBarcodeReader) {
        const reader = saved.machine as ReaderState;
        keys(reader, ['phase', 'due', 'target', 'targetLost', 'randomNoRead', 'triggerLevel', 'lastSuccessfulPath', 'readCount', 'outputs', 'remaining', 'timeTolerance'], undefined, 'reader machine');
        if (!['idle', 'reading'].includes(reader.phase) || !bool(reader.targetLost) || !bool(reader.randomNoRead) || !counter(reader.readCount)
          || !Number.isFinite(reader.remaining) || reader.remaining < 0 || !Number.isFinite(reader.timeTolerance) || reader.timeTolerance < 0
          || reader.lastSuccessfulPath !== null && (typeof reader.lastSuccessfulPath !== 'string' || !parseMuDataPath(reader.lastSuccessfulPath).ok)
          || !object(reader.outputs)) invalid('invalid reader state');
        if (reader.lastSuccessfulPath !== null) {
          const path = parseMuDataPath(reader.lastSuccessfulPath);
          if (!path.ok || formatMuDataPath(path.segments) !== reader.lastSuccessfulPath) invalid('noncanonical reader path');
        }
        keys(reader.outputs, ['Busy', 'ReadOK', 'NoRead', 'DataBool', 'DataInt', 'DataFloat', 'ReadCount', 'DataText'], undefined, 'reader outputs');
        // Reader publication produces typed feedback, unlike the raw input shadows.
        for (const field of ['Busy', 'ReadOK', 'NoRead', 'DataBool']) if (!bool(reader.outputs[field as keyof typeof reader.outputs])) invalid('invalid reader feedback');
        for (const field of ['DataInt', 'DataFloat', 'ReadCount']) if (!Number.isFinite(reader.outputs[field as keyof typeof reader.outputs])) invalid('invalid reader feedback');
        if (!Number.isInteger(reader.outputs.DataInt)) invalid('invalid reader feedback');
        if (typeof reader.outputs.DataText !== 'string' || reader.outputs.DataText.length > SIGNAL_TEXT_HARD_LIMIT
          || reader.outputs.ReadCount !== reader.readCount) invalid('invalid reader feedback');
        if (reader.target !== null) {
          identity(reader.target, true);
          // A2 keeps a lost, departed live target until its NoRead deadline; it is no longer an occupant.
          if (!reader.target.gone && !reader.targetLost && !saved.occupants.some(target => target.id === reader.target!.id
            && target.generation === reader.target!.generation && target.arrivalSeq === reader.target!.arrivalSeq)) invalid('reader target is outside occupants');
          claimArrival(reader.target, saved.owner, false);
        } else if (reader.phase === 'reading' && !reader.targetLost) invalid('reading without target requires targetLost');
        // An accepted trigger at an empty station is a timed NoRead attempt, represented by targetLost and no target.
        if (reader.phase === 'idle' && (reader.due !== null || reader.target !== null)
          || reader.phase === 'reading' && (typeof reader.due !== 'number' || !Number.isFinite(reader.due) || reader.due < 0)) invalid('invalid reader deadline');
        if (reader.due !== null) deadlines.push(reader.due);
        if (raw) {
          const rng = raw.parts.find(part => part.key === 'des.rng')?.state as unknown as { streams?: Array<{ id: string; purpose: string }> };
          if (!Array.isArray(rng?.streams) || !rng.streams.some(stream => stream.id === OWNER && stream.purpose === saved.owner)) invalid('missing reader random stream');
        }
      } else {
        const writer = saved.machine as MUDataWriterStationState;
        keys(writer, ['counter', 'counterStart', 'written', 'writtenDue', 'triggerLevel'], undefined, 'writer machine');
        if (!counter(writer.counter) || !counter(writer.counterStart) || !bool(writer.written)
          || writer.written !== (writer.writtenDue !== null)
          || writer.writtenDue !== null && (typeof writer.writtenDue !== 'number' || !Number.isFinite(writer.writtenDue) || writer.writtenDue < 0)) invalid('invalid writer state');
        if (writer.writtenDue !== null) deadlines.push(writer.writtenDue);
      }
    }
    let previousSeq = 0;
    let previousTime = 0;
    let previousBatch = next.batchesConsumed;
    const lastBatch = next.batchesConsumed + queued;
    const allowGaps = next.stations.some(station => station.rebindPending) || next.settleOverflowed;
    for (const entry of next.pending) {
      if (!entry || !uint(entry.seq) || entry.seq <= previousSeq || entry.seq > next.seq || !this.byOwner.has(entry.owner)
        || !['arrival', 'departure'].includes(entry.kind) || !Number.isFinite(entry.t) || entry.t < 0
        || raw && entry.t > raw.simTime) invalid('invalid pending station action/seq');
      if (entry.t < previousTime) invalid('pending station time moved backwards');
      if (!uint(entry.afterBatch) || entry.afterBatch < previousBatch || entry.afterBatch > lastBatch) invalid('invalid pending afterBatch');
      if (!allowGaps && previousSeq > 0 && entry.seq !== previousSeq + 1) invalid('pending seq gap');
      if (arrivals.has(entry.seq)) invalid('pending seq collides with arrivalSeq');
      if (entry.gone && entry.kind === 'arrival' && entry.doc === undefined) invalid('retired arrival has no document');
      if (entry.kind === 'departure' && entry.doc !== undefined) invalid('departure carries a document');
      identity(entry, false);
      previousSeq = entry.seq;
      previousTime = entry.t;
      previousBatch = entry.afterBatch;
    }
    if (next.pending.length && next.stations.some(station => station.occupants.some(target => target.arrivalSeq >= next.pending[0].seq)))
      invalid('occupant arrivalSeq is not before pending');
    // Rebinds cancel old-owner entries; consumed history is otherwise a prefix of this ordered queue.
    if (!allowGaps && next.pending.length && previousSeq !== next.seq) invalid('pending seq gap at tail');
    const expectedSlots = next.stations.flatMap(saved => this.fields(this.instances.get(saved.owner)!)
      .filter(field => !saved.bindings[field]).map(field => ({ owner: saved.owner, field, value: saved.inputs[field] })));
    if (next.slots.length !== expectedSlots.length) invalid('invalid direct slot inventory');
    next.slots.forEach((slot, i) => {
      keys(slot, ['owner', 'field', 'value', 'unset'], ['owner', 'field'], 'slot');
      const expected = expectedSlots[i];
      if (!slot || slot.owner !== expected.owner || slot.field !== expected.field
        || slot.unset !== undefined && slot.unset !== true || slot.unset === true && Object.hasOwn(slot, 'value')
        || (expected.value === undefined ? slot.unset !== true || Object.hasOwn(slot, 'value')
          : slot.unset !== undefined || !Object.hasOwn(slot, 'value') || !signal(slot.value) || !Object.is(slot.value, expected.value))) invalid('invalid direct slot shadow');
    });
    if (raw) {
      const settleEvent = raw.eventQueue.some(event => event.action === 'Core.Settle' && event.time === raw.simTime);
      const scheduledWork = settleEvent && (core?.dirty?.includes(OWNER) || queued > 0);
      if (next.pending.length && !scheduledWork && (!next.settleOverflowed || queued > 0
        || next.pending.some(entry => entry.afterBatch !== next.batchesConsumed))) invalid('pending station actions have no settle event');
      const earliest = deadlines.length ? Math.min(...deadlines) : null;
      // Overflow pauses work even when an expired reader deadline remains; the next explicit wake resumes it.
      if (earliest !== null && !scheduledWork && !(next.settleOverflowed && earliest <= raw.simTime)
        && !raw.eventQueue.some(event => event.action === 'Core.Due'
        && event.time === earliest && (event.data as { participant?: string } | undefined)?.participant === OWNER)) invalid('station deadline has no matching event');
    }
    return { state: structuredClone(next), image };
  }

  restoreSnapshot(prepared: PreparedStations | undefined): void {
    if (!prepared) return;
    this.clearRetirementProblems();
    clearProblem(`${OVERFLOW}:${OWNER}`);
    const next = prepared.state;
    for (const saved of next.stations) {
      const state = this.byOwner.get(saved.owner)!;
      state.componentKey = saved.componentKey; state.rebindPending = saved.rebindPending;
      state.occupants = saved.occupants.map(loadTarget);
      state.inputs = {}; state.bindings = {};
      for (const field of this.fields(this.instances.get(saved.owner)!)) {
        if (saved.inputs[field] !== undefined) state.inputs[field] = saved.inputs[field];
        if (saved.bindings[field] !== undefined) state.bindings[field] = saved.bindings[field];
      }
      state.triggerLevel = saved.triggerLevel; state.configured = saved.configured;
      const instance = this.instances.get(saved.owner)!;
      if (instance instanceof RVBarcodeReader) {
        const reader = saved.machine as ReaderState;
        instance.restoreStationState({ ...reader, target: reader.target ? loadTarget(reader.target) : null });
      } else instance.restoreStationState(saved.machine as MUDataWriterStationState);
      if (this.disposed) return;
    }
    this.pending = next.pending.map((entry): Pending => ({ seq: entry.seq, kind: entry.kind, owner: entry.owner,
      id: entry.id, generation: entry.generation, t: entry.t, afterBatch: entry.afterBatch,
      ...(entry.gone ? { gone: true, ...(entry.kind === 'arrival' ? { doc: entry.doc! } : {}) } : {}) }));
    this.seq = next.seq; this.batchesConsumed = next.batchesConsumed;
    this.settleOverflowed = next.settleOverflowed === true;
    for (const slot of next.slots) {
      const entry = slotFeedbackState(this.instances.get(slot.owner)!)?.get(slot.field);
      // The public view is narrower than SlotIO's actual SlotEntry; no apply, replay or listener is run here.
      if (entry && entry.access !== 'feedback') (entry as typeof entry & { direct: SignalValue | undefined }).direct = slot.unset ? undefined : slot.value;
    }
    // At every permitted cut this equals core.settle's image; queued writes have not been applied to it yet.
    this.deliveredImage = prepared.image;
    this.pendingBatch = null; this.deferredBatches = []; this.inFlightBatches = null; this.evaluatingBatch = null;
    this.evaluationTime = null; this.activation = null; this.inputImage = null;
    if (this.settleOverflowed) this.reportOverflow(`Restored settle overflow; retained ${this.pending.length} material actions.`);
  }

  private reset(): void {
    this.clearRetirementProblems();
    clearProblem(`${OVERFLOW}:${OWNER}`);
    this.seq = 0; this.batchesConsumed = 0; this.pending = []; this.pendingBatch = null; this.deferredBatches = [];
    this.settleOverflowed = false;
    this.runtimes.writers.reset(); this.runtimes.readers.reset();
    for (const state of this.states) {
      state.occupants = [];
      state.rebindPending = false;
      state.configured = false;
      clearProblem(`${NO_COMPONENT}:${state.owner}`);
    }
    this.resetting = true;
    try { for (const state of this.states) this.instances.get(state.owner)!.reapplyConfig(); }
    finally { this.resetting = false; }
    this.syncReads();
    this.deliveredImage = this.subscribedReads.flatMap(name => {
      const value = this.ctx.signals?.get(name);
      return value === undefined ? [] : [[name, value] as [string, SignalValue]];
    });
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true; this.registered = false;
    this.clearRetirementProblems();
    clearProblem(`${OVERFLOW}:${OWNER}`);
    const errors: unknown[] = [];
    for (const off of this.releases.splice(0).reverse()) {
      try { off(); } catch (error) { errors.push(error); }
    }
    for (const state of this.states) clearProblem(`${NO_COMPONENT}:${state.owner}`);
    this.pending = []; this.pendingBatch = null; this.deferredBatches = []; this.deliveredImage = []; this.subscribedReads = [];
    this.states.length = 0; this.evaluationOrder = []; this.byOwner.clear();
    this.instances.clear(); this.owners.clear(); this.streams.clear();
    if (errors.length) throw errors[0];
  }
}
