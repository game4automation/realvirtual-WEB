// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { SignalValue } from '../../interfaces/base-industrial-interface';
import { debugVerbose } from './rv-debug';

/**
 * rv-signal-trace — a short-lived signal trace in the browser tab (plan-2337,
 * gate decision G4): record the value changes of a few signals, then compare
 * two recordings ("internal PLC run" vs "external PLC run").
 *
 * Deliberately NOT the historian (`historian-store.ts`): that needs CONNECT and
 * a historian configuration and persists; a trace is a diagnosis that lives in
 * the tab and dies with the model. Nothing here is stored or sent anywhere.
 *
 * Recording is edge driven, exactly like the store: one event per value
 * change (`SignalStore.subscribe`), with simulation and wall-clock time. The
 * START value of every signal is captured too and is part of the comparison —
 * two signals that never change but hold different values ARE different.
 *
 * Limits: at most {@link TRACE_MAX_SIGNALS} signals, {@link TRACE_MAX_SEC}
 * seconds and {@link TRACE_MAX_EVENTS} events per recording (a recording that
 * hits one stops itself with `truncated`), at most {@link TRACE_MAX_RECORDINGS}
 * recordings (the oldest is dropped). A model change drops all of them.
 *
 * plan-2467 (AI debugging over MCP): a signal may also be a `*` pattern
 * (at most {@link TRACE_MAX_PATTERN_MATCHES} matches each); every change is
 * also kept as a readable ENTRY — old and new value, the writer's source,
 * simulation and wall time — in a ring of {@link TRACE_LOG_MAX} entries per
 * recording (the oldest go, `dropped` counts them), read with
 * {@link SignalTraceBook.result}, and mirrored into the rv-debug log at level
 * `trace`, category `signal` — only the traced signals, never the whole store.
 * Source attribution asks the store for the writer of the change being
 * notified ({@link TraceStore.changeWriter}); the store pays for that only
 * while a recording runs.
 */

export const TRACE_MAX_SIGNALS = 64;
export const TRACE_MAX_SEC = 600;
export const TRACE_MAX_EVENTS = 200_000;
export const TRACE_MAX_RECORDINGS = 4;
export const TRACE_DEFAULT_TOLERANCE = 1e-3;
/** A `*` pattern that matches more signals than this is refused (plan-2467). */
export const TRACE_MAX_PATTERN_MATCHES = 20;
/** Readable entries kept per recording; older ones are dropped and counted. */
export const TRACE_LOG_MAX = 2000;
/** Default and maximum `limit` of {@link SignalTraceBook.result}. */
export const TRACE_RESULT_DEFAULT_LIMIT = 200;

/** Where a change came from, derived from the writer identity the store knows at write time. */
export type TraceSource =
  | 'simulation' | 'plc-connect' | 'forced' | 'fault' | 'ui' | 'script' | 'mcp' | 'replay' | 'unknown';

/** The writer identity slice the store reports for the change being notified. */
export interface TraceWriter {
  readonly writerId: string;
  readonly writerKind: string;
}

/** Maps a writer identity to a {@link TraceSource}. */
export function traceSourceOf(writer: TraceWriter | null | undefined): TraceSource {
  if (!writer || writer.writerId === 'unknown') return 'unknown';
  if (writer.writerId === 'hmi:force') return 'forced';
  if (writer.writerId.startsWith('scenario:')) return 'fault';
  switch (writer.writerKind) {
    case 'interface': case 'remote': return 'plc-connect';
    case 'behavior': case 'component': return 'simulation';
    case 'hmi': case 'debug': return 'ui';
    case 'plugin': case 'sdk': return 'script';
    case 'mcp': return 'mcp';
    case 'replay': return 'replay';
    default: return 'unknown';
  }
}

/** One readable change of a traced signal (plan-2467). */
export interface TraceEntry {
  /** Monotonic per book — pass the last one as `since` to read only newer entries. */
  seq: number;
  signal: string;
  old: SignalValue;
  value: SignalValue;
  source: TraceSource;
  /** The writer id behind `source` (absent when unknown). */
  writer?: string;
  /** Simulation time in seconds. */
  sim: number;
  /** Wall-clock time, ms since the recording started. */
  wall: number;
}

export interface TraceResultQuery {
  /** Trace id; default: the running recording, else the newest one. */
  id?: string;
  /** Only entries with a `seq` greater than this. */
  since?: number;
  /** Newest N entries after filtering (default {@link TRACE_RESULT_DEFAULT_LIMIT}, max {@link TRACE_LOG_MAX}). */
  limit?: number;
  /** Only this signal. */
  signal?: string;
}

export interface TraceResult {
  trace: TraceSummary;
  entries: TraceEntry[];
  /** Entries that matched the filters before `limit` cut them. */
  matched: number;
  /** `seq` of the newest entry returned (pass as `since` next time), or `since` unchanged. */
  nextSince: number;
}

/** One sample: a value with the simulation and wall-clock time it was seen at. */
export interface TraceSample {
  value: SignalValue;
  /** Simulation time in seconds. */
  sim: number;
  /** Wall-clock time, ms since the recording started. */
  wall: number;
}

export type TraceState = 'recording' | 'stopped';
export type TraceTruncation = 'max-events' | 'max-sec';

export interface TraceSummary {
  id: string;
  state: TraceState;
  signals: string[];
  maxSec: number;
  events: number;
  /** Wall-clock duration so far / until stop, seconds. */
  durationSec: number;
  truncated?: TraceTruncation;
  /** Signals the model does not carry (recorded as absent, never compared). */
  missing?: string[];
  /** Seconds until the recording stops itself (only while recording). */
  remainingSec?: number;
  /** Readable entries kept (≤ {@link TRACE_LOG_MAX}). */
  entries: number;
  /** Entries dropped from the front of the ring. */
  dropped: number;
}

/** The store slice a trace needs. */
export interface TraceStore {
  get(name: string): SignalValue | undefined;
  subscribe(name: string, cb: (value: SignalValue) => void): () => void;
  /** Every signal by name — needed for `*` patterns only. */
  getAll?(): ReadonlyMap<string, SignalValue>;
  /** Counts a consumer of {@link changeWriter} (true) or releases it (false). */
  attributeChanges?(on: boolean): void;
  /** The writer of the change being notified right now. */
  changeWriter?(): TraceWriter | null;
}

export interface TraceHost {
  readonly signalStore?: TraceStore | null;
  readonly simTime?: number;
  on?(event: string, cb: () => void): (() => void) | void;
}

interface Recording {
  id: string;
  signals: string[];
  missing: string[];
  maxSec: number;
  startWall: number;
  stopWall: number | null;
  initial: Map<string, TraceSample>;
  changes: Map<string, TraceSample[]>;
  events: number;
  truncated?: TraceTruncation;
  offs: (() => void)[];
  timer: ReturnType<typeof setTimeout> | null;
  /** Readable entries, oldest first, at most {@link TRACE_LOG_MAX}. */
  log: TraceEntry[];
  dropped: number;
  /** The store whose change attribution this recording holds (released on finish). */
  attributed: TraceStore | null;
}

const escapeRe = (s: string) => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&');

/**
 * Expands the requested names: a name without `*` stays as it is, a `*` pattern
 * becomes the matching signal names (sorted). Throws when a pattern matches more
 * than {@link TRACE_MAX_PATTERN_MATCHES}; a pattern matching nothing is returned
 * in `missing`.
 */
export function expandTracePatterns(requested: readonly string[], store: TraceStore): { names: string[]; missing: string[] } {
  const names: string[] = [];
  const missing: string[] = [];
  let all: string[] | null = null;
  for (const raw of requested) {
    if (!raw.includes('*')) { names.push(raw); continue; }
    all ??= [...(store.getAll?.().keys() ?? [])].sort();
    const re = new RegExp(`^${raw.split('*').map(escapeRe).join('.*')}$`);
    const hits = all.filter((n) => re.test(n));
    if (hits.length > TRACE_MAX_PATTERN_MATCHES) {
      throw new Error(`Pattern "${raw}" matches ${hits.length} signals; at most ${TRACE_MAX_PATTERN_MATCHES} per pattern — narrow it.`);
    }
    if (hits.length === 0) missing.push(raw);
    names.push(...hits);
  }
  return { names: [...new Set(names)], missing };
}

export interface TraceDifference {
  signal: string;
  /** Index into the value sequence (0 = start value, n = n-th change). */
  index: number;
  a: TraceSample | null;
  b: TraceSample | null;
}

export interface TraceCompareResult {
  a: string;
  b: string;
  tolerance: number;
  /** Signals with the same value sequence. */
  equal: string[];
  /** First differing index per signal. */
  differences: TraceDifference[];
  /** Signals only one recording traced. */
  onlyInA: string[];
  onlyInB: string[];
  /**
   * Info, never a difference: per signal with an equal sequence, the largest
   * shift between the two recordings' change times (simulation seconds,
   * measured from each recording's start).
   */
  timing: { signal: string; maxShiftSec: number }[];
}

let nextId = 0;

function sameValue(x: SignalValue, y: SignalValue, tol: number): boolean {
  if (typeof x !== 'number' || typeof y !== 'number') return x === y;
  return Math.abs(x - y) <= tol;
}

/** One viewer's recordings. Created on first use by {@link traceBookFor}. */
export class SignalTraceBook {
  private readonly recordings: Recording[] = [];
  private readonly offModel: (() => void)[] = [];
  private readonly listeners = new Set<() => void>();
  private seq = 0;
  private _version = 0;

  /** Bumped on every start, stop and drop — a stable snapshot for `useSyncExternalStore`. */
  get version(): number { return this._version; }

  constructor(private readonly host: TraceHost) {
    const on = host.on;
    if (typeof on === 'function') {
      for (const event of ['model-cleared', 'model-loaded']) {
        const off = on.call(host, event, () => this.discardAll());
        if (typeof off === 'function') this.offModel.push(off);
      }
    }
  }

  private simTime(): number {
    const t = this.host.simTime;
    return typeof t === 'number' && Number.isFinite(t) ? t : 0;
  }

  /** Starts a recording. Throws an Error with the reason when the arguments are out of range. */
  start(signals: readonly string[], maxSec: number): TraceSummary {
    const store = this.host.signalStore;
    if (!store) throw new Error('No signal store — load a model first.');
    const requested = [...new Set(signals.map((s) => String(s).trim()).filter(Boolean))];
    if (requested.length === 0) throw new Error('signals must name at least one signal.');
    if (!Number.isFinite(maxSec) || maxSec <= 0 || maxSec > TRACE_MAX_SEC) throw new Error(`maxSec must be greater than 0 and at most ${TRACE_MAX_SEC}.`);
    const { names, missing } = expandTracePatterns(requested, store);
    if (names.length > TRACE_MAX_SIGNALS) throw new Error(`At most ${TRACE_MAX_SIGNALS} signals per trace (got ${names.length}).`);
    while (this.recordings.length >= TRACE_MAX_RECORDINGS) this.drop(this.recordings[0]);
    const rec: Recording = {
      id: `trace-${++nextId}`, signals: [], missing: [...missing], maxSec, startWall: Date.now(), stopWall: null,
      initial: new Map(), changes: new Map(), events: 0, offs: [], timer: null, log: [], dropped: 0, attributed: null,
    };
    if (store.attributeChanges) { store.attributeChanges(true); rec.attributed = store; }
    const sim0 = this.simTime();
    for (const name of names) {
      const v = store.get(name);
      if (v === undefined) { rec.missing.push(name); continue; }
      rec.signals.push(name);
      rec.initial.set(name, { value: v, sim: sim0, wall: 0 });
      const list: TraceSample[] = [];
      rec.changes.set(name, list);
      // The last recorded value: a notification that repeats it (e.g.
      // `SignalStore.redispatch()` after a reset) is not a value change — it is
      // neither recorded nor counted against the event limit.
      let last: SignalValue = v;
      rec.offs.push(store.subscribe(name, (value) => {
        if (rec.stopWall !== null) return;
        if (Object.is(value, last)) return;
        const old = last;
        last = value;
        const sim = this.simTime();
        const wall = Date.now() - rec.startWall;
        list.push({ value, sim, wall });
        this.record(rec, name, old, value, store.changeWriter?.() ?? null, sim, wall);
        if (++rec.events >= TRACE_MAX_EVENTS) this.finish(rec, 'max-events');
      }));
    }
    rec.timer = setTimeout(() => this.finish(rec, 'max-sec'), maxSec * 1000);
    this.recordings.push(rec);
    this.emit();
    return this.summary(rec);
  }

  /** Stops every running recording; returns their summaries. */
  stopAll(): TraceSummary[] {
    const running = this.recordings.filter((r) => r.stopWall === null);
    for (const rec of running) this.finish(rec);
    return running.map((r) => this.summary(r));
  }

  /** The running recordings (for the HMI indicator). */
  active(): TraceSummary[] {
    return this.recordings.filter((r) => r.stopWall === null).map((r) => this.summary(r));
  }

  /** Called on every start, stop and drop. */
  subscribe(cb: () => void): () => void {
    this.listeners.add(cb);
    return () => { this.listeners.delete(cb); };
  }

  /**
   * The readable entries of one recording (plan-2467). Null when there is no
   * such recording (or none at all when `id` is omitted).
   */
  result(query: TraceResultQuery = {}): TraceResult | null {
    const rec = query.id !== undefined
      ? this.find(query.id)
      : (this.recordings.filter((r) => r.stopWall === null).at(-1) ?? this.recordings.at(-1));
    if (!rec) return null;
    const since = query.since ?? -1;
    const limit = Math.min(TRACE_LOG_MAX, Math.max(1, Math.floor(query.limit ?? TRACE_RESULT_DEFAULT_LIMIT)));
    const matching = rec.log.filter((e) => e.seq > since && (query.signal === undefined || e.signal === query.signal));
    const entries = matching.slice(-limit);
    return {
      trace: this.summary(rec),
      entries,
      matched: matching.length,
      nextSince: entries.length ? entries[entries.length - 1].seq : (query.since ?? 0),
    };
  }

  private record(rec: Recording, signal: string, old: SignalValue, value: SignalValue, writer: TraceWriter | null, sim: number, wall: number): void {
    const source = traceSourceOf(writer);
    const entry: TraceEntry = { seq: ++this.seq, signal, old, value, source, sim, wall };
    if (writer && writer.writerId !== 'unknown') entry.writer = writer.writerId;
    if (rec.log.length >= TRACE_LOG_MAX) { rec.log.shift(); rec.dropped++; }
    rec.log.push(entry);
    // Only traced signals reach the shared log — no store-wide flood (the per-category gate of the signal log stays).
    debugVerbose('signal', `trace "${signal}" ${String(old)} -> ${String(value)} (${source})`, entry);
  }

  private emit(): void {
    this._version++;
    for (const cb of [...this.listeners]) { try { cb(); } catch { /* a listener must not break the trace */ } }
  }

  /** Stops a recording (idempotent). Null when the id is unknown. */
  stop(id: string): TraceSummary | null {
    const rec = this.find(id);
    if (!rec) return null;
    this.finish(rec);
    return this.summary(rec);
  }

  list(): TraceSummary[] {
    return this.recordings.map((r) => this.summary(r));
  }

  /** The value sequence of one signal: start value, then every change. */
  samples(id: string, signal: string): TraceSample[] | null {
    const rec = this.find(id);
    const first = rec?.initial.get(signal);
    if (!rec || !first) return null;
    return [first, ...(rec.changes.get(signal) ?? [])];
  }

  /**
   * Compares the value SEQUENCES of two recordings, signal by signal —
   * time-independent, floats within `tol`. A run that does the same thing
   * later or slower is equal; its shift is reported as timing info only.
   */
  compare(a: string, b: string, tol = TRACE_DEFAULT_TOLERANCE): TraceCompareResult | null {
    const ra = this.find(a);
    const rb = this.find(b);
    if (!ra || !rb) return null;
    const out: TraceCompareResult = { a, b, tolerance: tol, equal: [], differences: [], onlyInA: [], onlyInB: [], timing: [] };
    for (const s of ra.signals) if (!rb.initial.has(s)) out.onlyInA.push(s);
    for (const s of rb.signals) if (!ra.initial.has(s)) out.onlyInB.push(s);
    for (const signal of ra.signals) {
      if (!rb.initial.has(signal)) continue;
      const sa = this.samples(a, signal)!;
      const sb = this.samples(b, signal)!;
      const n = Math.max(sa.length, sb.length);
      let diff = -1;
      for (let i = 0; i < n; i++) {
        const x = sa[i];
        const y = sb[i];
        if (!x || !y || !sameValue(x.value, y.value, tol)) { diff = i; break; }
      }
      if (diff >= 0) {
        out.differences.push({ signal, index: diff, a: sa[diff] ?? null, b: sb[diff] ?? null });
        continue;
      }
      out.equal.push(signal);
      let shift = 0;
      for (let i = 1; i < sa.length; i++) {
        shift = Math.max(shift, Math.abs((sa[i].sim - sa[0].sim) - (sb[i].sim - sb[0].sim)));
      }
      if (shift > 0) out.timing.push({ signal, maxShiftSec: +shift.toFixed(6) });
    }
    return out;
  }

  /** Drops every recording (model change). */
  discardAll(): void {
    for (const rec of [...this.recordings]) this.drop(rec);
  }

  dispose(): void {
    this.discardAll();
    for (const off of this.offModel) { try { off(); } catch { /* gone */ } }
    this.offModel.length = 0;
  }

  private find(id: string): Recording | undefined {
    return this.recordings.find((r) => r.id === id);
  }

  private finish(rec: Recording, truncated?: TraceTruncation): void {
    if (rec.stopWall !== null) return;
    rec.stopWall = Date.now();
    if (truncated) rec.truncated = truncated;
    if (rec.timer) clearTimeout(rec.timer);
    rec.timer = null;
    for (const off of rec.offs) { try { off(); } catch { /* gone */ } }
    rec.offs = [];
    rec.attributed?.attributeChanges?.(false);
    rec.attributed = null;
    this.emit();
  }

  private drop(rec: Recording): void {
    this.finish(rec);
    const i = this.recordings.indexOf(rec);
    if (i >= 0) { this.recordings.splice(i, 1); this.emit(); }
  }

  private summary(rec: Recording): TraceSummary {
    const end = rec.stopWall ?? Date.now();
    return {
      id: rec.id,
      state: rec.stopWall === null ? 'recording' : 'stopped',
      signals: [...rec.signals],
      maxSec: rec.maxSec,
      events: rec.events,
      durationSec: +((end - rec.startWall) / 1000).toFixed(3),
      ...(rec.stopWall === null ? { remainingSec: Math.max(0, Math.ceil((rec.startWall + rec.maxSec * 1000 - end) / 1000)) } : {}),
      entries: rec.log.length,
      dropped: rec.dropped,
      ...(rec.truncated ? { truncated: rec.truncated } : {}),
      ...(rec.missing.length ? { missing: [...rec.missing] } : {}),
    };
  }
}

const books = new WeakMap<object, SignalTraceBook>();

/** The trace book of a viewer (one per viewer, created on first use). */
export function traceBookFor(host: TraceHost): SignalTraceBook {
  let book = books.get(host);
  if (!book) {
    book = new SignalTraceBook(host);
    books.set(host, book);
  }
  return book;
}
