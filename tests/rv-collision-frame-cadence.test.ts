// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { describe, expect, it, vi } from 'vitest';
import { SimulationLoop } from '../src/core/engine/rv-simulation-loop';
import { setClockPrimary } from '../src/core/engine/rv-sim-clock-primary';
import { bakeCollisionScene, bodyNode, plainGroup } from './collision-fixture';

const DT = 1 / 60;
async function fixture(overlap = false) {
  const s = await bakeCollisionScene(plainGroup('Asset',
    bodyNode('Robot', { role: 'Robot', mover: true }),
    bodyNode('Machine', { role: 'Machine', mover: true, at: [overlap ? 0.3 : 5, 0.1, 0.1] }),
  ));
  s.manager.register(s.node('Robot'), 'Robot');
  s.manager.register(s.node('Machine'), 'Machine');
  const block = (...poses: number[]) => {
    for (const x of poses) { s.node('Machine').position.x = x; s.manager.markDue(); }
    return s.manager.flushDue();
  };
  const state = () => s.manager.pairStateOf(s.manager.bodies[0].key, s.manager.bodies[1].key)?.state;
  return { ...s, block, state };
}

describe('collision sampling at simulation block end', () => {
  it.each([1, 4, 6])('%i substeps evaluate only the final pose', async (count) => {
    const s = await fixture();
    s.block(5); // initially apart, armed
    const update = vi.spyOn(s.manager, 'update');
    s.manager.resetCounters();
    const loop = new SimulationLoop();
    let step = 0;
    loop.onFixedUpdate = () => {
      s.node('Machine').position.x = ++step === count ? 0.3 : 5;
      s.manager.markDue();
    };
    loop.onBlockEnd = () => { s.manager.flushDue(); };
    // Exercise the real common accumulator without scheduling browser callbacks.
    loop['advanceAccumulator'](count * DT + 1e-10);
    expect(step).toBe(count);
    expect(update).toHaveBeenCalledTimes(1);
    expect(s.manager.counters.updatesSkipped).toBe(count - 1);
    expect(s.manager.activePairs).toHaveLength(1);
    expect(s.manager.flushDue()).toBe(false);
    s.manager.resetCounters();
    expect(s.manager.counters.updatesSkipped).toBe(0);
    s.manager.dispose();
  });

  it.each(['visible', 'clock', 'background', 'headless'])('%s blocks sample once per block independently of rendering', async (kind) => {
    const s = await fixture();
    const update = vi.spyOn(s.manager, 'update');
    let now = 0;
    let frame: ((time: number) => void) | null = null;
    const loop = new SimulationLoop({ setAnimationLoop: cb => { frame = cb; } });
    loop.wallClock = () => now;
    loop.onFixedUpdate = () => s.manager.markDue();
    const sampled: number[] = [];
    loop.onBlockEnd = () => { sampled.push(now); s.manager.flushDue(); };
    loop.start();
    frame!(0);
    if (kind === 'background') loop.stallSeconds = 0;
    if (kind === 'clock') {
      loop.setClockSource({ running: true, state: 'running', start() {}, stop() {}, dispose() {} });
      setClockPrimary(loop, true);
    }
    for (let i = 1; i <= 3; i++) {
      now = i * 0.1;
      if (kind === 'headless') loop['advanceAccumulator'](0.1);
      else if (kind === 'background' || kind === 'clock') loop.tickFromClock();
      else frame!(now * 1000);
    }
    expect(update).toHaveBeenCalledTimes(3);
    expect(sampled).toHaveLength(3);
    expect(Math.max(...sampled.map((t, i) => t - (sampled[i - 1] ?? 0)))).toBeCloseTo(0.1);
    loop.stop();
    s.manager.dispose();
  });

  it('flushes after a primary-clock budget break and skips empty blocks', async () => {
    const s = await fixture();
    const loop = new SimulationLoop();
    loop.setClockSource({ running: true, state: 'running', start() {}, stop() {}, dispose() {} });
    setClockPrimary(loop, true);
    let clock = 0;
    loop.stepClock = () => (clock += 13);
    const update = vi.spyOn(s.manager, 'update');
    loop.onFixedUpdate = () => s.manager.markDue();
    loop.onBlockEnd = () => { s.manager.flushDue(); };
    loop['advanceAccumulator'](0, true);
    expect(update).not.toHaveBeenCalled();
    loop['advanceAccumulator'](0.1, true);
    expect(update).toHaveBeenCalledTimes(1);
    expect(s.manager.counters.updatesSkipped).toBe(0);
    s.manager.dispose();
  });

  it('arms only on sampled separation, and reports persistent contact in its first sampled frame', async () => {
    const s = await fixture(true);
    s.block(0.3);
    expect(s.state()).toBe('baseline');
    s.block(5, 0.3);
    expect(s.state()).toBe('baseline');
    expect(s.manager.activePairs).toHaveLength(0);
    s.block(5);
    expect(s.state()).toBe('armed');
    expect(s.block(0.3)).toBe(true);
    expect(s.manager.activePairs).toHaveLength(1);
    s.block(0.3);
    expect(s.manager.activePairs).toHaveLength(1);
    s.manager.dispose();
  });

  it('reports a penetration spanning several blocks at the end of the first block it still exists in', async () => {
    const s = await fixture();
    s.block(5, 5, 5, 5, 5, 5); // armed, apart
    expect(s.state()).toBe('armed');
    // Block 1: contact begins mid-block (substep 3 of 6) and persists to block end -> reported there.
    expect(s.block(5, 5, 0.3, 0.3, 0.3, 0.3)).toBe(true);
    expect(s.manager.activePairs).toHaveLength(1);
    // Blocks 2 and 3: contact persists over the whole block, the pair stays reported.
    s.block(0.3, 0.3, 0.3, 0.3, 0.3, 0.3);
    expect(s.manager.activePairs).toHaveLength(1);
    s.block(0.3, 0.3, 0.3, 0.3, 0.3, 0.3);
    expect(s.manager.activePairs).toHaveLength(1);
    s.manager.dispose();
  });

  it('reports a contact that starts in block N and reaches into block N+1 no later than the end of block N', async () => {
    const s = await fixture();
    s.block(5, 5, 5, 5, 5, 5);
    // Contact starts at the last substep of block N: still present at its end -> reported in N, not N+1.
    expect(s.block(5, 5, 5, 5, 5, 0.3)).toBe(true);
    expect(s.manager.activePairs).toHaveLength(1);
    // Block N+1 still ends in contact: the pair stays reported.
    s.block(0.3, 0.3, 0.3, 0.3, 0.3, 0.3);
    expect(s.manager.activePairs).toHaveLength(1);
    s.manager.dispose();
  });

  it('documented limit (F3a/F4): a contact that begins and ends inside one block is not reported', async () => {
    const s = await fixture();
    s.block(5, 5, 5, 5, 5, 5);
    // Only the block-end pose is sampled; the intermediate overlap is invisible by design.
    expect(s.block(5, 0.3, 0.3, 0.3, 5, 5)).toBe(false);
    expect(s.manager.activePairs).toHaveLength(0);
    expect(s.state()).toBe('armed');
    s.manager.dispose();
  });

  it('collision reset preserves pair state; simulation reset renews baseline while due', async () => {
    const s = await fixture();
    s.block(5);
    s.block(0.3);
    s.manager.markDue();
    s.manager.reset();
    expect(s.state()).toBe('armed');
    expect(s.manager.flushDue()).toBe(true);
    s.manager.markDue();
    s.manager.reset();
    s.manager.resetBaseline();
    expect(s.manager.flushDue()).toBe(false);
    expect(s.state()).toBe('baseline');
    expect(s.manager.activePairs).toHaveLength(0);
    s.manager.dispose();
  });

  it('takes an initial baseline for a newly registered pair at block end', async () => {
    const s = await fixture(true);
    s.manager.unregister(s.node('Machine'));
    s.block(0.3);
    s.manager.register(s.node('Machine'), 'Machine');
    s.manager.markDue();
    s.manager.flushDue();
    expect(s.state()).toBe('baseline');
    s.block(5);
    expect(s.block(0.3)).toBe(true);
    s.manager.dispose();
  });
});

// Use the boot-installed callbacks and the real fixedUpdate pipeline: no test hooks.
it('production boot, capture and tickOnce flush due work and discard old model baselines', async () => {
  const { createTestViewer } = await import('./helpers/create-test-viewer');
  const { CaptureController } = await import('../src/core/viewer/rv-viewer-capture');
  const handle = await createTestViewer('webgl', { desRunner: false });
  const v = handle.viewer;
  v.loop.stop();
  const s = await fixture();
  const internal = v as unknown as { _collisionManager: typeof s.manager; _capture: { blockStep: number } | null };
  internal._collisionManager = s.manager;
  v.scene.add(s.template);
  const update = vi.spyOn(s.manager, 'update');
  try {
    v.loop['advanceAccumulator'](4 * DT + 1e-10);
    expect(update).toHaveBeenCalledTimes(1);
    expect(s.state()).toBe('armed');
    s.node('Machine').position.x = 0.3;
    v._tickOnce(DT);
    expect(update).toHaveBeenCalledTimes(2);
    expect(s.manager.activePairs).toHaveLength(1);
    internal._capture = { blockStep: 0 };
    new CaptureController(v).captureStep(13);
    internal._capture = null;
    expect(update).toHaveBeenCalledTimes(5);
    s.manager.markDue();
    v.clearModel();
    const count = update.mock.calls.length;
    expect(s.manager.flushDue()).toBe(false);
    expect(update).toHaveBeenCalledTimes(count);
    // A model replacement re-registers its bodies; initial contact is a baseline.
    v.scene.add(s.template);
    s.manager.register(s.node('Robot'), 'Robot');
    s.manager.register(s.node('Machine'), 'Machine');
    v._tickOnce(DT);
    expect(s.state()).toBe('baseline');
    expect(s.manager.activePairs).toHaveLength(0);
    s.manager.markDue();
    handle.dispose();
    const disposedCount = update.mock.calls.length;
    expect(s.manager.flushDue()).toBe(false);
    expect(update).toHaveBeenCalledTimes(disposedCount);
  } finally { internal._capture = null; handle.dispose(); }
}, 60_000);
