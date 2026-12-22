// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * stopper-push-fix-round.test.ts — plan-2325 fix round (post-implementation
 * review 2026-11-10), one regression test per finding:
 *
 *  1. Source replica rebuild reaches DES visuals (clones outside `tm.mus`).
 *  2. A long sweep over several parts lines them up, never stacks them.
 *  3. Pass B (stopper riding an MU) sees fast parts on the grid path too.
 *  4. Center / Size edits and real `transformNode` ops (undo / redo) are no push.
 *  5. The wrap of an open chain path is no backwards sweep.
 *  6. Repeated rebuilds keep one replica resource per MU.
 */

import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { BoxGeometry, Mesh, MeshBasicMaterial, Object3D, Scene, Vector3 } from 'three';
import { constructComponentOnNode, type RuntimeNodeDeps } from '../src/core/engine/rv-scene-loader';
import type { RVChain } from '../src/core/engine/rv-chain';
import { loadStopperPush, RVTransportStopper } from '../src/core/engine/rv-transport-stopper';
import { whenRuntimeReplicasReady } from '../src/core/engine/rv-runtime-clone-replicas';
import { RVSource } from '../src/core/engine/rv-source';
import { RVMovingUnit } from '../src/core/engine/rv-mu';
import { RVTransportManager } from '../src/core/engine/rv-transport-manager';
import { RVTransportSurface } from '../src/core/engine/rv-transport-surface';
import { NodeRegistry } from '../src/core/engine/rv-node-registry';
import { SignalStore } from '../src/core/engine/rv-signal-store';
import { AABB } from '../src/core/engine/rv-aabb';
import { getComponentInstances, type ComponentContext } from '../src/core/engine/rv-component-registry';
import { AssetExecutorContext } from '../src/core/editor/rv-asset-executors';
import type { RvAssetOp as AssetOp } from '../src/core/ops/rv-unified-ops';
import type { RVViewer } from '../src/core/rv-viewer';
import { PUSH_CONTACT_EPS } from '../src/core/engine/rv-stopper-push';
import { chainHarness, straightSpline, type ChainHarness } from './chain-fixture';

beforeAll(async () => { await loadStopperPush(); await whenRuntimeReplicasReady(); });

const DT = 1 / 60;
const HALF = new Vector3(0.05, 0.05, 0.05);
const STOPPER_FIELDS = { Enabled: true, Push: true, Center: { x: 0, y: 0, z: 0 }, Size: { x: 20, y: 100, z: 100 } };

let warn: ReturnType<typeof vi.spyOn>;
beforeEach(() => { warn = vi.spyOn(console, 'warn').mockImplementation(() => {}); });
afterEach(() => { warn.mockRestore(); });

const stoppersOn = (n: Object3D) => getComponentInstances(n).filter((i): i is RVTransportStopper => i instanceof RVTransportStopper);
const worldX = (mu: RVMovingUnit) => mu.getWorldPosition(new Vector3()).x;
const worldZ = (mu: RVMovingUnit) => mu.getWorldPosition(new Vector3()).z;

function freeMU(tm: RVTransportManager, scene: Scene, name: string, x: number, y = 0.15, z = 0): RVMovingUnit {
  const n = new Object3D();
  n.name = name;
  n.position.set(x, y, z);
  scene.add(n);
  const mu = new RVMovingUnit(n, 'test', HALF.clone());
  tm.mus.push(mu);
  return mu;
}

function executorFor(deps: RuntimeNodeDeps, root: Object3D): AssetExecutorContext {
  const viewer = {
    scene: deps.scene,
    registry: deps.registry,
    signalStore: deps.signalStore,
    transportManager: deps.transportManager,
    instancePickIndex: null,
    get currentModelRoot() { return root; },
    markRenderDirty() {},
    markShadowsDirty() {},
    emit() {},
  } as unknown as RVViewer;
  return new AssetExecutorContext(viewer);
}

let opSeq = 0;
const header = (p: string) => ({ id: `${p}-${++opSeq}`, ts: 1, schemaV: 1 });
const removeOp = (nodePath: string): AssetOp => ({
  ...header('rm'), kind: 'removeComponent', nodePath, componentType: 'TransportStopper', prevFields: { ...STOPPER_FIELDS },
} as unknown as AssetOp);
const setFieldOp = (nodePath: string, fieldName: string, value: unknown, prev: unknown): AssetOp => ({
  ...header('set'), kind: 'setField', nodePath, componentType: 'TransportStopper', fieldName, value, prev,
} as unknown as AssetOp);
const transformOp = (nodePath: string, from: [number, number, number], to: [number, number, number]): AssetOp => ({
  ...header('tf'), kind: 'transformNode', nodePath,
  transform: { position: to, quaternion: [0, 0, 0, 1], scale: [1, 1, 1] },
  prev: { position: from, quaternion: [0, 0, 0, 1], scale: [1, 1, 1] },
} as unknown as AssetOp);

// ─── Source rig (as in runtime-clone-replicas.test.ts) ────────────

interface SourceRig { scene: Scene; tm: RVTransportManager; source: RVSource; template: Mesh; executor: AssetExecutorContext }

function sourceRig(): SourceRig {
  const scene = new Scene();
  const root = new Object3D();
  root.name = 'Root';
  scene.add(root);
  const tm = new RVTransportManager();
  tm.scene = scene;
  const registry = new NodeRegistry();
  const signalStore = new SignalStore();
  const deps: RuntimeNodeDeps = { registry, signalStore, scene, transportManager: tm };
  const template = new Mesh(new BoxGeometry(0.1, 0.1, 0.1), new MeshBasicMaterial());
  template.name = 'Part';
  template.position.set(5, 0, 5);
  template.userData.realvirtual = { MU: {}, TransportStopper: { ...STOPPER_FIELDS } };
  root.add(template);
  registry.registerNode('Root', root);
  registry.registerNode('Root/Part', template);
  constructComponentOnNode(deps, template, 'TransportStopper', { ...STOPPER_FIELDS });
  const sourceNode = new Object3D();
  sourceNode.name = 'Src';
  root.add(sourceNode);
  const source = new RVSource(sourceNode);
  const ctx = { registry, signalStore, scene, transportManager: tm, root } as unknown as ComponentContext;
  const internal = source as unknown as { _replicaCtx: ComponentContext; transportManager: RVTransportManager };
  internal._replicaCtx = ctx;
  internal.transportManager = tm;
  source.setTemplate(template);
  source.spawnParent = scene;
  tm.sources.push(source);
  return { scene, tm, source, template, executor: executorFor(deps, root) };
}

describe('fix 1 + 6: Source replicas follow every live clone, one resource per MU', () => {
  it('a DES visual (spawnMU, outside tm.mus) loses / regains its replica on remove / undo / redo', async () => {
    const rig = sourceRig();
    const visual = rig.source.spawnMU(true) as RVMovingUnit;
    expect(visual.isInstanced).toBe(false);
    expect(rig.tm.mus.includes(visual)).toBe(false);
    expect(stoppersOn(visual.node)).toHaveLength(1);

    const rm = removeOp('Root/Part');
    await rig.executor.applyForward(rm);
    expect(stoppersOn(visual.node)).toHaveLength(0);
    expect(rig.tm.stoppers.size).toBe(0);
    await rig.executor.applyInverse(rm);
    expect(stoppersOn(visual.node)).toHaveLength(1);
    expect(stoppersOn(visual.node)[0].carrier).toBe(visual);
    await rig.executor.applyForward(rm);
    expect(stoppersOn(visual.node)).toHaveLength(0);

    // DES despawn: the MU leaves the source's live-clone set with its slot.
    await rig.executor.applyInverse(rm);
    expect(rig.source.replicaCloneCount).toBe(1);
    rig.source.despawnMU(visual);
    expect(rig.source.replicaCloneCount).toBe(0);
    expect(rig.tm.stoppers.size).toBe(0);
  });

  it('repeated rebuilds keep the resource list of the MU constant', () => {
    const rig = sourceRig();
    const mu = rig.source.spawnMU(true) as RVMovingUnit;
    const owned = () => (mu as unknown as { _owned: unknown[] | null })._owned?.length ?? 0;
    const before = owned();
    for (let i = 0; i < 5; i++) rig.source.rebuildRuntimeReplicas();
    expect(owned()).toBe(before);
    expect(stoppersOn(mu.node)).toHaveLength(1);
    expect(rig.tm.stoppers.size).toBe(1);
    expect(rig.source.replicaCloneCount).toBe(1);
    mu.dispose();
    expect(rig.tm.stoppers.size).toBe(0);
    expect(rig.source.replicaCloneCount).toBe(0);
  });
});

// ─── Push geometry ─────────────────────────────────────────────────

function pushRig(): { tm: RVTransportManager; scene: Scene; axis: Object3D; stopper: RVTransportStopper } {
  const tm = new RVTransportManager();
  const scene = new Scene();
  tm.scene = scene;
  const axis = new Object3D();
  axis.position.set(0, 0.15, 0);
  scene.add(axis);
  const stopper = new RVTransportStopper(axis);
  stopper.Size.set(20, 100, 200);
  stopper.Push = true;
  stopper.init({ transportManager: tm } as never);
  return { tm, scene, axis, stopper };
}

describe('fix 2: a long sweep lines the parts up (contact chain)', () => {
  for (const reversed of [false, true]) {
    it(`two parts at x = 0.30 / 0.42, stopper 0 → 0.60 in one tick (candidate order ${reversed ? 'reversed' : 'natural'})`, () => {
      const { tm, scene, axis, stopper } = pushRig();
      const a = freeMU(tm, scene, 'a', 0.30);
      const b = freeMU(tm, scene, 'b', 0.42);
      if (reversed) tm.mus.reverse();
      tm.update(DT);
      axis.position.x = 0.6;
      tm.update(DT);
      expect(a.aabb.min.x - stopper.bounds.max.x).toBeCloseTo(PUSH_CONTACT_EPS, 6);
      expect(b.aabb.min.x - a.aabb.max.x).toBeCloseTo(PUSH_CONTACT_EPS, 6);
      expect(worldX(b) - worldX(a)).toBeGreaterThan(0.1 - 1e-6);
    });
  }

  it('three parts in one sweep keep their order and do not overlap', () => {
    const { tm, scene, axis, stopper } = pushRig();
    const parts = [0.2, 0.33, 0.5].map((x, i) => freeMU(tm, scene, `p${i}`, x));
    tm.mus.reverse();
    tm.update(DT);
    axis.position.x = 0.9;
    tm.update(DT);
    expect(parts[0].aabb.min.x).toBeGreaterThanOrEqual(stopper.bounds.max.x);
    for (let i = 1; i < parts.length; i++) {
      expect(parts[i].aabb.min.x).toBeGreaterThanOrEqual(parts[i - 1].aabb.max.x);
    }
  });
});

describe('fix 3: pass B sees fast parts on the grid path', () => {
  /** A stopper riding carrier C (+x belt) meets part T that its own belt moved −x by 1.7 m in the same tick. */
  function run(useGrid: boolean): { pushed: number; targetX: number } {
    const tm = new RVTransportManager();
    const scene = new Scene();
    tm.scene = scene;
    tm.bruteForceThreshold = useGrid ? 0 : 1e9;
    const belt = (minX: number, maxX: number, speed: number, dirX: number): RVTransportSurface => {
      const n = new Object3D();
      n.position.set((minX + maxX) / 2, 0, 0);
      scene.add(n);
      const s = new RVTransportSurface(n, AABB.fromHalfSize(n, new Vector3((maxX - minX) / 2, 0.1, 1)));
      s.TransportDirection.set(dirX, 0, 0);
      s.Radial = false;
      s.TextureScale = 1;
      s.HeightOffsetOverride = 0;
      s.Accumulate = false;
      s.reapplyConfig();
      s.initTransport();
      s.drive = { currentSpeed: speed, name: 'belt' } as unknown as RVTransportSurface['drive'];
      tm.surfaces.push(s);
      return s;
    };
    belt(-1, 1, 600, 1);   // carrier belt, +x 0.3 m per 0.5 s tick
    belt(1, 4, 3400, -1);  // part belt, −x 1.7 m per tick
    const carrier = freeMU(tm, scene, 'C', 0.6, 0.15);
    const axis = new Object3D();
    axis.position.set(0.145, 0, 0); // box x ∈ [0.735, 0.755] around C
    carrier.node.add(axis);
    const stopper = new RVTransportStopper(axis);
    stopper.Size.set(20, 100, 200);
    stopper.Push = true;
    stopper.carrier = carrier;
    stopper.init({ transportManager: tm } as never);
    const target = freeMU(tm, scene, 'T', 2.6, 0.15);
    tm.update(0.001); // history, nothing moves noticeably
    const x0 = worldX(target);
    tm.update(0.5);
    return { pushed: worldX(target) - (x0 - 1.7), targetX: worldX(target) };
  }

  it('grid and brute-force path give the same push', () => {
    const brute = run(false);
    const grid = run(true);
    expect(brute.pushed).toBeGreaterThan(0.01); // the part was really pushed back by the dog
    expect(grid.targetX).toBeCloseTo(brute.targetX, 9);
  });
});

// ─── Chain: Center edit, transform op, path wrap ──────────────────

function chainWithStopper(spline = straightSpline()): { h: ChainHarness; chain: RVChain } {
  const h = chainHarness({ spline });
  h.template.userData.realvirtual.TransportStopper = { ...STOPPER_FIELDS };
  constructComponentOnNode(h.deps, h.template, 'TransportStopper', { ...STOPPER_FIELDS });
  const data = h.chainExtras({ NumberOfElements: 1 });
  h.chain.userData.realvirtual = { Chain: data };
  const chain = constructComponentOnNode(h.deps, h.chain, 'Chain', data) as RVChain;
  return { h, chain };
}

/** One chain tick: drive step (mm), element pose, transport. */
function step(h: ChainHarness, chain: RVChain, mm: number): void {
  h.drive.currentPosition += mm;
  chain.updatePose();
  h.transportManager.update(DT);
}

describe('fix 4: geometry edits and transform ops are no motion', () => {
  it('Center.z 0 → 600 mm (setField op) moves the box past a part without pushing it, replicas included', async () => {
    const { h, chain } = chainWithStopper();
    const mu = freeMU(h.transportManager, h.scene, 'part', 0, 0, 0.3);
    const exec = executorFor(h.deps, h.root);
    step(h, chain, 5);
    step(h, chain, 5);
    const replica = stoppersOn(chain.elements[0])[0];
    await exec.applyForward(setFieldOp('Root/Chain/Carrier', 'Center', { x: 0, y: 0, z: 600 }, { x: 0, y: 0, z: 0 }));
    expect(replica.Center.z).toBe(600);
    step(h, chain, 5);
    expect(replica.bounds.min.z).toBeGreaterThan(worldZ(mu));
    expect(worldZ(mu)).toBe(0.3);
    // Undo: the box jumps back over the part — no push in −z either.
    await exec.applyInverse(setFieldOp('Root/Chain/Carrier', 'Center', { x: 0, y: 0, z: 600 }, { x: 0, y: 0, z: 0 }));
    step(h, chain, 5);
    expect(worldZ(mu)).toBe(0.3);
  });

  it('a transformNode op on the chain, its undo and its redo do not push', async () => {
    const { h, chain } = chainWithStopper();
    const mu = freeMU(h.transportManager, h.scene, 'part', 0, 0, 0.3);
    const exec = executorFor(h.deps, h.root);
    step(h, chain, 5);
    step(h, chain, 5);
    const op = transformOp('Root/Chain', [0, 0, 0], [0, 0, 0.6]);
    await exec.applyForward(op);
    step(h, chain, 5);
    expect(worldZ(mu)).toBe(0.3);
    await exec.applyInverse(op);
    step(h, chain, 5);
    expect(worldZ(mu)).toBe(0.3);
    await exec.applyForward(op);
    step(h, chain, 5);
    expect(worldZ(mu)).toBe(0.3);
    // Regular motion afterwards still pushes (history restored one tick later).
    await exec.applyInverse(op);
    for (let i = 0; i < 80; i++) step(h, chain, 5);
    const replica = stoppersOn(chain.elements[0])[0];
    expect(mu.aabb.min.z - replica.bounds.max.z).toBeCloseTo(PUSH_CONTACT_EPS, 6);
  });
});

describe('fix 5: the wrap of an open chain path is a jump, not a sweep', () => {
  it('an element leaving the end of a 2 m path does not sweep a part on the skipped stretch', () => {
    const { h, chain } = chainWithStopper(straightSpline(2));
    const replica = stoppersOn(chain.elements[0])[0];
    // The dog starts at 1.5 m, PAST a part at 1.0 m — the part lies
    // ahead of the wrap jump (end → start is a −z jump over it).
    const mu = freeMU(h.transportManager, h.scene, 'part', 0, 0, 1.0);
    h.drive.currentPosition = 1500;
    chain.updatePose();
    h.transportManager.update(DT);
    for (let i = 0; i < 22; i++) step(h, chain, 20); // 1.5 m → 1.94 m, moving away from the part
    expect(worldZ(mu)).toBe(1.0);
    expect(replica.bounds.min.z).toBeGreaterThan(1.8);
    for (let i = 0; i < 5; i++) step(h, chain, 20); // wraps past 2.0 → ~0.04
    expect(replica.bounds.max.z).toBeLessThan(0.2);
    expect(worldZ(mu)).toBe(1.0);
  });
});
