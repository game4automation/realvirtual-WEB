// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2522 Phase 0: freeze the public collision path before adding the candidate port.
 * Inputs are fixed; the JSON contains semantics, never clocks, object ids or MU ids.
 * Record explicitly with RV_UPDATE_GOLDEN=1; ordinary runs only read and compare.
 */
import { describe, expect, it } from 'vitest';
import { commands } from 'vitest/browser';
import { Group, Object3D, Scene, Vector3 } from 'three';
import { BakeRegistry } from '../src/core/engine/rv-bake-registry';
import { applySchema } from '../src/core/engine/rv-component-registry';
import {
  bodyPairKey, RVCollisionManager, SIGNAL_RESET_COLLISIONS,
  type CollisionBody, type CollisionMU,
} from '../src/core/engine/rv-collision-manager';
import { checkPose, type PoseAxis } from '../src/core/engine/rv-collision-pose-check';
import { SignalStore } from '../src/core/engine/rv-signal-store';
import { RVSource } from '../src/core/engine/rv-source';
import { __resetCollisionAlertStore } from '../src/core/hmi/collision-alert-store';
import { clearCollisionOverlapProblems, getProblems } from '../src/core/hmi/problems-store';
import {
  bakeCollisionScene, bodyNode, boxMesh, COLLISION_UBER, FakeHighlightHost, FakeMU, plainGroup,
} from './collision-fixture';
import { bakeTree } from './fixtures/bake-fixture';

declare module 'vitest/browser' {
  interface BrowserCommands {
    collisionLegacyGolden(rendered?: string): Promise<{ writeEnabled: boolean; json: string | null }>;
  }
}

const DT = 1 / 60;
const Y = new Vector3(0, 1, 0);
const compare = (a: string, b: string): number => a < b ? -1 : a > b ? 1 : 0;

/** All projection code stays here. Public accessors are the same as the collision suites. */
function recorder(manager: RVCollisionManager) {
  const store = new SignalStore();
  manager.attachSignals(store);
  const muNames = new Map<CollisionMU, string>();
  const stages: unknown[] = [];
  let ticks = 0;
  const bodyKey = (body: CollisionBody): string => {
    if (body.kind === 'node') return body.key;
    const name = body.mu && muNames.get(body.mu);
    if (!name) throw new Error('Every golden MU must have a semantic fixture name');
    return `mu:${name}`;
  };
  const key = (raw: string): string => {
    const body = manager.bodies.find(b => b.key === raw);
    if (!body) throw new Error(`Golden references an unknown body: ${raw}`);
    return bodyKey(body);
  };
  // checkPose nearest operands are display labels (falling back to body keys).
  const nearestKey = (raw: string): string => {
    const matches = manager.bodies.filter(b => (b.label || b.key) === raw);
    expect(matches, `Golden nearest operand must resolve uniquely: ${raw}`).toHaveLength(1);
    return bodyKey(matches[0]);
  };
  const pairKey = (raw: string): string => {
    const parts = raw.split('\0');
    expect(parts).toHaveLength(2);
    return bodyPairKey(key(parts[0]), key(parts[1]));
  };
  const snapshot = () => ({
    bodies: manager.bodies.map(b => ({ key: bodyKey(b), role: b.role, parts: b.parts.length }))
      .sort((a, b) => compare(a.key, b.key)),
    // Preserve candidate order and role orientation; sorting this list would conceal regressions.
    candidates: manager.pairs.map(p => ({
      key: pairKey(p.pairKey),
      roles: [manager.bodies[p.i].role, manager.bodies[p.j].role],
      state: manager.pairStateOf(manager.bodies[p.i].key, manager.bodies[p.j].key),
    })),
    activeHits: manager.activePairs.map(p => bodyPairKey(key(p.aKey), key(p.bKey))).sort(compare),
    suppressed: [...manager.suppressedPairKeys].map(pairKey).sort(compare),
    signals: [...store.getAll()].map(([name, value]) => ({ name, type: store.getType(name), value }))
      .sort((a, b) => compare(a.name, b.name)),
    problems: getProblems().filter(p => p.code.startsWith('collision-')).map(p => {
      // Legacy Problems aggregate pairs as display labels, without structured body keys.
      // Resolve those labels against this fixture; never persist their MU numeric labels.
      const involved = new Set<string>();
      for (const candidate of manager.pairs) {
        const a = manager.bodies[candidate.i], b = manager.bodies[candidate.j];
        if (p.detail.includes(`${a.label} (${a.role}) ↔ ${b.label} (${b.role})`)
          || p.detail.includes(`${b.label} (${b.role}) ↔ ${a.label} (${a.role})`)) {
          involved.add(bodyKey(a)); involved.add(bodyKey(b));
        }
      }
      if (p.nodePath) involved.add(key(p.nodePath));
      expect(involved.size, `Unresolved collision problem ${p.code}`).toBeGreaterThan(0);
      return { code: p.code, severity: p.severity, bodyKeys: [...involved].sort(compare) };
    }).sort((a, b) => compare(a.code, b.code)),
  });
  return {
    store, stages, muNames, snapshot,
    capture(label: string) { stages.push({ label, ticks, ...snapshot() }); },
    tick(label: string, count = 1) {
      for (let i = 0; i < count; i++) { manager.update(DT); ticks++; }
      this.capture(label);
    },
    reset(label: string) {
      store.set(SIGNAL_RESET_COLLISIONS, false);
      store.set(SIGNAL_RESET_COLLISIONS, true);
      this.capture(label);
      expect(manager.activePairs).toHaveLength(0);
    },
    probe(robot: Object3D, axis: PoseAxis, value: number) {
      const before = snapshot();
      const transforms: unknown[] = [];
      let root = robot;
      while (root.parent) root = root.parent;
      const readTransforms = () => {
        const rows: unknown[] = [];
        root.traverse(n => rows.push({
          position: n.position.toArray(), quaternion: n.quaternion.toArray(), scale: n.scale.toArray(),
          matrix: [...n.matrix.elements], world: [...n.matrixWorld.elements], dirty: n.matrixWorldNeedsUpdate,
        }));
        return rows;
      };
      transforms.push(...readTransforms());
      const result = checkPose(manager, robot, [axis], [value]);
      expect(result.status).toBe('ok');
      if (result.status !== 'ok') throw new Error(result.hint);
      expect(snapshot()).toEqual(before);
      expect(readTransforms()).toEqual(transforms);
      return {
        value, status: result.status, collided: result.collided,
        // Legacy checkPose returns the first hit, not an exhaustive hit list.
        hits: result.pair ? [bodyPairKey(key(result.pair.a), key(result.pair.b))].sort(compare) : [],
        roles: result.pair?.roles ?? null,
        minGapMm: result.minGapMm, minGapKind: result.minGapKind,
        minGapMovingMm: result.minGapMovingMm, minGapMovingKind: result.minGapMovingKind,
        nearest: result.nearest ? bodyPairKey(nearestKey(result.nearest.a), nearestKey(result.nearest.b)) : null,
        nearestMoving: result.nearestMoving ? bodyPairKey(nearestKey(result.nearestMoving.a), nearestKey(result.nearestMoving.b)) : null,
        skippedOtherRobots: result.skippedOtherRobots,
      };
    },
  };
}

/** Each scenario owns reporting state, just as after a model change. */
async function isolated<T>(run: (own: (manager: RVCollisionManager) => void) => Promise<T>): Promise<T> {
  __resetCollisionAlertStore();
  clearCollisionOverlapProblems();
  const managers: RVCollisionManager[] = [];
  try { return await run(manager => managers.push(manager)); }
  finally {
    for (const manager of managers) manager.dispose();
    clearCollisionOverlapProblems();
    __resetCollisionAlertStore();
  }
}

async function plainRoles() {
  return isolated(async own => {
    // Same posed boxes as rv-collision-pose-check.test.ts, with extra roles to pin pair ordering.
    const s = await bakeCollisionScene(plainGroup('Asset',
      bodyNode('Robot', { role: 'Robot', mover: true, pos: [1, 0, 0], size: [1.2, 1, 0.8] }),
      bodyNode('Block', { role: 'Environment', mover: true, at: [1.8, 0.17, 0.13] }),
      bodyNode('Tool', { role: 'Tool', at: [20, 0, 0] }),
      bodyNode('OtherBlock', { role: 'Environment', at: [30, 0, 0] }),
    ));
    own(s.manager);
    const r = recorder(s.manager), robot = s.node('Robot');
    for (const [name, role] of [['Robot', 'Robot'], ['Block', 'Environment'], ['Tool', 'Tool'], ['OtherBlock', 'Environment']] as const) {
      s.manager.register(s.node(name), role);
    }
    const base = robot.position.clone();
    const axis: PoseAxis = { node: robot, computePoseTransform(value, p, q) {
      p.copy(base); q.setFromAxisAngle(Y, value * Math.PI / 180); return true;
    } };
    robot.quaternion.setFromAxisAngle(Y, Math.PI);
    r.tick('apart');
    const poses = [r.probe(robot, axis, 0), r.probe(robot, axis, 180)];
    expect(poses.map(p => p.collided)).toEqual([true, false]);
    robot.quaternion.identity(); r.tick('contact', 2);
    expect(s.manager.activePairs).toHaveLength(1);
    robot.quaternion.setFromAxisAngle(Y, Math.PI); r.tick('apart-but-latched', 2);
    expect(s.manager.activePairs).toHaveLength(1);
    r.reset('reset-while-apart'); r.tick('still-apart');
    robot.quaternion.identity(); r.tick('contact-again');
    r.reset('reset-inside-contact'); r.tick('relatched');
    expect(s.manager.activePairs).toHaveLength(1);
    return { stages: r.stages, poses };
  });
}

async function quietOverlap(moving: boolean) {
  return isolated(async own => {
    const s = await bakeCollisionScene(plainGroup('Asset',
      bodyNode('Machine', { role: 'Machine' }),
      bodyNode('Other', { role: 'Environment', mover: moving, at: [0.5, 0.2, 0.1] }),
    ));
    own(s.manager);
    const r = recorder(s.manager);
    s.manager.register(s.node('Machine'), 'Machine'); s.manager.register(s.node('Other'), 'Environment');
    r.tick('initial-overlap', 2);
    expect(s.manager.activePairs).toHaveLength(0);
    expect(getProblems().some(p => p.code === (moving ? 'collision-start-overlap' : 'collision-authored-overlap'))).toBe(true);
    if (moving) {
      s.node('Other').position.set(5, 0, 0); r.tick('separated');
      s.node('Other').position.set(0.5, 0.2, 0.1); r.tick('contact-after-separation');
      expect(s.manager.activePairs).toHaveLength(1);
    }
    r.reset('reset'); r.tick('after-reset');
    return { stages: r.stages };
  });
}

async function muScenario(held: boolean) {
  return isolated(async own => {
    const s = await bakeCollisionScene(plainGroup('Asset', bodyNode('Machine', { role: 'Machine', size: [2, 2, 2] })));
    own(s.manager);
    s.manager.register(s.node('Machine'), 'Machine');
    const r = recorder(s.manager);
    const node = new Object3D(); node.name = 'SpawnedPart';
    node.add(boxMesh({ name: 'PartMesh', size: [0.5, 0.5, 0.5] })); s.scene.add(node);
    const mu = new FakeMU(17, node, new Vector3(0.25, 0.25, 0.25), false);
    const collisionMU = mu as unknown as CollisionMU;
    r.muNames.set(collisionMU, 'SpawnedPart');
    mu.moveTo(0, 8, 0);
    const source = new RVSource(new Object3D());
    applySchema(source as unknown as Record<string, unknown>, RVSource.schema, { CollisionRoleForMUs: 'Workpiece' });
    r.tick('before-spawn');
    // Same lifecycle seam and FakeMU as rv-collision-mu.test.ts; role comes from the Source schema.
    s.manager.onMUSpawned(collisionMU, source.CollisionRoleForMUs);
    r.tick('spawned-apart');
    expect(s.manager.bodies.find(b => b.kind === 'mu')?.role).toBe('Workpiece');
    if (held) {
      const gripper = new Object3D(); gripper.name = 'Gripper'; gripper.position.set(0, 5, 0);
      gripper.add(boxMesh({ name: 'Jaw', size: [0.4, 0.4, 0.4] })); s.scene.add(gripper);
      s.manager.register(gripper, 'Tool'); r.tick('gripper-registered');
      // Grip legitimately reparents a clone MU; baked chunks and pick data stay untouched.
      gripper.attach(node); s.manager.invalidate(); r.tick('held');
      const gripBody = s.manager.bodies.find(b => b.root === gripper)!;
      const muBody = s.manager.bodies.find(b => b.mu === collisionMU)!;
      expect(s.manager.pairStateOf(gripBody.key, muBody.key)).toBeNull();
      // Carry the held part through the machine while the jaw stays outside it.
      gripper.position.set(1.1, -3.9, 0.1); r.tick('held-part-contact', 2);
      expect(s.manager.activePairs.length).toBeGreaterThan(0);
      r.reset('held-reset'); r.tick('held-relatched');
      s.scene.attach(node); s.manager.invalidate(); r.tick('released');
    } else {
      mu.moveTo(1.1, 0.1, 0.05); r.tick('contact', 2);
      expect(s.manager.activePairs).toHaveLength(1);
      mu.moveTo(5, 0, 0); r.tick('apart-but-latched');
      r.reset('reset'); r.tick('after-reset');
      s.manager.onMURemoved(collisionMU); r.tick('removed');
    }
    return { CollisionRoleForMUs: source.CollisionRoleForMUs, stages: r.stages };
  });
}

async function placements() {
  return isolated(async own => {
    // Two instances of ONE baked asset, as in rv-collision-placement.test.ts.
    const baked = await bakeTree(plainGroup('Station', bodyNode('Table', { role: 'Machine', size: [2, 0.2, 2] })),
      { uber: COLLISION_UBER, destructive: true, assetId: 'legacy-station' });
    const scene = new Scene(), registry = new BakeRegistry(), manager = new RVCollisionManager();
    own(manager); manager.setGeometrySource(registry); manager.setHighlightHost(new FakeHighlightHost());
    const r = recorder(manager);
    const roots = ['StationA', 'StationB'].map((name, i) => {
      const root = new Group(); root.name = name; root.position.x = i * 10; scene.add(root);
      registry.instantiate(baked, root);
      const table = root.getObjectByName('Table');
      if (!table) throw new Error('Table did not survive the bake');
      manager.register(table, 'Machine'); return root;
    });
    const probe = new Object3D(); probe.name = 'Probe'; probe.position.set(0, 5, 0);
    probe.add(boxMesh({ name: 'ProbeMesh', size: [0.3, 0.3, 0.3] })); scene.add(probe);
    scene.updateMatrixWorld(true); manager.register(probe, 'Robot'); r.tick('apart');
    const tables = manager.bodies.filter(b => b.role === 'Machine');
    expect(tables).toHaveLength(2);
    expect(tables[0].parts[0].mesh.geometry).toBe(tables[1].parts[0].mesh.geometry);
    expect(tables[0].key).not.toBe(tables[1].key);
    probe.position.set(10.3, 0.1, 0.2); r.tick('station-b-contact', 2);
    expect(manager.activePairs).toHaveLength(1);
    expect(manager.activePairs[0].aKey + manager.activePairs[0].bKey).toContain(roots[1].name);
    probe.position.set(0.3, 0.1, 0.2); r.tick('station-a-contact');
    expect(manager.activePairs).toHaveLength(2);
    r.reset('reset'); r.tick('station-a-relatched');
    return { stages: r.stages };
  });
}

async function machining() {
  return isolated(async own => {
    const s = await bakeCollisionScene(plainGroup('Asset',
      bodyNode('Workpiece', { role: 'Workpiece' }),
      bodyNode('Cutter', { role: 'Cutter', mover: true, at: [5, 0, 0] }),
    ));
    own(s.manager);
    const r = recorder(s.manager), cutter = s.node('Cutter'), workpiece = s.node('Workpiece');
    s.manager.register(workpiece, 'Workpiece'); s.manager.register(cutter, 'Cutter'); r.tick('apart');
    s.manager.setMachiningAssociation('legacy-cut', cutter, workpiece, true);
    cutter.position.set(0.5, 0.2, 0.1); r.tick('spindle-on-contact', 2);
    expect(s.manager.activePairs).toHaveLength(0);
    expect(s.manager.suppressedPairKeys.size).toBe(1);
    s.manager.setMachiningAssociation('legacy-cut', cutter, workpiece, false); r.tick('spindle-off-contact');
    expect(s.manager.activePairs).toHaveLength(1);
    r.reset('reset-inside-contact'); r.tick('relatched');
    s.manager.setMachiningAssociation('legacy-cut', cutter, workpiece, true); r.capture('spindle-on-unlatches');
    expect(s.manager.activePairs).toHaveLength(0);
    r.tick('still-suppressed');
    return { stages: r.stages };
  });
}

describe('legacy collision semantic golden (plan-2522 F0)', () => {
  it('matches the frozen bodies, ordered pairs, latches, signals, Problems and pose results', async () => {
    // Read first: a missing fixture must fail clearly without attempting to record it.
    const reference = await commands.collisionLegacyGolden();
    const actual = {
      version: 1, dt: DT,
      scenarios: {
        plainRoles: await plainRoles(),
        authoredOverlap: await quietOverlap(false),
        startOverlap: await quietOverlap(true),
        muSpawn: await muScenario(false),
        grip: await muScenario(true),
        placements: await placements(),
        machining: await machining(),
      },
    };
    if (reference.writeEnabled) {
      const written = await commands.collisionLegacyGolden(JSON.stringify(actual, null, 2) + '\n');
      expect(JSON.parse(written.json!)).toEqual(actual);
    } else {
      if (reference.json === null) throw new Error('run once with RV_UPDATE_GOLDEN=1');
      expect(actual).toEqual(JSON.parse(reference.json));
    }
  }, 60_000);
});
