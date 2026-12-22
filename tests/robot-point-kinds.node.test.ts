// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { describe, it, expect, vi } from 'vitest';
import { Object3D } from 'three';
import { createSeamHost, runSeamMatrix, type SeamProfile } from './helpers/seam-harness';
import { pointKindsFor } from '../src/core/engine/rv-robot-point-kinds';
import type { PointEditKindAdapter, PointEditCandidate } from '../src/core/engine/rv-robot-tools-types';

function adapter(key: string, called: string[] = []): PointEditKindAdapter {
  const a: PointEditKindAdapter = {
    kind: 'test-point', ordinal: false,
    owns: () => { called.push(key); return true; },
    candidate: node => ({ kind: 'adapter', adapter: a, node, robot: {} as PointEditCandidate['robot'], group: node, params: null, drives: [] }),
    editRefusal: () => null, motionOwner: () => 'free', solve: () => ({ reachable: true, angles: [] }),
    configurations: () => [], commitGesture: vi.fn(async () => true), fields: () => [], label: node => node.name,
    poseCommand: () => ({ id: 'test.point.set', args: {} }),
  };
  return a;
}
describe('point kind lifecycle', () => {
  // The harness drives a real plugin host; the seam, not the fakes, releases entries.
  for (const cell of ['two-fakes', 'late-registration', 'release-on-disable', 'release-on-model-clear', 'release-on-dispose', 'order'] as const) {
    it(cell, async () => {
      const profile: SeamProfile<{ registry: ReturnType<typeof pointKindsFor>; keys: Map<PointEditKindAdapter, string>; called: string[] }> = {
        seam: 'robotTools.pointKinds',
        setup: host => ({ registry: pointKindsFor(host.viewer), keys: new Map(), called: [] }),
        register(c, plugin, key) { const a = adapter(key, c.called); c.keys.set(a, key); c.registry.register(a, plugin.self.id); plugin.self.onActivate = () => { c.registry.register(a, plugin.self.id); }; },
        callPoint(c) { c.called.length = 0; c.registry.candidate(new Object3D()); },
        held: c => c.registry.adapters().map(a => c.keys.get(a)!), called: c => c.called,
        expectedOrder: regs => regs.map(r => r.key),
        late(c, key) { expect(c.registry.adapters().map(a => c.keys.get(a))).toContain(key); },
      };
      const result = await runSeamMatrix(profile, Object.fromEntries(['two-fakes', 'late-registration', 'release-on-disable', 'release-on-model-clear', 'release-on-dispose', 'order', 'deferred-import'].map(key => [key, key === cell ? 'check' : { na: 'exercised separately' }])) as import('./helpers/seam-harness').SeamCells);
      expect(result[cell]).toEqual({ status: 'ok' });
    });
  }
  it('clear cancels without committing; model B re-registers; viewers remain isolated', async () => {
    const a = createSeamHost(), b = createSeamHost();
    try {
      const ra = pointKindsFor(a.viewer), rb = pointKindsFor(b.viewer), kind = adapter('a');
      let cancels = 0;
      ra.register(kind, 'owner'); rb.register(kind, 'owner');
      ra.watchGesture(kind, () => { cancels++; });
      await a.load(); a.clearModel();
      expect(cancels).toBe(1); expect(kind.commitGesture).not.toHaveBeenCalled(); expect(ra.candidate(new Object3D())).toBeNull();
      expect(rb.has(kind)).toBe(true);
      const off = ra.register(kind, 'owner');
      expect(ra.candidate(new Object3D())?.kind).toBe('adapter');
      expect(ra.candidate(new Object3D(), true)).toBeNull();
      const candidate = ra.candidate(new Object3D());
      expect(candidate).not.toHaveProperty('target');
      const before = ra.version; off(); off(); expect(ra.version).toBe(before + 1);
    } finally { a.dispose(); b.dispose(); }
  });
});

it('selects an adapter point without IK ancestry and separates group motion from editing', async () => {
  const { pointKindRig } = await import('./helpers/point-kind-rig');
  const r = pointKindRig();
  try {
    r.setOwner('group'); r.selectPoint();
    const { ikEditStore } = await import('../src/core/hmi/ik-edit-store');
    expect(ikEditStore.getSnapshot()?.kind).toBe('adapter');
    expect(ikEditStore.getSnapshot()?.blockedReason).toBeUndefined();
    expect(ikEditStore.getSnapshot()?.busyKind).toBe('group');
    expect(r.adapter.solve).toHaveBeenCalled();
    expect(r.robots[0].drives.every(d => !d.positionOverwrite)).toBe(true);
  } finally { r.dispose(); }
}, 30_000);
