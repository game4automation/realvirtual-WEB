// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BoxGeometry, Mesh, MeshBasicMaterial, Object3D, Scene, Vector3 } from 'three';
import { loadBakedGLB } from './helpers/load-baked-glb';
import { sceneToGlb, node } from './helpers/migrate-769-fixtures';
import { moveMUs, type MuHandViewer } from '../src/core/engine/rv-hand-move-mu';
import { isUserParked } from '../src/core/engine/rv-mu-hold';
import { RVMovingUnit } from '../src/core/engine/rv-mu';
import { DELTA_PROBES, _resetInFlightForTest, type ProbeContext } from '../src/plugins/mcp-bridge/rv-mcp-delta-probes';
import { ConnectionHoldController, __setConnectionHoldsForTests } from '../src/core/engine/rv-connection-hold';
import { BakeRegistry } from '../src/core/engine/rv-bake-registry';

beforeEach(() => { vi.stubGlobal('__RV_RELEASED_GATES__', ['movable.handMove']); __setConnectionHoldsForTests(new ConnectionHoldController()); _resetInFlightForTest(); });
afterEach(() => { vi.unstubAllGlobals(); __setConnectionHoldsForTests(null); _resetInFlightForTest(); });
async function sourceFixture(clone: boolean) {
  const scene = new Scene(); scene.name = 'Cell';
  const part = new Mesh(new BoxGeometry(0.1, 0.1, 0.1), new MeshBasicMaterial()); part.name = 'Part'; part.userData.realvirtual = { MU: {} };
  const source = node('Source', { Source: { ThisObjectAsMU: 'Part', AutomaticGeneration: false, GenerateMU: true } });
  source.position.y = 1; scene.add(part, source);
  const base = new Mesh(new BoxGeometry(1, 0.1, 1), new MeshBasicMaterial()); base.name = 'Base'; base.position.set(-3, -1, 0); scene.add(base);
  const bakeRegistry = new BakeRegistry();
  const result = await loadBakedGLB('mu-hand-source.glb', new Scene(), { data: await sceneToGlb(scene), bakeRegistry, loadKinematicsSidecar: false });
  const tm = result.transportManager; tm.preferCloneMU = clone; tm.spawnVanishEffects = false; tm.update(1 / 60);
  const viewer = { transportManager: tm, modes: { activeMode: 'hmi' }, runtime: { state: 'paused' } } satisfies MuHandViewer;
  return { result, tm, viewer, dispose: () => {
    tm.reset(true); for (const instance of bakeRegistry.instances) instance.baked.retired = true; bakeRegistry.releaseAll();
    part.geometry.dispose(); part.material.dispose(); base.geometry.dispose(); base.material.dispose();
  } };
}

describe('MU hand movement with production source clones and MCP deltas', () => {
  it('parks a Source clone from the baked load, releases Destination, and never alters its template', async () => {
    const f = await sourceFixture(true);
    try {
      const mu = f.tm.mus.find(mu => !mu.isInstanced) as RVMovingUnit;
      expect(mu).toBeDefined();
      const template = f.tm.sources[0].muTemplate!, position = template.position.clone(), data = JSON.stringify(template.userData);
      moveMUs(f.viewer, [mu], { point: new Vector3(3, 2, 1), free: true });
      expect(isUserParked(mu)).toBe(true); expect(mu.destinationParent).toBeNull();
      for (let i = 0; i < 120; i++) f.tm.update(1 / 60);
      expect(mu.node.getWorldPosition(new Vector3()).toArray()).toEqual([3, 2, 1]);
      expect(template.position.equals(position)).toBe(true); expect(JSON.stringify(template.userData)).toBe(data);
    } finally { f.dispose(); }
  });
  it('refuses a Source pool member before taking any group hold', async () => {
    const f = await sourceFixture(false);
    try {
      const pooled = f.tm.mus.find(mu => mu.isInstanced)!; expect(pooled).toBeDefined();
      const node = new Object3D(); f.tm.scene!.add(node);
      const other = new RVMovingUnit(node, 'src', new Vector3(0.05, 0.05, 0.05)); f.tm.mus.push(other);
      expect(() => moveMUs(f.viewer, [other, pooled], { point: new Vector3(4, 1, 0), free: true })).toThrow(/Pooled/);
      expect(other.heldBy).toBeNull(); expect(other.node.position.toArray()).toEqual([0, 0, 0]);
    } finally { f.dispose(); }
  });
  it('the existing mu.move delta probe observes every deduplicated id, free poses and rotation', () => {
    const scene = new Scene(), mus = [0, 1].map(x => {
      const node = new Object3D(); node.position.x = x; scene.add(node);
      return new RVMovingUnit(node, 'source', new Vector3(0.05, 0.05, 0.05));
    });
    // Probe needs the real transport API (including passive-load id resolution).
    const viewer = { transportManager: { mus } } as unknown as ProbeContext['viewer'];
    const probe = DELTA_PROBES['mu.move'], ctx = { viewer, callId: 2001 } as ProbeContext, args = { ids: [mus[0].id, mus[1].id, mus[0].id], free: true };
    const before = probe.before(ctx, args);
    mus[0].node.position.x = 3; mus[1].node.rotation.y = 0.5;
    const after = probe.after(ctx, args, before, null);
    expect(after!.changed).toHaveLength(2); expect(after!.changed.join(' ')).toContain(`mu#${mus[0].id}`);
    expect(after!.changed.join(' ')).toContain(`mu#${mus[1].id}`); expect(after!.changed.join(' ')).toContain('rotation changed');
  });
});
