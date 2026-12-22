// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * MechanismLiveForcesPlugin — the rolling "Axis forces" record behind the
 * Private Axis Forces window (plan-2281, plan-2282).
 *
 * ── What it does, and what it deliberately does not ────────────────────────
 * The mechanism (private) evaluates the live axis forces on its own
 * `ForceSampleRate` and writes every signal itself, through the owning
 * component (signals rule 6, plan-2281 R1-2). This plugin only READS the
 * public bridge snapshot (tier-boundary 5) and keeps the last `ForceWindow`
 * seconds per joint in ring buffers for the panel. It computes no force and
 * writes no signal.
 *
 * ── Cheap when off ─────────────────────────────────────────────────────────
 * Thomas: no button and no work unless a loaded mechanism has LiveForces on.
 * The plugin asks the bridge which mechanisms are live twice per second of
 * simulation; while that list is empty a fixed step costs one addition and one
 * comparison. The window's toolbar button renders null on an empty list.
 *
 * ── No UI of its own (plan-2282) ───────────────────────────────────────────
 * The plugin carries no slots: the window and its toolbar button are Private
 * (`kinematic-mechanism/force-view/`), registered by the same feature body, and
 * read this store by id (`LIVE_FORCES_PLUGIN_ID`) through the structural
 * `LiveForcesStoreLike` — never by class (plugins rule 2).
 *
 * ── Lifecycle (plugins rule 4) ─────────────────────────────────────────────
 * Model clear and deactivation drop every buffer and the live list, which
 * hides the button; the window closes itself when the list goes empty.
 * Loaded lazily with the `mechanism-live-forces` feature on the
 * `component:KinematicMechanism` trigger (plugins rule 9), no bake claims.
 */

import type { RVViewerPlugin } from '../core/rv-plugin';
import type { RVViewer } from '../core/rv-viewer';
import type { PluginContext } from '../core/rv-plugin-context';
import { getMechanismUiBridge, type MechanismUiBridge } from '../core/engine/rv-kinematic-registry';
import {
  LIVE_FORCES_PLUGIN_ID,
  type LiveForceMechanismView,
  type LiveForceSeriesView,
  type LiveForcesStoreLike,
  type MechanismLiveForcesSnapshot,
} from '../core/engine/rv-live-forces-types';

export { LIVE_FORCES_PLUGIN_ID };

/** Seconds of simulation between two "which mechanisms are live?" questions. */
export const LIVE_LIST_POLL_S = 0.5;

/** Ring buffer of numbers with a fixed capacity; NaN marks an invalid sample. */
export class NumberRing {
  readonly capacity: number;
  private readonly _buf: Float64Array;
  private _head = 0;
  private _count = 0;

  constructor(capacity: number) {
    this.capacity = Math.max(2, Math.floor(capacity));
    this._buf = new Float64Array(this.capacity);
  }

  get count(): number { return this._count; }

  push(v: number): void {
    this._buf[this._head] = v;
    this._head = (this._head + 1) % this.capacity;
    if (this._count < this.capacity) this._count++;
  }

  /** Oldest → newest. */
  toArray(): number[] {
    const out = new Array<number>(this._count);
    const start = (this._head - this._count + this.capacity) % this.capacity;
    for (let i = 0; i < this._count; i++) out[i] = this._buf[(start + i) % this.capacity];
    return out;
  }

  clear(): void { this._head = 0; this._count = 0; }
}

/** Window figures of one series. */
export interface WindowMetrics {
  /** Newest valid value, or null. */
  current: number | null;
  /** max |v| over the window, or null without a valid sample. */
  peak: number | null;
  /** sqrt(mean v²) over the valid samples of the window, or null. */
  rms: number | null;
}

/** Current / peak / RMS over a ring (invalid samples skipped). */
export function windowMetrics(values: readonly number[]): WindowMetrics {
  let current: number | null = null;
  let peak = 0;
  let sumSq = 0;
  let n = 0;
  for (let i = 0; i < values.length; i++) {
    const v = values[i];
    if (!Number.isFinite(v)) continue;
    current = v;
    const a = Math.abs(v);
    if (a > peak) peak = a;
    sumSq += v * v;
    n++;
  }
  return n === 0 ? { current: null, peak: null, rms: null } : { current, peak, rms: Math.sqrt(sumSq / n) };
}

/** Buffers of one mechanism: a shared time ring plus one force (and motor) ring per joint. */
class MechanismRecord {
  readonly capacity: number;
  readonly time: NumberRing;
  readonly force = new Map<string, NumberRing>();
  readonly motor = new Map<string, NumberRing>();
  lastSeq = 0;
  snapshot: MechanismLiveForcesSnapshot | null = null;

  constructor(readonly windowS: number, readonly rateHz: number) {
    // EXACTLY the last window: window × rate samples (plan-2281 F6).
    this.capacity = Math.max(2, Math.round(windowS * rateHz));
    this.time = new NumberRing(this.capacity);
  }

  ring(map: Map<string, NumberRing>, key: string): NumberRing {
    let r = map.get(key);
    if (!r) {
      r = new NumberRing(this.capacity);
      // A joint that appears late is padded so every ring stays index-aligned with `time`.
      for (let i = 0; i < this.time.count; i++) r.push(Number.NaN);
      map.set(key, r);
    }
    return r;
  }
}

/**
 * The live-force buffers, free of any viewer: fed with bridge snapshots, read by
 * the panel. Testable with hand-written snapshots.
 */
export class LiveForceRecorder {
  private readonly _records = new Map<string, MechanismRecord>();

  get size(): number { return this._records.size; }

  /** Store one snapshot; a repeated `sampleSeq` is ignored. Returns true when a sample was added. */
  push(s: MechanismLiveForcesSnapshot): boolean {
    let rec = this._records.get(s.mechanismPath);
    if (!rec || rec.windowS !== s.windowS || rec.rateHz !== s.sampleRateHz) {
      // A changed window or rate re-sizes the buffers — the old samples have another raster.
      rec = new MechanismRecord(s.windowS, s.sampleRateHz);
      this._records.set(s.mechanismPath, rec);
    }
    rec.snapshot = s;
    if (s.sampleSeq === 0 || s.sampleSeq === rec.lastSeq) return false;
    rec.lastSeq = s.sampleSeq;
    const seenForce = new Set<string>();
    const seenMotor = new Set<string>();
    for (const j of s.joints) {
      const key = `${j.jointPath}|${j.componentType}`;
      seenForce.add(key);
      rec.ring(rec.force, key).push(j.valid ? j.value : Number.NaN);
      if (j.motorTorque !== null) {
        seenMotor.add(key);
        rec.ring(rec.motor, key).push(j.motorValid ? j.motorTorque : Number.NaN);
      }
    }
    // Keep vanished series index-aligned with `time` (they fade out of the window).
    for (const [key, r] of rec.force) if (!seenForce.has(key)) r.push(Number.NaN);
    for (const [key, r] of rec.motor) if (!seenMotor.has(key)) r.push(Number.NaN);
    // Time last: a ring created in this sample was padded to the PREVIOUS count.
    rec.time.push(s.timeS);
    return true;
  }

  /** Drop mechanisms that are no longer live. */
  retain(paths: ReadonlySet<string>): void {
    for (const key of [...this._records.keys()]) if (!paths.has(key)) this._records.delete(key);
  }

  clear(): void { this._records.clear(); }

  /** Plain views for the window (built on demand, only when the sample version changed). */
  views(): LiveForceMechanismView[] {
    const out: LiveForceMechanismView[] = [];
    for (const [path, rec] of this._records) {
      const s = rec.snapshot;
      if (!s) continue;
      const time = rec.time.toArray();
      const series: LiveForceSeriesView[] = s.joints.map((j) => {
        const key = `${j.jointPath}|${j.componentType}`;
        const force = rec.force.get(key)?.toArray() ?? [];
        const motor = j.motorTorque !== null ? rec.motor.get(key)?.toArray() ?? [] : null;
        return {
          key, jointPath: j.jointPath, name: j.name, unit: j.unit, linkPath: j.linkPath ?? null,
          force, forceMetrics: windowMetrics(force),
          motor, motorMetrics: motor ? windowMetrics(motor) : null,
          ratedTorque: j.ratedTorque, peakTorque: j.peakTorque,
          motorVerified: j.motorVerified, dataSource: j.dataSource,
        };
      });
      out.push({ path, snapshot: s, time, capacity: rec.capacity, series });
    }
    return out;
  }

  /** Ring capacity of one mechanism (tests). */
  capacityOf(path: string): number | null { return this._records.get(path)?.capacity ?? null; }
  /** Raw time ring (tests). */
  timesOf(path: string): number[] { return this._records.get(path)?.time.toArray() ?? []; }
}

/** Seams for tests. */
export interface MechanismLiveForcesPluginOptions {
  /** Bridge lookup — production: the public registry slot. */
  getBridge?: () => MechanismUiBridge | null;
}

export class MechanismLiveForcesPlugin implements RVViewerPlugin, LiveForcesStoreLike {
  readonly id = LIVE_FORCES_PLUGIN_ID;
  /** Runs in every mode: the live forces are an HMI view as much as an editor one. */
  readonly core = true;
  readonly recorder = new LiveForceRecorder();

  private readonly _getBridge: () => MechanismUiBridge | null;
  private _paths: string[] = [];
  private _pathSet = new Set<string>();
  private readonly _rates = new Map<string, number>();
  private _listAccum = LIVE_LIST_POLL_S; // ask on the very first step
  private _sampleAccum = 0;
  /** Bumped with every stored sample — the panel polls it (≤ 4×/s), no per-sample notify. */
  private _sampleVersion = 0;
  /** Bumped when the live list changes — the icon subscribes to this. */
  private _listVersion = 0;
  private _views: LiveForceMechanismView[] = [];
  private _viewsVersion = -1;
  private readonly _listeners = new Set<() => void>();

  constructor(opts: MechanismLiveForcesPluginOptions = {}) {
    this._getBridge = opts.getBridge ?? getMechanismUiBridge;
  }

  // ── Plugin lifecycle ──

  init(_viewer: RVViewer, _context?: PluginContext): void {
    // Nothing to capture: the plugin reads the public bridge slot and its own
    // lifecycle hooks only (plugins rule 1 — no viewer pointer is kept).
  }

  onFixedUpdatePost(dt: number): void {
    this._listAccum += dt;
    if (this._listAccum >= LIVE_LIST_POLL_S) {
      this._listAccum = 0;
      this._refreshList();
    }
    if (this._paths.length === 0) return;
    const bridge = this._getBridge();
    if (!bridge?.liveForcesSnapshot) return;
    // Read at twice the fastest sample rate seen: a mechanism samples on its own
    // clock, and reading at exactly its rate with a phase offset could skip one.
    this._sampleAccum += dt;
    const rate = this._fastestRate();
    if (this._sampleAccum < 1 / (2 * rate)) return;
    this._sampleAccum = 0;
    let added = false;
    for (const path of this._paths) {
      const snap = bridge.liveForcesSnapshot(path);
      if (snap && this.recorder.push(snap)) added = true;
    }
    if (added) this._sampleVersion++;
  }

  onModelCleared(): void { this._releaseAll(); }

  /** Feature matrix OFF / feature deactivation: release everything (plugins rule 4). */
  onDeactivate(): void { this._releaseAll(); }

  onActivate(): void { this._listAccum = LIVE_LIST_POLL_S; }

  dispose(): void {
    this._releaseAll();
    this._listeners.clear();
  }

  // ── LiveForcesStoreLike (React) ──

  subscribe = (cb: () => void): (() => void) => {
    this._listeners.add(cb);
    return () => { this._listeners.delete(cb); };
  };

  /** Changes when the set of live mechanisms changes (icon visibility). */
  getListVersion = (): number => this._listVersion;

  /** Changes with every stored sample (the panel polls it). */
  get sampleVersion(): number { return this._sampleVersion; }

  /** Paths of the mechanisms with LiveForces on — empty = no icon. */
  get livePaths(): readonly string[] { return this._paths; }

  views(): LiveForceMechanismView[] {
    const v = this._sampleVersion * 1_000_003 + this._listVersion;
    if (this._viewsVersion !== v) {
      this._views = this.recorder.views();
      this._viewsVersion = v;
    }
    return this._views;
  }

  // ── internals ──

  private _fastestRate(): number {
    let rate = 0;
    for (const path of this._paths) {
      const r = this._rates.get(path);
      if (r && r > rate) rate = r;
    }
    return rate > 0 ? rate : 20;
  }

  private _refreshList(): void {
    const bridge = this._getBridge();
    const paths = bridge?.listLiveForceMechanisms?.() ?? [];
    const same = paths.length === this._paths.length && paths.every((p) => this._pathSet.has(p));
    if (same) {
      this._updateRates(bridge);
      return;
    }
    this._paths = paths;
    this._pathSet = new Set(paths);
    this.recorder.retain(this._pathSet);
    for (const key of [...this._rates.keys()]) if (!this._pathSet.has(key)) this._rates.delete(key);
    this._updateRates(bridge);
    this._notifyList();
  }

  private _updateRates(bridge: MechanismUiBridge | null): void {
    if (!bridge?.liveForcesSnapshot) return;
    for (const path of this._paths) {
      const s = bridge.liveForcesSnapshot(path);
      if (s) {
        this._rates.set(path, s.sampleRateHz);
        if (this.recorder.push(s)) this._sampleVersion++;
      }
    }
  }

  private _releaseAll(): void {
    const had = this._paths.length > 0 || this.recorder.size > 0;
    this._paths = [];
    this._pathSet = new Set();
    this._rates.clear();
    this.recorder.clear();
    this._sampleAccum = 0;
    this._listAccum = LIVE_LIST_POLL_S;
    if (had) {
      this._sampleVersion++;
      this._notifyList();
    }
  }

  private _notifyList(): void {
    this._listVersion++;
    for (const cb of [...this._listeners]) cb();
  }
}
