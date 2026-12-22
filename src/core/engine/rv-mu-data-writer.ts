// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { Object3D } from 'three';
import { loadSchemaFromSpec, registerComponent } from './rv-component-registry';
import type { ComponentContext, RVComponent } from './rv-component-registry';
import type { RVMovingUnit, InstancedMovingUnit } from './rv-mu';
import type { MUDataStore } from './rv-mu-data';
import { isMUDataValue, MU_DATA_MAX_TEXT_LENGTH, MU_DATA_TYPE_MISMATCH } from './rv-mu-data-types';
import { canonicalMuDataText, type MUDataJson, type MUDataPath } from './rv-mu-data-doc-types';
import { parseMuDataPath } from './rv-mu-data-path';
import { resolveWriteKind, type MUDataWriteKind } from './rv-mu-data-write-kind';
import { muDataSignalTextLimit } from './rv-mu-data-station-text';
import { continuousStationHost, type StationHost, type StationTarget } from './rv-mu-data-station-host';
import type { RVSensor } from './rv-sensor';
import { noSensorDetail, resolveStationSensor } from './rv-same-node-sensor';
import { createSignalWriter } from './rv-signal-store';
import type { SignalStore, SignalWriter } from './rv-signal-store';
import { clampText } from './rv-signal-text';
import type { SignalApplyContext } from './rv-signal-reapply-registry';
import { wireBoolSignal } from './rv-signal-wiring';
import { slotBound, slotDeclare, slotFeedbackState, slotTryRead, slotUndeclare, slotWrite } from './rv-slot-io';
import { clearProblem, reportProblem } from '../hmi/problems-store';
import { muDataStationsActive } from './rv-mu-data-access';

export const MU_DATA_WRITER_PROBLEM_CODES = {
  noSensor: 'mu-data-no-sensor',
  emptyField: 'mu-data-empty-field',
  noMU: 'mu-data-no-mu',
  constant: 'mu-data-invalid-constant',
  pattern: 'mu-data-invalid-pattern',
  counter: 'mu-data-invalid-counter',
  signal: 'mu-data-missing-value-signal',
  textTruncated: 'mu-data-text-truncated',
  source: 'mu-data-invalid-source',
  path: 'mu-data-path',
  ambiguous: 'mu-data-writer-ambiguous',
  subtreeTooLong: 'mu-data-subtree-too-long',
  json: 'mu-data-invalid-json',
} as const;

export interface MUDataWriterHandle {
  readonly store: MUDataStore;
  readonly active: boolean;
  /** Transport limits supplied by the host without simulation state. */
  textLimit?(instance: object, field: string, store: SignalStore): number | undefined;
}

// Keyed by the engine's event bus, never a viewer or a display name. The lazy
// body installs its existing store handle before component construction.
const runtimes = new WeakMap<object, MUDataWriterRuntime>();

export class MUDataWriterRuntime {
  readonly handle: MUDataWriterHandle;
  private readonly writers: RVMUDataWriter[] = [];
  private stationHost: StationHost = continuousStationHost;
  private resetting = false;
  private suspended = false;
  constructor(handle: MUDataWriterHandle, private readonly clock: () => number | undefined = () => undefined) { this.handle = handle; }
  get host(): StationHost { return this.stationHost; }
  /** Registration order, copied so a host cannot mutate the runtime's inventory. */
  get stations(): readonly RVMUDataWriter[] { return this.writers.slice(); }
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
  get simTime(): number | undefined { return this.clock(); }
  get subscriptionsEnabled(): boolean { return !this.suspended; }
  get active(): boolean { return !this.suspended && !this.resetting && muDataStationsActive(this.handle); }
  add(writer: RVMUDataWriter): void { if (!this.writers.includes(writer)) this.writers.push(writer); }
  remove(writer: RVMUDataWriter): void {
    const index = this.writers.indexOf(writer);
    if (index >= 0) this.writers.splice(index, 1);
  }
  /** At tick start, before earlyTick and PRE: end last tick's pulse. */
  update(): void { for (let i = 0; i < this.writers.length; i++) this.writers[i].update(); }
  reset(): void { for (let i = 0; i < this.writers.length; i++) this.writers[i].reset(); }
  beginReset(): void { this.resetting = true; this.reset(); }
  endReset(): void { this.resetting = false; }
  suspend(): void {
    this.suspended = true;
    this.beginReset();
    for (const writer of this.writers) writer.suspend();
  }
  resume(): void {
    if (!this.suspended) return;
    this.suspended = false;
    for (const writer of this.writers) writer.reapplyConfig();
  }
  clear(): void {
    this.resetting = true;
    while (this.writers.length) this.writers[this.writers.length - 1].dispose();
    this.resetting = false;
  }
}

export function installMUDataWriterRuntime(events: object, runtime: MUDataWriterRuntime): void {
  runtimes.set(events, runtime);
}

export function uninstallMUDataWriterRuntime(events: object, runtime: MUDataWriterRuntime): void {
  if (runtimes.get(events) === runtime) runtimes.delete(events);
}

type WriterMU = RVMovingUnit | InstancedMovingUnit;
type WriterSource = 'Constant' | 'Signal' | 'Counter' | 'Pattern' | 'SimTime';
const VALUE_SLOTS = ['ValueInt', 'ValueFloat', 'ValueBool', 'ValueText'] as const;
const DECIMAL = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;

export interface MUDataWriterStationState {
  counter: number;
  counterStart: number;
  written: boolean;
  writtenDue: number | null;
  triggerLevel: boolean;
}

/** No rounding, empty-number coercion, hexadecimal or non-finite values. */
export function parseConstant(text: string, type: MUDataWriteKind): MUDataJson | undefined {
  if (type === 'Json') {
    try { return JSON.parse(text) as MUDataJson; } catch { return undefined; }
  }
  if (type === 'Text') return isMUDataValue(type, text) ? text : undefined;
  const trimmed = text.trim();
  if (type === 'Bool') {
    const lower = trimmed.toLowerCase();
    return lower === 'true' ? true : lower === 'false' ? false : undefined;
  }
  if (!DECIMAL.test(trimmed)) return undefined;
  const number = Number(trimmed);
  return isMUDataValue(type, number) ? number : undefined;
}

/** The same blocking rule serves stored values, repair drafts and writer diagnostics. */
export function validateConstant(text: string, type: MUDataWriteKind): string | null {
  if (parseConstant(text, type) !== undefined) return null;
  switch (type) {
    case 'Bool': return 'Bool constants are "true" or "false"';
    case 'Int': return 'Int constants are finite decimal whole numbers';
    case 'Float': return 'Float constants are finite decimal numbers';
    case 'Text': return `Text constants contain at most ${MU_DATA_MAX_TEXT_LENGTH} characters`;
    case 'Json': return 'Json constants must contain valid JSON';
  }
}

export class RVMUDataWriter implements RVComponent {
  static readonly schema = loadSchemaFromSpec('MUDataWriter');
  readonly node: Object3D;
  extrasKey = 'MUDataWriter';
  isOwner = true;
  Sensor: RVSensor | null = null;
  Field = '';
  Source: WriterSource = 'Constant';
  TextAs: 'Text' | 'Json' = 'Text';
  Constant = '';
  Pattern = 'SN-{counter}';
  CounterStart = 1;
  TriggerOnEnter = true;
  Trigger: string | null = null;
  ValueInt: string | null = null;
  ValueFloat: string | null = null;
  ValueBool: string | null = null;
  ValueText: string | null = null;
  Written: string | null = null;

  private context: ComponentContext | null = null;
  private runtime: MUDataWriterRuntime | null = null;
  private sensor: RVSensor | null = null;
  private sensorUnresolved = false;
  private signalWriter: SignalWriter | null = null;
  private writerName = '';
  private operationDepth = 0;
  get stationOperating(): boolean { return this.operationDepth > 0; }
  private counter = 1;
  private counterStart = 1;
  private written = false;
  private writtenDue: number | null = null;
  private triggerLevel = false;
  private wiring = false;
  private offTrigger: (() => void) | null = null;
  private wiredTrigger: string | null = null;
  private readonly problems = new Map<string, string>();
  private constantText: string | null = null;
  private constantType: MUDataWriteKind | null = null;
  private constantValue: MUDataJson | undefined;
  private fieldPath: MUDataPath | null = null;
  private fieldPathIssue: string | null = null;
  private patternText: string | null = null;
  private patternParts: string[] = [];
  private readonly onEnter = (mu: WriterMU): void => {
    if (this.runtime?.host.synchronousTriggers) this.hostArrival(mu);
  };
  private readonly onTrigger = (value: boolean, ctx?: SignalApplyContext): void => {
    const rising = value && !this.triggerLevel;
    this.triggerLevel = value;
    if (ctx?.replay && !this.host.synchronousTriggers) this.host.replayTrigger?.(this, value);
    if (rising && !this.wiring && !ctx?.replay && this.runtime?.host.synchronousTriggers) {
      this.write(this.runtime.host.current(this));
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
      random: () => { throw new Error('MUDataWriter does not draw random values.'); },
    });
    this.writerName = `component:MUDataWriter:${this.node.uuid}`;
    if (this.extrasKey !== 'MUDataWriter') this.writerName += `:${this.extrasKey}`;
    this.signalWriter = createSignalWriter(context.signalStore, this.writerName, 'component', {
      slotContext: context.registry.getPathForNode(this.node) ?? undefined,
    });
    slotDeclare(this, 'ValueInt', 'poll');
    slotDeclare(this, 'ValueFloat', 'poll');
    slotDeclare(this, 'ValueBool', 'poll');
    slotDeclare(this, 'ValueText', 'poll');
    slotDeclare(this, 'Written', 'feedback', { initial: false });
    this.counter = this.CounterStart;
    this.counterStart = this.CounterStart;
    if (!context.expectSceneReady) this.reapplyConfig();
  }

  onSceneReady(): void { this.reapplyConfig(); }

  /** Standard inspector edits and late references use the same rebind path. */
  reapplyConfig(): void {
    if (!this.context || this.runtime?.subscriptionsEnabled === false) return;
    this.clearProblems();
    this.host.reapply?.(this);
    const path = parseMuDataPath(this.Field);
    this.fieldPath = this.Field.trim() && path.ok ? path.segments : null;
    this.fieldPathIssue = path.ok ? null : path.reason;
    if (this.fieldPathIssue) this.problem(MU_DATA_WRITER_PROBLEM_CODES.path, this.fieldPathIssue);
    const resolution = resolveStationSensor(this.node, this.context.registry, this.Sensor, this.extrasKey);
    const sensor = resolution.sensor;
    this.sensorUnresolved = resolution.unresolved;
    if (sensor !== this.sensor) {
      this.sensor?.removeMuEnterListener(this.onEnter);
      this.sensor = sensor;
      this.sensor?.addMuEnterListener(this.onEnter);
    }
    if (!this.host.bound(this) && (this.host.synchronousTriggers || this.sensorUnresolved)) {
      this.problem(MU_DATA_WRITER_PROBLEM_CODES.noSensor, noSensorDetail(this.sensorUnresolved));
    }
    if (!this.Field.trim()) this.problem(MU_DATA_WRITER_PROBLEM_CODES.emptyField, 'Enter an MUData path.');
    if (!Number.isInteger(this.CounterStart) || this.CounterStart < 0) {
      this.problem(MU_DATA_WRITER_PROBLEM_CODES.counter, 'CounterStart must be an integer greater than or equal to zero.');
    }
    if (this.counterStart !== this.CounterStart) {
      this.counterStart = this.CounterStart;
      this.counter = this.CounterStart;
    }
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
    this.patternText = null;
    if (this.Source === 'Pattern' && !this.Pattern.includes('{counter}')) {
      this.problem(MU_DATA_WRITER_PROBLEM_CODES.pattern, 'Pattern must contain {counter}.');
    }
    this.publishWritten(this.written);
  }

  /** Fixed-tick hot path: only a primitive check and, for a pulse, a slot write. */
  update(): void { if (this.written && this.writtenDue === null) this.publishWritten(false); }

  hostArrival(target: StationTarget): void {
    if (this.TriggerOnEnter) this.write(target);
  }

  /** The host calls this for edges in its ordered image, even if a callback saw the level first. */
  hostTrigger(level = this.host.read(this, 'Trigger', this.Trigger) === true): void {
    this.triggerLevel = level;
    if (level) this.write(this.runtime?.host.current(this) ?? null);
  }

  hostDue(t: number): void {
    this.operationDepth++;
    try {
      if (this.written && this.writtenDue !== null && this.writtenDue <= t) this.publishWritten(false);
    } finally { this.operationDepth--; }
  }

  get stationDue(): number | null { return this.writtenDue; }

  reset(): void {
    this.counter = this.CounterStart;
    // The last trigger level is state. A replay may update it, never fire it.
    this.publishWritten(false);
    this.clearProblems();
  }

  private write(mu: StationTarget | null): void {
    this.operationDepth++;
    try { this.writeOperation(mu); } finally { this.operationDepth--; }
  }

  private writeOperation(mu: StationTarget | null): void {
    if (!this.active) return;
    if (!this.runtime!.host.bound(this)) {
      if (this.host.synchronousTriggers || this.sensorUnresolved) {
        this.problem(MU_DATA_WRITER_PROBLEM_CODES.noSensor, noSensorDetail(this.sensorUnresolved));
      }
      return;
    }
    if (mu?.gone) return;
    if (!mu || !this.runtime!.host.alive(this, mu)) {
      this.problem(MU_DATA_WRITER_PROBLEM_CODES.noMU, 'The sensor contains no writable MU at the trigger.');
      return;
    }
    if (!this.Field.trim()) {
      this.problem(MU_DATA_WRITER_PROBLEM_CODES.emptyField, 'Enter an MUData path.');
      return;
    }
    if (!this.fieldPath) {
      if (this.fieldPathIssue) this.problem(MU_DATA_WRITER_PROBLEM_CODES.path, this.fieldPathIssue);
      return;
    }
    const store = this.runtime!.handle.store;
    const fields = store.fields(mu.id, mu.generation);
    const declared = resolveWriteKind({ path: this.fieldPath, fields });
    let type = declared ?? resolveWriteKind({ path: this.fieldPath, value: store.get(mu.id, this.fieldPath, mu.generation) });
    let value: MUDataJson | undefined;
    let textTruncated = false;
    switch (this.Source) {
      case 'Constant':
        type ??= this.TextAs;
        if (this.constantText !== this.Constant || this.constantType !== type) {
          this.constantText = this.Constant;
          this.constantType = type;
          this.constantValue = parseConstant(this.Constant, type);
        }
        value = this.constantValue;
        if (value === undefined) {
          this.problem(type === 'Json' ? MU_DATA_WRITER_PROBLEM_CODES.json : MU_DATA_WRITER_PROBLEM_CODES.constant,
            validateConstant(this.Constant, type)!);
          return;
        }
        break;
      case 'Signal': {
        // A number inferred from Data can use the integer slot; legacy Float fields keep their slot.
        if (!declared && type === 'Float' && slotBound(this, 'ValueInt', this.ValueInt)
          && !slotBound(this, 'ValueFloat', this.ValueFloat)) type = 'Int';
        if (!type) {
          const bound = VALUE_SLOTS.filter(field => slotBound(this, field, this[field]));
          if (bound.length !== 1) {
            this.problem(MU_DATA_WRITER_PROBLEM_CODES.ambiguous, 'Bind exactly one value signal for an unknown target type.');
            return;
          }
          type = bound[0] === 'ValueText' ? this.TextAs : bound[0] === 'ValueInt' ? 'Int' : bound[0] === 'ValueFloat' ? 'Float' : 'Bool';
        }
        const field = type === 'Text' || type === 'Json' ? 'ValueText' : type === 'Int' ? 'ValueInt' : type === 'Float' ? 'ValueFloat' : 'ValueBool';
        value = this.runtime!.host.read(this, field, this[field]);
        if (value === undefined) {
          this.problem(MU_DATA_WRITER_PROBLEM_CODES.signal, 'Bind the Value slot matching the target MUData field type.');
          return;
        }
        if (type === 'Text' && typeof value === 'string' && value.length > MU_DATA_MAX_TEXT_LENGTH) {
          const clamped = clampText(value, MU_DATA_MAX_TEXT_LENGTH);
          value = clamped.value;
          textTruncated = clamped.truncated;
        }
        if (type === 'Json') {
          if (typeof value !== 'string') {
            this.problem(MU_DATA_TYPE_MISMATCH, 'ValueText must carry JSON text.'); return;
          }
          const limit = muDataSignalTextLimit(this.context!.signalStore, this.ValueText,
            this.runtime!.handle.textLimit?.(this, 'ValueText', this.context!.signalStore));
          if (value.length >= limit) {
            this.problem(MU_DATA_WRITER_PROBLEM_CODES.subtreeTooLong,
              `JSON must be shorter than the ValueText signal limit (${limit} UTF-16 units).`); return;
          }
          value = parseConstant(value, 'Json');
          if (value === undefined) {
            this.problem(MU_DATA_WRITER_PROBLEM_CODES.json, 'ValueText must contain valid JSON.'); return;
          }
        } else if (!isMUDataValue(type, value)) {
          this.problem(MU_DATA_TYPE_MISMATCH, `The Value slot must match target type ${type}.`); return;
        }
        break;
      }
      case 'Counter':
      case 'Pattern':
        if (this.Source === 'Counter' && (type === 'Bool' || type === 'Json')) {
          this.problem(MU_DATA_TYPE_MISMATCH, `Counter cannot write a ${type} target.`); return;
        }
        if (!Number.isInteger(this.counter) || this.counter < 0 || !Number.isInteger(this.CounterStart) || this.CounterStart < 0) {
          this.problem(MU_DATA_WRITER_PROBLEM_CODES.counter, 'CounterStart and the current counter must be non-negative integers.');
          return;
        }
        if (this.Source === 'Counter') value = type === 'Text' ? String(this.counter) : this.counter;
        else {
          if (this.patternText !== this.Pattern) {
            this.patternText = this.Pattern;
            this.patternParts = this.Pattern.split('{counter}');
          }
          if (this.patternParts.length < 2) {
            this.problem(MU_DATA_WRITER_PROBLEM_CODES.pattern, 'Pattern must contain {counter}.');
            return;
          }
          // Only the resulting string is allocated on a write, never on an idle tick.
          value = this.patternParts.join(String(this.counter));
        }
        break;
      case 'SimTime':
        value = this.runtime!.host.now() ?? this.runtime!.simTime;
        if (value === undefined || !Number.isFinite(value)) {
          this.problem(MU_DATA_WRITER_PROBLEM_CODES.source, 'SimTime requires the engine simulation clock.'); return;
        }
        break;
      default:
        this.problem(MU_DATA_WRITER_PROBLEM_CODES.source, 'Select Constant, Signal, Counter, Pattern or SimTime.');
        return;
    }
    if (type === 'Json') {
      const json = canonicalMuDataText(value, this.fieldPath.length);
      if (!json.ok) { this.problem(json.code, json.reason); return; }
    }
    if (!store.set(mu.id, this.fieldPath, value, this.writerName, mu.generation)) return;
    if (this.Source === 'Counter' || this.Source === 'Pattern') this.counter++;
    this.clearProblems();
    if (textTruncated) {
      this.problem(MU_DATA_WRITER_PROBLEM_CODES.textTruncated, `ValueText was truncated to at most ${MU_DATA_MAX_TEXT_LENGTH} UTF-16 units for MUData field "${this.Field}".`);
    }
    const now = this.runtime!.host.now();
    this.writtenDue = now === undefined ? null : now + 1 / 60;
    this.publishWritten(true);
    if (this.writtenDue !== null) this.runtime!.host.scheduleDue(this, this.writtenDue);
  }

  private publishWritten(value: boolean): void {
    this.written = value;
    if (!value) this.writtenDue = null;
    slotWrite(this, 'Written', this.Written, value, this.signalWriter);
  }

  captureStationState(): MUDataWriterStationState {
    return {
      counter: this.counter, counterStart: this.counterStart, written: this.written,
      writtenDue: this.writtenDue, triggerLevel: this.triggerLevel,
    };
  }

  restoreStationState(state: MUDataWriterStationState): void {
    this.counter = state.counter;
    this.counterStart = state.counterStart;
    this.written = state.written;
    this.writtenDue = state.writtenDue;
    this.triggerLevel = state.triggerLevel;
    const entry = slotFeedbackState(this)?.get('Written');
    if (entry?.access === 'feedback') entry.value = state.written;
    this.clearProblems();
  }

  private problem(code: string, detail: string): void {
    if (this.problems.has(code)) return;
    const id = `${code}:MUDataWriter:${this.node.uuid}`;
    this.problems.set(code, id);
    reportProblem({ id, code, severity: 'warning', title: `MUDataWriter: ${this.node.name}`, detail });
  }

  private clearProblems(): void {
    if (!this.problems.size) return;
    for (const id of this.problems.values()) clearProblem(id);
    this.problems.clear();
  }

  /** Release model subscriptions while keeping the component and direct slots. */
  suspend(): void {
    this.sensor?.removeMuEnterListener(this.onEnter);
    this.sensor = null;
    if (typeof this.wiredTrigger === 'string' && this.wiredTrigger) this.offTrigger?.();
    else if (this.offTrigger) {
      // Re-declaration unregisters replay but preserves direct values and bindings.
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
    this.sensor = null;
    this.offTrigger?.(); this.offTrigger = null;
    this.publishWritten(false);
    slotUndeclare(this);
    this.runtime?.remove(this); this.runtime = null;
    continuousStationHost.unregister(this);
    this.context = null; this.signalWriter = null;
    this.clearProblems();
  }
}

registerComponent({
  type: 'MUDataWriter', schema: RVMUDataWriter.schema,
  capabilities: { authorable: true, pick: 'none', ui: { category: 'material-flow', badge: '#66bb6a' } },
  create: node => new RVMUDataWriter(node),
  beforeSchema: (instance, _extras, key) => {
    (instance as RVMUDataWriter).extrasKey = key ?? 'MUDataWriter';
  },
});
