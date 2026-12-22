// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * sink-dissolve.test.ts — Sink.Dissolve / Sink.DestroyFadeTime (plan-2491).
 * A consumed MU is counted and removed from transport at once, but its picture
 * burns away over DestroyFadeTime before the node leaves the scene.
 */
import { describe, it, expect } from 'vitest';
import { BoxGeometry, Mesh, MeshStandardMaterial, Object3D, Scene, Vector3 } from 'three';
import { RVTransportManager } from '../src/core/engine/rv-transport-manager';
import { RVSink } from '../src/core/engine/rv-sink';
import { RVMovingUnit } from '../src/core/engine/rv-mu';
import { AABB } from '../src/core/engine/rv-aabb';

const DT = 1 / 60;

async function rig(opts: { dissolve: boolean; fade?: number; effects?: boolean; wait?: boolean }) {
  const scene = new Scene();
  const tm = new RVTransportManager();
  tm.scene = scene;
  tm.spawnVanishEffects = opts.effects ?? true;
  const sinkNode = new Object3D();
  scene.add(sinkNode);
  const sink = new RVSink(sinkNode, AABB.fromHalfSize(sinkNode, new Vector3(0.2, 0.2, 0.2)));
  sink.Dissolve = opts.dissolve;
  if (opts.fade !== undefined) sink.DestroyFadeTime = opts.fade;
  sink.init({ transportManager: tm, signalStore: null, reapply: undefined } as never);
  if (opts.wait !== false) await tm.ensureRetirer();
  const consumed: unknown[] = [];
  sink.subscribeConsumed((m) => consumed.push(m));
  const n = new Object3D();
  n.add(new Mesh(new BoxGeometry(0.1, 0.1, 0.1), new MeshStandardMaterial()));
  scene.add(n);
  n.updateMatrixWorld(true);
  const mu = new RVMovingUnit(n, 'src', new Vector3(0.05, 0.05, 0.05));
  mu.updateAABB();
  tm.mus.push(mu);
  return { scene, tm, sink, mu, n, consumed };
}

describe('Sink.Dissolve', () => {
  it('counts once and leaves transport at once, node stays until DestroyFadeTime has passed', async () => {
    const { tm, n, mu, consumed } = await rig({ dissolve: true, fade: 0.5 });
    tm.update(DT);
    expect(consumed).toHaveLength(1);
    expect(tm.mus).not.toContain(mu);
    expect(tm.totalConsumed).toBe(1);
    expect(tm.retiringCount).toBe(1);
    expect(n.parent).not.toBeNull();
    expect(mu.dissolve).toBeTruthy();
    for (let i = 0; i < 20; i++) tm.update(DT); // 0.33 s
    expect(n.parent).not.toBeNull();
    expect(tm.hasVanishingMU).toBe(true);
    for (let i = 0; i < 20; i++) tm.update(DT); // > 0.5 s
    expect(n.parent).toBeNull();
    expect(tm.retiringCount).toBe(0);
    expect(tm.totalConsumed).toBe(1);
    expect(consumed).toHaveLength(1);
  });

  // equivalence before / after the lazy retire module is there: the consumption is the same event either way (the consumed callback fires once with the same MU, counted once,
  // out of transport at once); only its picture differs (burn vs. deleted at once). Documented gap: an INSTANCED MU is promoted to a clone (same engine id) only when the module is
  // ready; before that it is consumed unchanged as the instanced MU and deleted at once - there is no pool in this rig, the clone path is covered by the pooled tests of the transport manager.
  it('delivers the same consumption callback whether the retire module is ready or not', async () => {
    const early = await rig({ dissolve: true, fade: 0.5, wait: false });
    early.tm.update(DT);
    const ready = await rig({ dissolve: true, fade: 0.5 });
    ready.tm.update(DT);
    for (const r of [early, ready]) {
      expect(r.consumed).toHaveLength(1);
      expect(r.consumed[0]).toBe(r.mu);
      expect(r.tm.mus).not.toContain(r.mu);
      expect(r.tm.totalConsumed).toBe(1);
    }
    expect(early.n.parent).toBeNull();      // module not ready: deleted at once
    expect(ready.n.parent).not.toBeNull();  // module ready: burns away
  });

  it('Dissolve=false or ?effects=off deletes at once', async () => {
    for (const o of [{ dissolve: false }, { dissolve: true, effects: false }]) {
      const { tm, n } = await rig(o);
      tm.update(DT);
      expect(n.parent).toBeNull();
      expect(tm.retiringCount).toBe(0);
      expect(tm.totalConsumed).toBe(1);
    }
  });

  it('before the dissolve module has loaded the consumed MU is deleted at once', async () => {
    const { tm, n } = await rig({ dissolve: true, wait: false });
    tm.update(DT);
    expect(n.parent).toBeNull();
    expect(tm.totalConsumed).toBe(1);
  });

  it('a dissolving MU is not selectable any more', async () => {
    const r = await rig({ dissolve: true });
    r.n.userData._muSelectable = true;
    r.n.userData._muRef = r.mu;
    r.tm.update(DT);
    expect(r.n.userData._muSelectable).toBeUndefined();
    expect(r.n.userData._muRef).toBeUndefined();
  });

  it('is visual only: the logical run is identical with and without the effect', async () => {
    const a = await rig({ dissolve: true }), b = await rig({ dissolve: false });
    for (let i = 0; i < 80; i++) {
      a.tm.update(DT); b.tm.update(DT);
      expect(a.tm.mus.length).toBe(b.tm.mus.length);
      expect(a.tm.totalConsumed).toBe(b.tm.totalConsumed);
    }
  });

  it('reset drops dissolving MUs', async () => {
    const { tm, n } = await rig({ dissolve: true });
    tm.update(DT);
    tm.reset();
    expect(tm.retiringCount).toBe(0);
    expect(n.parent).toBeNull();
  });
});
