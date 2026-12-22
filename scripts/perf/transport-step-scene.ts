// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * Deterministic headless fixture for transport-step-bench.mjs; no renderer.
 *
 * Profiling (plan-2297, only with `probe`): the phase split uses the manager's
 * existing `regionHooks` seam (plan-469, `null` in production) plus two
 * prototype wrappers installed for the duration of the run only (surface
 * movement and settle). Nothing in `src/` changes; without `probe` the timed
 * loop is identical to the plain bench.
 */
import { BoxGeometry, MeshBasicMaterial, Object3D, Quaternion, Scene, Vector3 } from 'three';
import { getHeapStatistics } from 'node:v8';
import { AABB } from '../../src/core/engine/rv-aabb';
import { MUInstancePool } from '../../src/core/engine/rv-mu';
import { RVSensor } from '../../src/core/engine/rv-sensor';
import { RVTransportManager } from '../../src/core/engine/rv-transport-manager';
import { RVTransportSurface } from '../../src/core/engine/rv-transport-surface';

function scene() {
  const manager = new RVTransportManager();
  manager.scene = new Scene();
  const geometry = new BoxGeometry(0.1, 0.1, 0.1), material = new MeshBasicMaterial();
  const pool = new MUInstancePool(geometry, material, 'bench-box', new Vector3(0.05, 0.05, 0.05), undefined, 2600);
  manager.scene.add(pool.instancedMesh);
  let seed = 2297;
  const random = () => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed / 0x100000000; };
  for (let lane = 0; lane < 26; lane++) {
    const z = lane * 2 + 0.5;
    const node = new Object3D(); node.position.z = z; manager.scene.add(node);
    const surface = new RVTransportSurface(node, AABB.fromHalfSize(node, new Vector3(40, 0.05, 0.4)));
    surface.TransportDirection.set(1, 0, 0); surface.initTransport();
    surface.drive = { currentSpeed: 300 + random() * 100 } as never;
    manager.surfaces.push(surface);
    for (let i = 0; i < 5; i++) {
      const sensorNode = new Object3D(); sensorNode.position.set(-25 + i * 10, 0.1, z); manager.scene.add(sensorNode);
      const sensor = new RVSensor(sensorNode, AABB.fromHalfSize(sensorNode, new Vector3(0.025, 0.15, 0.3)));
      sensor.UseRaycast = false; sensor.invertSignal = false;
      manager.sensors.push(sensor);
    }
    for (let i = 0; i < 100; i++) {
      manager.mus.push(pool.spawn(new Vector3(-30 + i * 0.4 + random() * 0.02, 0.1, z), new Quaternion(), `box-${lane}-${i}`, 'bench'));
    }
  }
  return { manager, pool, geometry, material };
}

/**
 * Phase names reported by the probe: the manager's `regionHooks` regions plus
 * two sub-regions carved out of `transportExcl` by prototype wrappers —
 * `surfaceMove` (RVTransportSurface.transportMU without its accumulation query)
 * and `settle` (_settleOnSurface). `accumulation` is the MU-grid query inside
 * transportMU. `rest` = step time no region covers.
 */
export const PHASES = [
  'sources', 'surfaceGrid', 'pick', 'surfaceMove', 'accumulation', 'settle', 'transportExcl',
  'muAabbGrid', 'sensors', 'sinks', 'removal', 'poolMatrices', 'adjacency', 'growth', 'rest',
] as const;

/** Exclusive-time region recorder: per tick and phase; nested regions subtract. */
class PhaseRecorder {
  readonly index = new Map<string, number>(PHASES.map((p, i) => [p, i]));
  readonly tick = new Float64Array(PHASES.length);
  private readonly stack = new Int32Array(64);
  private readonly restIndex = PHASES.length - 1;
  private depth = 0;
  private last = 0;
  begin(): void { this.tick.fill(0); this.depth = 0; this.last = performance.now(); }
  enter(r: string): void {
    const now = performance.now();
    if (this.depth > 0) this.tick[this.stack[this.depth - 1]] += now - this.last;
    this.stack[this.depth++] = this.index.get(r) ?? this.restIndex;
    this.last = now;
  }
  leave(_r: string): void {
    const now = performance.now();
    if (this.depth > 0) this.tick[this.stack[--this.depth]] += now - this.last;
    this.last = now;
  }
  addExclusive(r: string, ms: number): void { this.tick[this.index.get(r) ?? this.restIndex] += ms; }
}

export interface ProbeOptions {
  /** Install the phase recorder (adds performance.now() overhead per MU; compare with a plain run). */
  phases?: boolean;
  /** Record v8 total_allocated_bytes around every tick (read outside the timed region). */
  alloc?: boolean;
  /** Keep per-tick start/duration (for GC attribution) without any other probe. */
  ticks?: boolean;
  /** Called before each independent run (markers for --trace-deopt, forced GC). */
  onRun?: (index: number) => void;
}

export interface RunResult {
  meanMs: number; p95Ms: number;
  /** Present with any probe: raw per-tick data for offline attribution. */
  ticks?: { startMs: Float64Array; durMs: Float64Array; allocBytes?: Float64Array; phases?: Float64Array[] };
}

function installWrappers(rec: PhaseRecorder): () => void {
  const surfaceProto = RVTransportSurface.prototype as unknown as { transportMU: (...a: unknown[]) => void };
  const managerProto = RVTransportManager.prototype as unknown as { _settleOnSurface: (...a: unknown[]) => void };
  const origMove = surfaceProto.transportMU, origSettle = managerProto._settleOnSurface;
  surfaceProto.transportMU = function (this: unknown, ...a: unknown[]) {
    rec.enter('surfaceMove'); try { return origMove.apply(this, a); } finally { rec.leave('surfaceMove'); }
  };
  managerProto._settleOnSurface = function (this: unknown, ...a: unknown[]) {
    rec.enter('settle'); try { return origSettle.apply(this, a); } finally { rec.leave('settle'); }
  };
  return () => { surfaceProto.transportMU = origMove; managerProto._settleOnSurface = origSettle; };
}

export function run({ ticks, warmup, runs }: { ticks: number; warmup: number; runs: number }, probe: ProbeOptions = {}) {
  const results: RunResult[] = [];
  const recordTicks = !!(probe.phases || probe.alloc || probe.ticks);
  for (let repeat = 0; repeat < runs; repeat++) {
    probe.onRun?.(repeat);
    const f = scene();
    const samples = new Float64Array(ticks);
    const starts = recordTicks ? new Float64Array(ticks) : null;
    const alloc = probe.alloc ? new Float64Array(ticks) : null;
    const phases = probe.phases ? PHASES.map(() => new Float64Array(ticks)) : null;
    const rec = probe.phases ? new PhaseRecorder() : null;
    const uninstall = rec ? installWrappers(rec) : null;
    if (rec) (f.manager as unknown as { regionHooks: unknown }).regionHooks = rec;
    try {
      for (let tick = -warmup; tick < ticks; tick++) {
        // Keep configurable long runs on the belts. Harness work is outside the
        // timed region; reindex a wrapped MU before transport's accumulation query.
        for (const mu of f.manager.mus) {
          const p = mu.getPosition();
          if (p.x > 35) { p.x = -35; mu.setPosition(p); f.manager.reindexMU(mu); }
        }
        const a0 = alloc ? getHeapStatistics().total_allocated_bytes : 0;
        rec?.begin();
        const start = performance.now();
        f.manager.update(1 / 60);
        const end = performance.now();
        if (tick >= 0) {
          samples[tick] = end - start;
          if (starts) starts[tick] = start;
          if (alloc) alloc[tick] = getHeapStatistics().total_allocated_bytes - a0;
          if (rec && phases) {
            let covered = 0;
            for (let i = 0; i < PHASES.length; i++) { phases[i][tick] = rec.tick[i]; covered += rec.tick[i]; }
            phases[PHASES.length - 1][tick] += Math.max(0, samples[tick] - covered);
          }
        }
      }
      if (f.manager.mus.length !== 2600) throw new Error('Benchmark lost MUs');
      let sum = 0;
      for (const sample of samples) sum += sample;
      const durations = recordTicks ? samples.slice() : null;
      samples.sort();
      const result: RunResult = { meanMs: sum / ticks, p95Ms: samples[Math.ceil(ticks * 0.95) - 1] };
      if (durations && starts) result.ticks = { startMs: starts, durMs: durations, allocBytes: alloc ?? undefined, phases: phases ?? undefined };
      results.push(result);
    } finally {
      uninstall?.();
      f.manager.reset(true); f.pool.dispose(); f.geometry.dispose(); f.material.dispose();
    }
  }
  return results;
}
