// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { Object3D } from 'three';
import { loadSchemaFromSpec, registerComponent } from './rv-component-registry';
import type { ComponentContext, RVComponent } from './rv-component-registry';
import type { RVMovingUnit, InstancedMovingUnit } from './rv-mu';
import type { MUDataStore } from './rv-mu-data';
import { canonicalMuDataText, type MUDataPath } from './rv-mu-data-doc-types';
import { formatMuDataPath, getAtPath, parseMuDataPath } from './rv-mu-data-path';
import { continuousStationHost, type StationHost, type StationTarget } from './rv-mu-data-station-host';
import { muDataSignalTextLimit, publishMuDataRead } from './rv-mu-data-station-text';
import type { RVSensor } from './rv-sensor';
import { noSensorDetail, resolveStationSensor } from './rv-same-node-sensor';
import { createSignalWriter } from './rv-signal-store';
import type { SignalStore, SignalWriter } from './rv-signal-store';
import type { SignalApplyContext } from './rv-signal-reapply-registry';
import { wireBoolSignal } from './rv-signal-wiring';
import { slotDeclare, slotFeedbackState, slotFeedbackValue, slotTryRead, slotUndeclare, slotWrite } from './rv-slot-io';
import { RngStreamHandle } from '../rv-rng-streams';
import { findDesManager } from '../material-flow/des-manager-settings';
import { clearProblem, reportProblem } from '../hmi/problems-store';
import { muDataStationsActive } from './rv-mu-data-access';

export const BARCODE_READER_PROBLEM_CODES = {
  noSensor: 'mu-data-no-sensor',
  emptyField: 'mu-data-empty-field',
  readTime: 'mu-data-invalid-read-time',
  noReadRate: 'mu-data-invalid-noread-rate',
  path: 'mu-data-path',
  subtreeTooLong: 'mu-data-subtree-too-long',
} as const;

export interface BarcodeReaderHandle {
  readonly store: MUDataStore;
  readonly active: boolean;
  /** Transport limits supplied by the host without simulation state. */
  textLimit?(instance: object, field: string, store: SignalStore): number | undefined;
}

const runtimes = new WeakMap<object, BarcodeReaderRuntime>();

/** Feature-owned station lifetime; the engine never imports a feature body. */
export class BarcodeReaderRuntime {
  private readonly readers: RVBarcodeReader[] = [];
  private stationHost: StationHost = continuousStationHost;
  private resetting = false;
  private suspended = false;
  constructor(readonly handle: BarcodeReaderHandle) {}
  get host(): StationHost { return this.stationHost; }
  /** Registration order, copied so a host cannot mutate the runtime's inventory. */
  get stations(): readonly RVBarcodeReader[] { return this.readers.slice(); }
  useHost(host: StationHost): () => void {
    const previous = this.host;
    this.changeHost(host);
    let restored = false;
    return () => {
      if (restored) return;
      restored = true;
      this.changeHost(previous);
    };
  }
  private changeHost(host: StationHost): void {
    const resetting = this.resetting;
    this.resetting = true;
    try { this.reset(); this.stationHost = host; }
    finally { this.resetting = resetting; }
  }
  get subscriptionsEnabled(): boolean { return !this.suspended; }
  get active(): boolean { return !this.suspended && !this.resetting && muDataStationsActive(this.handle); }
  add(reader: RVBarcodeReader): void { if (!this.readers.includes(reader)) this.readers.push(reader); }
  remove(reader: RVBarcodeReader): void {
    const index = this.readers.indexOf(reader);
    if (index >= 0) this.readers.splice(index, 1);
  }
  update(dt: number): void { for (let i = 0; i < this.readers.length; i++) this.readers[i].update(dt); }
  reset(): void { for (let i = 0; i < this.readers.length; i++) this.readers[i].reset(); }
  beginReset(): void { this.resetting = true; this.reset(); }
  endReset(): void { this.resetting = false; }
  suspend(): void {
    this.suspended = true;
    this.beginReset();
    for (const reader of this.readers) reader.suspend();
  }
  resume(): void {
    if (!this.suspended) return;
    this.suspended = false;
    for (const reader of this.readers) reader.reapplyConfig();
  }
  clear(): void {
    this.resetting = true;
    while (this.readers.length) this.readers[this.readers.length - 1].dispose();
    this.resetting = false;
  }
}

export function installBarcodeReaderRuntime(events: object, runtime: BarcodeReaderRuntime): void {
  runtimes.set(events, runtime);
}

export function uninstallBarcodeReaderRuntime(events: object, runtime: BarcodeReaderRuntime): void {
  if (runtimes.get(events) === runtime) runtimes.delete(events);
}

type ReaderMU = RVMovingUnit | InstancedMovingUnit;
const BOOL_FEEDBACK = ['Busy', 'ReadOK', 'NoRead', 'DataBool'] as const;
const NUMBER_FEEDBACK = ['DataInt', 'DataFloat', 'ReadCount'] as const;
const TEXT_FEEDBACK = ['DataText'] as const;
type ReaderFeedback = typeof BOOL_FEEDBACK[number] | typeof NUMBER_FEEDBACK[number] | typeof TEXT_FEEDBACK[number];

export interface BarcodeReaderStationState {
  phase: 'idle' | 'reading';
  due: number | null;
  target: StationTarget | null;
  targetLost: boolean;
  randomNoRead: boolean;
  triggerLevel: boolean;
  lastSuccessfulPath: string | null;
  readCount: number;
  outputs: Record<ReaderFeedback, boolean | number | string>;
  remaining: number;
  timeTolerance: number;
}

export class RVBarcodeReader implements RVComponent {
  static readonly schema = loadSchemaFromSpec('BarcodeReader');
  readonly node: Object3D;
  extrasKey = 'BarcodeReader';
  isOwner = true;
  Sensor: RVSensor | null = null;
  Field = '';
  ReaderKind: 'Barcode' | 'DataMatrix' | 'RFID' = 'Barcode';
  ReadTime = 0.2;
  NoReadRate = 0;
  TriggerOnEnter = false;
  Trigger: string | null = null;
  Busy: string | null = null;
  ReadOK: string | null = null;
  NoRead: string | null = null;
  DataInt: string | null = null;
  DataFloat: string | null = null;
  DataBool: string | null = null;
  DataText: string | null = null;
  ReadCount: string | null = null;

  private context: ComponentContext | null = null;
  private runtime: BarcodeReaderRuntime | null = null;
  private sensor: RVSensor | null = null;
  private sensorUnresolved = false;
  private signalWriter: SignalWriter | null = null;
  private stream: RngStreamHandle | null = null;
  private reading = false;
  private finishing = false;
  private operationDepth = 0;
  get stationOperating(): boolean { return this.operationDepth > 0; }
  private restartPending = false;
  private restartTarget: StationTarget | null = null;
  private remaining = 0;
  private timeTolerance = 0;
  private target: StationTarget | null = null;
  private due: number | null = null;
  private targetLost = false;
  private randomNoRead = false;
  private readCount = 0;
  private triggerLevel = false;
  private wiring = false;
  private offTrigger: (() => void) | null = null;
  private wiredTrigger: string | null = null;
  private readonly problems = new Map<string, string>();
  private fieldPath: MUDataPath | null = null;
  private lastSuccessfulPath: MUDataPath | null = null;
  private fieldPathIssue: string | null = null;
  private readonly onEnter = (mu: ReaderMU): void => {
    if (this.runtime?.host.synchronousTriggers) this.hostArrival(mu);
  };
  private readonly onExit = (mu: ReaderMU): void => {
    if (this.runtime?.host.synchronousTriggers) this.hostDeparted(mu);
  };
  private readonly onTrigger = (value: boolean, ctx?: SignalApplyContext): void => {
    const rising = value && !this.triggerLevel;
    this.triggerLevel = value;
    if (ctx?.replay && !this.host.synchronousTriggers) this.host.replayTrigger?.(this, value);
    if (ctx?.replay) for (const field of TEXT_FEEDBACK) this.publish(field, '');
    if (rising && !this.wiring && !ctx?.replay && this.runtime?.host.synchronousTriggers) {
      this.start(this.runtime.host.current(this));
    }
  };

  constructor(node: Object3D) { this.node = node; }

  /** Single authority gate, including the runtime's shared follower policy. */
  get active(): boolean { return this.isOwner && this.runtime?.active === true; }
  private get host(): StationHost { return this.runtime?.host ?? continuousStationHost; }

  init(context: ComponentContext): void {
    this.context = context;
    this.runtime = context.events ? runtimes.get(context.events) ?? null : null;
    this.runtime?.add(this);
    continuousStationHost.register(this, {
      sensor: () => this.sensor,
      read: (field, address) => slotTryRead(this.context!.signalStore, this, field, address),
      random: () => this.stream!.next(),
    });
    this.signalWriter = createSignalWriter(context.signalStore, `component:BarcodeReader:${this.node.uuid}`, 'component', {
      slotContext: context.registry.getPathForNode(this.node) ?? undefined,
    });
    for (const field of BOOL_FEEDBACK) slotDeclare(this, field, 'feedback', { initial: false });
    for (const field of NUMBER_FEEDBACK) slotDeclare(this, field, 'feedback', { initial: 0 });
    for (const field of TEXT_FEEDBACK) slotDeclare(this, field, 'feedback', { initial: '' });
    if (!context.expectSceneReady) this.onSceneReady();
  }

  onSceneReady(): void {
    this.reseed();
    this.reapplyConfig();
  }

  reapplyConfig(): void {
    if (!this.context || this.runtime?.subscriptionsEnabled === false) return;
    this.clearProblems();
    this.host.reapply?.(this);
    const path = parseMuDataPath(this.Field);
    this.lastSuccessfulPath = null;
    this.fieldPath = this.Field.trim() && path.ok ? path.segments : null;
    this.fieldPathIssue = path.ok ? null : path.reason;
    const resolution = resolveStationSensor(this.node, this.context.registry, this.Sensor, this.extrasKey);
    const sensor = resolution.sensor;
    this.sensorUnresolved = resolution.unresolved;
    if (sensor !== this.sensor) {
      if (this.reading && this.host.synchronousTriggers) this.targetLost = true;
      this.sensor?.removeMuEnterListener(this.onEnter);
      this.sensor?.removeMuExitListener(this.onExit);
      this.sensor = sensor;
      // Always track occupancy, including readers triggered only through a signal.
      this.sensor?.addMuEnterListener(this.onEnter);
      this.sensor?.addMuExitListener(this.onExit);
    }
    this.validConfig();
    if (!this.offTrigger || this.wiredTrigger !== this.Trigger) {
      this.offTrigger?.();
      this.wiredTrigger = this.Trigger;
      this.triggerLevel = false;
      this.wiring = true;
      this.offTrigger = wireBoolSignal(
        this.context.signalStore, this.Trigger, this.onTrigger, undefined,
        this.context.reapply, { instance: this, field: 'Trigger' },
      ).unsubscribe;
      if (typeof this.Trigger !== 'string' || !this.Trigger) {
        slotDeclare(this, 'Trigger', 'setter', {
          apply: (value, ctx) => this.onTrigger(value === true, ctx),
          neutral: () => { this.triggerLevel = false; },
          reapply: this.context.reapply, edgeBase: true,
        });
        this.triggerLevel = this.host.read(this, 'Trigger', null) === true;
      }
      this.wiring = false;
    }
    // Rebinding preserves numeric results and clears text, without restarting a read.
    for (const field of BOOL_FEEDBACK) {
      const value = slotFeedbackValue(this, field);
      this.publish(field, typeof value === 'boolean' || typeof value === 'number' ? value : false);
    }
    for (const field of NUMBER_FEEDBACK) {
      const value = slotFeedbackValue(this, field);
      this.publish(field, typeof value === 'boolean' || typeof value === 'number' ? value : 0);
    }
    for (const field of TEXT_FEEDBACK) this.publish(field, '');
  }

  private validConfig(): boolean {
    let valid = true;
    if (!this.host.bound(this)) {
      if (this.host.synchronousTriggers || this.sensorUnresolved) {
        this.problem(BARCODE_READER_PROBLEM_CODES.noSensor, noSensorDetail(this.sensorUnresolved));
      }
      valid = false;
    }
    if (!this.Field.trim()) {
      this.problem(BARCODE_READER_PROBLEM_CODES.emptyField, 'Enter an MUData path.'); valid = false;
    }
    if (!this.fieldPath) {
      if (this.fieldPathIssue) this.problem(BARCODE_READER_PROBLEM_CODES.path, this.fieldPathIssue);
      valid = false;
    }
    if (!Number.isFinite(this.ReadTime) || this.ReadTime < 0) {
      this.problem(BARCODE_READER_PROBLEM_CODES.readTime, 'ReadTime must be finite and greater than or equal to zero seconds.'); valid = false;
    }
    if (!Number.isFinite(this.NoReadRate) || this.NoReadRate < 0 || this.NoReadRate > 100) {
      this.problem(BARCODE_READER_PROBLEM_CODES.noReadRate, 'NoReadRate must be finite and between 0 and 100 percent.'); valid = false;
    }
    return valid;
  }

  hostArrival(target: StationTarget): void {
    if (this.TriggerOnEnter) this.start(target);
  }

  /** The host detects the edge in its ordered input image; callbacks only track levels. */
  hostTrigger(level = this.host.read(this, 'Trigger', this.Trigger) === true): void {
    this.triggerLevel = level;
    if (level) this.start(this.runtime?.host.current(this) ?? null);
  }

  get stationDue(): number | null { return this.due; }

  /** Losing authority discards DES work silently, including any deferred restart. */
  hostDiscardInactive(): boolean {
    if (this.host.synchronousTriggers || this.active || !this.reading) return false;
    this.reading = false;
    this.finishing = false;
    this.restartPending = false; this.restartTarget = null;
    this.remaining = 0; this.timeTolerance = 0;
    this.due = null; this.target = null;
    this.targetLost = false; this.randomNoRead = false;
    return true;
  }

  hostDeparted(target: StationTarget, t = this.host.now()): void {
    this.hostDiscardInactive();
    if (!this.reading || !this.target || target.id !== this.target.id
      || target.generation !== this.target.generation || target.arrivalSeq !== this.target.arrivalSeq) return;
    if (this.due !== null && t !== undefined && this.due <= t) this.finish(true);
    else this.targetLost = true;
  }

  hostDue(t: number): void {
    this.hostDiscardInactive();
    if (this.active && this.reading && !this.finishing && this.due !== null && this.due <= t) this.finish();
  }

  /** Preserve an in-flight target when its generation retires before deferred departure processing. */
  hostRetired(target: StationTarget): void {
    if (!this.target || this.target.id !== target.id || this.target.generation !== target.generation) return;
    this.target = { ...this.target, gone: true, doc: target.doc };
    const now = this.host.now();
    if (this.due !== null && now !== undefined && this.due > now) this.targetLost = true;
  }

  hasStationTarget(identity: Pick<StationTarget, 'id' | 'generation'>): boolean {
    return this.target?.id === identity.id && this.target.generation === identity.generation;
  }

  private start(target: StationTarget | null): void {
    this.operationDepth++;
    try { this.startOperation(target); } finally { this.operationDepth--; }
  }

  private startOperation(target: StationTarget | null): void {
    // Synchronous feedback may request the next read during completion. Keep
    // its target, then start only after every result and Busy=false was sent.
    if (this.finishing && this.active) {
      if (!this.restartPending) { this.restartPending = true; this.restartTarget = target; }
      return;
    }
    if (!this.active || this.reading || (this.host === continuousStationHost && !this.stream) || !this.validConfig()) return;
    const host = this.runtime!.host;
    const now = host.now();
    this.clearProblems();
    this.reading = true;
    this.remaining = this.ReadTime;
    this.timeTolerance = this.ReadTime * Number.EPSILON * 8;
    this.due = now === undefined ? null : now + this.ReadTime;
    this.target = target;
    this.targetLost = !target || (target.gone ? this.ReadTime !== 0 : !host.alive(this, target));
    // Exactly one draw per accepted trigger, also at the 0/100 percent boundaries.
    this.randomNoRead = host.random(this) * 100 < this.NoReadRate;
    this.publish('ReadOK', false);
    this.publish('NoRead', false);
    this.publish('Busy', true);
    if (this.remaining === 0 || this.due === now) this.finish();
    else if (this.due !== null) host.scheduleDue(this, this.due);
  }

  /** Called after sensor detection with simulation dt. Idle does no reads or allocations. */
  update(dt: number): void {
    if (!this.reading || this.finishing || !this.active || this.due !== null) return;
    if (!this.target || !this.runtime!.host.present(this, this.target)) this.targetLost = true;
    if (!Number.isFinite(dt) || dt < 0) return;
    this.remaining -= dt;
    // Repeated subtraction (e.g. 12 ticks at 1/60 s) must not add a whole tick
    // because a nominal zero retained a few floating-point rounding bits.
    if (this.remaining <= this.timeTolerance) this.finish();
  }

  private finish(atDeparture = false): void {
    this.operationDepth++;
    try { this.finishOperation(atDeparture); } finally { this.operationDepth--; }
  }

  private finishOperation(atDeparture: boolean): void {
    this.finishing = true;
    let ok = false;
    const store = this.runtime!.handle.store;
    const target = this.target;
    if (!this.targetLost && !this.randomNoRead && target
      && (atDeparture || target.gone || this.runtime!.host.present(this, target))) {
      const value = !this.fieldPath ? undefined : target.gone
        ? target.doc == null ? undefined : getAtPath(target.doc, this.fieldPath)
        : store.get(target.id, this.fieldPath, target.generation);
      if (typeof value === 'number') {
        publishMuDataRead(this, value, this.signalWriter, this.lastSuccessfulPath === this.fieldPath);
        ok = true;
      } else if (typeof value === 'boolean' || typeof value === 'string') {
        publishMuDataRead(this, value, this.signalWriter, this.lastSuccessfulPath === this.fieldPath);
        ok = true;
      } else if (value !== undefined && value !== null) {
        const json = canonicalMuDataText(value);
        if (json.ok) {
          const limit = muDataSignalTextLimit(this.context!.signalStore, this.DataText,
            this.runtime!.handle.textLimit?.(this, 'DataText', this.context!.signalStore));
          if (json.text.length < limit) {
            publishMuDataRead(this, json.text, this.signalWriter, this.lastSuccessfulPath === this.fieldPath); ok = true;
          }
          else this.problem(BARCODE_READER_PROBLEM_CODES.subtreeTooLong,
            `JSON at "${this.Field}" must be shorter than the DataText signal limit (${limit} UTF-16 units).`);
        } else this.problem(json.code, json.reason);
      }
    }
    this.target = null;
    this.due = null;
    this.remaining = 0;
    if (ok) this.lastSuccessfulPath = this.fieldPath;
    if (!ok) for (const field of TEXT_FEEDBACK) this.publish(field, '');
    this.publish('ReadOK', ok);
    this.publish('NoRead', !ok);
    this.publish('ReadCount', ++this.readCount);
    this.publish('Busy', false);
    this.reading = false;
    this.finishing = false;
    if (this.restartPending) {
      const target = this.restartTarget;
      this.restartPending = false;
      this.restartTarget = null;
      this.start(target);
    }
  }

  private reseed(): void {
    if (!this.context) return;
    // Same master-seed source as continuous scanners; no display/path-derived identity.
    const seed = findDesManager(this.context.root)?.masterSeed ?? 0;
    if (this.stream) this.stream.reseed(seed);
    else this.stream = new RngStreamHandle(seed,
      this.context.registry.getAddressForNode(this.node) ?? this.node.uuid, 'noread');
  }

  reset(): void {
    this.reading = false;
    this.restartPending = false;
    this.restartTarget = null;
    this.remaining = 0;
    this.timeTolerance = 0;
    this.target = null;
    this.due = null;
    this.targetLost = false;
    this.randomNoRead = false;
    this.readCount = 0;
    this.lastSuccessfulPath = null;
    // Preserve the trigger level; reset/reconnect replay rebases it without an edge.
    for (const field of BOOL_FEEDBACK) this.publish(field, false);
    for (const field of NUMBER_FEEDBACK) this.publish(field, 0);
    for (const field of TEXT_FEEDBACK) this.publish(field, '');
    this.reseed();
    this.clearProblems();
  }

  captureStationState(): BarcodeReaderStationState {
    const outputs = {} as BarcodeReaderStationState['outputs'];
    for (const field of [...BOOL_FEEDBACK, ...NUMBER_FEEDBACK, ...TEXT_FEEDBACK]) {
      outputs[field] = slotFeedbackValue(this, field) as boolean | number | string;
    }
    const target = this.target;
    return {
      phase: this.reading ? 'reading' : 'idle', due: this.due,
      target: target ? {
        id: target.id,
        ...(target.generation === undefined ? {} : { generation: target.generation }),
        ...(target.arrivalSeq === undefined ? {} : { arrivalSeq: target.arrivalSeq }),
        ...(target.gone ? { gone: true, doc: target.doc == null ? null : structuredClone(target.doc) } : {}),
      } : null,
      targetLost: this.targetLost, randomNoRead: this.randomNoRead, triggerLevel: this.triggerLevel,
      lastSuccessfulPath: this.lastSuccessfulPath ? formatMuDataPath(this.lastSuccessfulPath) : null,
      readCount: this.readCount, outputs, remaining: this.remaining, timeTolerance: this.timeTolerance,
    };
  }

  restoreStationState(state: BarcodeReaderStationState): void {
    this.reading = state.phase === 'reading';
    this.finishing = false;
    this.restartPending = false;
    this.restartTarget = null;
    this.due = state.due;
    this.target = state.target ? { ...state.target } : null;
    this.targetLost = state.targetLost;
    this.randomNoRead = state.randomNoRead;
    this.triggerLevel = state.triggerLevel;
    const path = state.lastSuccessfulPath === null ? null : parseMuDataPath(state.lastSuccessfulPath);
    this.lastSuccessfulPath = path?.ok ? path.segments : null;
    // Success at the configured path must retain its original clear-other-outputs policy.
    if (this.lastSuccessfulPath && this.fieldPath
      && formatMuDataPath(this.lastSuccessfulPath) === formatMuDataPath(this.fieldPath)) {
      this.lastSuccessfulPath = this.fieldPath;
    }
    this.readCount = state.readCount;
    this.remaining = state.remaining;
    this.timeTolerance = state.timeTolerance;
    const feedback = slotFeedbackState(this);
    for (const field of [...BOOL_FEEDBACK, ...NUMBER_FEEDBACK, ...TEXT_FEEDBACK]) {
      const entry = feedback?.get(field);
      if (entry?.access === 'feedback') entry.value = state.outputs[field];
    }
    this.clearProblems();
  }

  private publish(field: typeof BOOL_FEEDBACK[number] | typeof NUMBER_FEEDBACK[number] | typeof TEXT_FEEDBACK[number], value: boolean | number | string): void {
    slotWrite(this, field, this[field], value, this.signalWriter);
  }

  private problem(code: string, detail: string): void {
    if (this.problems.has(code)) return;
    const id = `${code}:BarcodeReader:${this.node.uuid}`;
    this.problems.set(code, id);
    reportProblem({ id, code, severity: 'warning', title: `BarcodeReader: ${this.node.name}`, detail });
  }

  private clearProblems(): void {
    if (!this.problems.size) return;
    for (const id of this.problems.values()) clearProblem(id);
    this.problems.clear();
  }

  /** Release model subscriptions while keeping the component and direct slots. */
  suspend(): void {
    this.sensor?.removeMuEnterListener(this.onEnter);
    this.sensor?.removeMuExitListener(this.onExit);
    this.sensor = null;
    if (typeof this.wiredTrigger === 'string' && this.wiredTrigger) this.offTrigger?.();
    else if (this.offTrigger) {
      slotDeclare(this, 'Trigger', 'setter', {
        apply: (value, ctx) => this.onTrigger(value === true, ctx),
        neutral: () => { this.triggerLevel = false; }, edgeBase: true,
      });
    }
    this.offTrigger = null;
    this.clearProblems();
  }

  dispose(): void {
    this.sensor?.removeMuEnterListener(this.onEnter);
    this.sensor?.removeMuExitListener(this.onExit); this.sensor = null;
    this.offTrigger?.(); this.offTrigger = null;
    this.reset();
    slotUndeclare(this);
    this.runtime?.remove(this); this.runtime = null;
    continuousStationHost.unregister(this);
    this.context = null; this.signalWriter = null; this.stream = null;
  }
}

registerComponent({
  type: 'BarcodeReader', schema: RVBarcodeReader.schema,
  capabilities: { authorable: true, pick: 'none', ui: { category: 'material-flow', badge: '#66bb6a' } },
  create: node => new RVBarcodeReader(node),
  beforeSchema: (instance, _extras, key) => {
    (instance as RVBarcodeReader).extrasKey = key ?? 'BarcodeReader';
  },
});
