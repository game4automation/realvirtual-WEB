// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { afterEach, expect, it } from 'vitest';
import { Group } from 'three';
import type { RVViewer } from '../src/core/rv-viewer';
import { installPlacementsSimHold, PLACEMENTS_PAUSE_REASON, SceneLoadGate } from '../src/core/engine/rv-scene-ready';
import { canRegenerate } from '../src/core/engine/rv-parametric-component';
import { parametricPlacementGate } from '../src/core/engine/rv-parametric-consent';
import { UNKNOWN_BYTE_ORIGIN } from '../src/core/engine/rv-script-trust';
import { rematerialize } from '../src/plugins/layout-planner/planner-parametric';

let dispose: (() => void) | undefined;
afterEach(() => { dispose?.(); });
async function drain() { for (let i = 0; i < 30; i++) await Promise.resolve(); }
function harness() {
  const listeners = new Map<string, Set<(v: unknown) => void>>(), reasons = new Set<string>();
  const root = new Group(); let time = 0;
  const viewer = {
    currentModelRoot: root, documentOpenId: 1, sceneLoadGate: new SceneLoadGate(),
    get simTime() { return time; },
    runtime: { get state() { return reasons.size ? 'paused' : 'running'; } },
    placements: { progress: { total: 1, pending: 0, materialized: 1, missing: 0, state: 'idle' as const } },
    on(event: string, cb: (v: unknown) => void) {
      let set = listeners.get(event); if (!set) listeners.set(event, set = new Set()); set.add(cb);
      return () => { set.delete(cb); };
    },
    setSimulationPaused(reason: string, paused: boolean) { if (paused) reasons.add(reason); else reasons.delete(reason); },
  };
  dispose = installPlacementsSimHold(viewer);
  return { viewer, reasons, root,
    emit(event: string, value?: unknown) { for (const cb of listeners.get(event) ?? []) cb(value); },
    resetTime() { time = 0; },
    tick() { if (!reasons.size) time += 1 / 60; },
    listenerCount() { return [...listeners.values()].reduce((sum, set) => sum + set.size, 0); },
  };
}
it.each(['success', 'failure', 'consent', 'document-switch', 'dispose'])('initial rebuild remains held until %s', async outcome => {
  const h = harness();
  let finish!: () => void;
  const delayed = new Promise<void>(resolve => { finish = resolve; });
  let regenerated = false;
  const planner = {
    getPlacedRootById: () => h.root,
    async rematerializePlacement() {
      await delayed;
      if (outcome !== 'dispose' && outcome !== 'document-switch') expect(canRegenerate(h.viewer)).toBe(true);
      if (outcome === 'failure' || outcome === 'consent') throw new Error(outcome);
      regenerated = true; return true;
    },
  };
  h.emit('model-loaded'); h.tick(); expect(h.viewer.simTime).toBe(0);
  h.emit('placements-state-changed', { state: 'materializing' });
  const work = rematerialize({ viewer: h.viewer as unknown as RVViewer, planner: planner as never }, 'axis');
  h.emit('placements-state-changed', { state: 'idle' });
  await drain(); h.tick();
  expect(h.reasons.has(PLACEMENTS_PAUSE_REASON)).toBe(true); expect(h.viewer.simTime).toBe(0);
  if (outcome === 'document-switch') {
    h.emit('model-cleared'); h.viewer.currentModelRoot = new Group();
    expect(h.reasons.size).toBe(0);
    // Old completion must not release the new document's hold.
    h.emit('model-loaded'); h.emit('placements-state-changed', { state: 'materializing' });
  }
  if (outcome === 'dispose') { dispose!(); expect(h.reasons.size).toBe(0); expect(h.listenerCount()).toBe(0); }
  finish(); await work; await drain();
  if (outcome === 'document-switch') expect(h.reasons.has(PLACEMENTS_PAUSE_REASON)).toBe(true);
  else expect(h.reasons.size).toBe(0);
  if (outcome === 'success') expect(regenerated).toBe(true);
});

it('waits for the first rebuild of every placement', async () => {
  const h = harness();
  const roots = [new Group(), new Group()];
  const finishes: Array<() => void> = [];
  const delays = roots.map(() => new Promise<void>(resolve => finishes.push(resolve)));
  const planner = {
    getPlacedRootById: (id: string) => roots[Number(id)],
    async rematerializePlacement(id: string) { await delays[Number(id)]; return true; },
  };
  h.emit('model-loaded');
  const jobs = roots.map((_, i) => rematerialize({ viewer: h.viewer as unknown as RVViewer, planner: planner as never }, String(i)));
  h.emit('placements-state-changed', { state: 'idle' });
  await drain(); finishes[0](); await jobs[0]; await drain();
  h.tick(); expect(h.viewer.simTime).toBe(0); expect(h.reasons.has(PLACEMENTS_PAUSE_REASON)).toBe(true);
  finishes[1](); await jobs[1]; await drain();
  expect(h.reasons.size).toBe(0);
});

it('a simulation tick during loading reports the simulation cause without blaming consent', async () => {
  const h = harness(); h.tick(); h.emit('model-loaded');
  const family = new Group(); family.name = 'LinearAxis';
  await expect(parametricPlacementGate(h.viewer)(family, UNKNOWN_BYTE_ORIGIN))
    .rejects.toThrow('simulation ran during loading. Press Reset');
});

it('holds a running model switch from clear through delayed parametric regeneration', async () => {
  const h = harness(); h.tick(); expect(h.viewer.simTime).toBeGreaterThan(0);
  let loaded!: () => void, regenerate!: () => void;
  const bytes = new Promise<void>(resolve => { loaded = resolve; });
  const delayed = new Promise<void>(resolve => { regenerate = resolve; });
  let generated = false;
  const planner = {
    getPlacedRootById: () => h.root,
    async rematerializePlacement() {
      await delayed; expect(canRegenerate(h.viewer)).toBe(true); generated = true; return true;
    },
  };
  let rebuild!: Promise<unknown>;
  // Same factory boundary as loadModel: clear and reset happen before parsing yields.
  const load = h.viewer.sceneLoadGate.track(async () => {
    h.emit('model-cleared'); h.resetTime(); h.tick();
    expect(h.reasons.has(PLACEMENTS_PAUSE_REASON)).toBe(true);
    await bytes;
    h.emit('model-loaded'); h.emit('placements-state-changed', { state: 'materializing' });
    rebuild = rematerialize({ viewer: h.viewer as unknown as RVViewer, planner: planner as never }, 'axis');
    h.emit('placements-state-changed', { state: 'idle' });
  });
  await drain(); h.tick(); expect(h.viewer.simTime).toBe(0);
  loaded(); await load; await drain(); h.tick(); expect(h.viewer.simTime).toBe(0);
  expect(h.reasons.has(PLACEMENTS_PAUSE_REASON)).toBe(true);
  regenerate(); await rebuild; await drain();
  expect(generated).toBe(true); expect(h.reasons.size).toBe(0);
  h.emit('model-cleared'); expect(h.reasons.size).toBe(0);
  h.tick(); expect(h.viewer.simTime).toBeGreaterThan(0);
});
it('releases the load hold when loading fails before model-loaded', async () => {
  const h = harness();
  const load = h.viewer.sceneLoadGate.track(async () => {
    h.emit('model-cleared'); h.resetTime();
    await Promise.resolve(); h.tick(); expect(h.viewer.simTime).toBe(0);
    throw new Error('load failed');
  });
  await expect(load).rejects.toThrow('load failed'); await drain();
  expect(h.reasons.size).toBe(0); h.tick(); expect(h.viewer.simTime).toBeGreaterThan(0);
});
