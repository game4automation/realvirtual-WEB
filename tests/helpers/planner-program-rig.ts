// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2592 test rig: a REAL `RvDocument` over the production scene executors
 * and a REAL `LayoutPlannerPlugin` (`_layout-planner-async-harness`), with IK
 * programs beside a placement whose robot lies in it. The caller owns the
 * hoisted `scene-store-singleton` mock and passes its setter.
 */

import { Group, Object3D, type Matrix4 } from 'three';
import { expect } from 'vitest';
import { setupPlanner, internals, flush, GLB_ENTRY, type PlannerHarness } from '../_layout-planner-async-harness';
import { RvDocument } from '../../src/core/ops/rv-document';
import type { RvOp, RvSceneOp } from '../../src/core/ops/rv-unified-ops';
import { applyForward, applyInverse } from '../../src/core/hmi/scene/rv-scene-executors';
import type { RVViewer } from '../../src/core/rv-viewer';
import { CommandRegistry, type ExecuteResult } from '../../src/core/hmi/rv-command-registry';
import { ensurePlannerCommandsRegistered } from '../../src/plugins/layout-planner/planner-commands';
import { NodeRegistry } from '../../src/core/engine/rv-node-registry';
import { RVIKPath } from '../../src/core/engine/rv-ik-path';
import { RVIKTarget } from '../../src/core/engine/rv-ik-target';
import { setNodeId } from '../../src/core/engine/rv-node-id';

export const AXIS = [10, 20, 30, 40, 50, 60];
const CATALOG_URL = 'test://plan2592-follow';

/** Hold the NEXT placement forward apply (composite or its transformPlacement child) until `release()` (gate finding 1: a delayed first apply). */
export interface ApplyGate {
  /** The release; `fail` makes the held apply throw it instead of applying (a refusal that arrives late). */
  hold(): (fail?: Error) => void;
  /** Resolves when the held apply has started (its op is planned and applying). Call right after hold(). */
  entered(): Promise<void>;
  /** Hold the NEXT placement INVERSE apply (a rollback / undo step) until the release; `entered` resolves when it started. */
  holdInverse(): { release: () => void; entered: Promise<void> };
}

export interface ProgramRig {
  harness: PlannerHarness; doc: RvDocument; reg: CommandRegistry; registry: NodeRegistry; gate: ApplyGate;
  id: string; root: Object3D; robot: Object3D; outsideRobot: Object3D;
  program: Object3D; child: Object3D; loose: Object3D; shared: Object3D; twin: Object3D;
  path: RVIKPath; other: RVIKPath; sibling: RVIKPath;
  tChild: RVIKTarget; tLoose: RVIKTarget; tShared: RVIKTarget; tTwin: RVIKTarget;
  /** Add a project node (optionally an IK point) and register it. */
  node(name: string, parent: Object3D, at: [number, number, number], ik?: boolean): Object3D;
  target(n: Object3D): RVIKTarget;
  /** Register every node created so far in the project document. */
  register(): void;
  ikPath(n: Object3D, robotNode: Object3D | null, targets: RVIKTarget[]): RVIKPath;
  place(x: number): Promise<{ id: string; root: Object3D }>;
  run(id: string, args: unknown): Promise<ExecuteResult>;
  settle(): Promise<void>;
  /** Make `viewer.emit` deliver to the listeners registered through `viewer.on`. */
  liveEvents(): void;
}

export async function bootProgramRig(setStore: (store: unknown) => void, opts: { nested?: boolean } = {}): Promise<ProgramRig> {
  const harness = setupPlanner();
  const lookup = harness.viewer.getPlugin.getMockImplementation();
  harness.viewer.getPlugin.mockImplementation(((id?: string) =>
    (id === 'layout-planner' ? harness.plugin : lookup?.(id))) as never);
  harness.plugin.store.addCatalogDirect(CATALOG_URL, { version: '1.0', name: 'plan2592', entries: [GLB_ENTRY] });
  harness.plugin.store.setDropToSurface(false);
  await internals(harness.plugin)._catalogsLoaded;
  await flush();

  let held: Promise<Error | undefined> | null = null;
  let onEnter: (() => void) | null = null;
  let heldInverse: { wait: Promise<void>; enter: () => void } | null = null;
  const gate: ApplyGate = {
    hold() {
      let release!: (fail?: Error) => void;
      held = new Promise<Error | undefined>(r => { release = r; });
      return (fail?: Error) => release(fail);
    },
    entered() { return new Promise<void>(r => { onEnter = r; }); },
    holdInverse() {
      let release!: () => void, enter!: () => void;
      const wait = new Promise<void>(r => { release = r; });
      const entered = new Promise<void>(r => { enter = r; });
      heldInverse = { wait, enter };
      return { release: () => release(), entered };
    },
  };
  const ctx = { viewer: harness.viewer as unknown as RVViewer };
  const placementKind = (op: RvOp): boolean => op.kind === 'composite' || op.kind === 'transformPlacement';
  const doc = new RvDocument({
    id: 'plan-2592-follow', name: 'follow', mode: 'scene',
    executor: {
      applyForward: async (op: RvOp) => {
        if (held && placementKind(op)) {
          const h = held; held = null; onEnter?.(); onEnter = null;
          const fail = await h;
          if (fail) throw fail;
        }
        return applyForward(op as RvSceneOp, ctx);
      },
      applyInverse: async (op: RvOp) => {
        if (heldInverse && placementKind(op)) { const h = heldInverse; heldInverse = null; h.enter(); await h.wait; }
        return applyInverse(op as RvSceneOp, ctx);
      },
      // The transform-commit participants (K11) need the executor to resolve nodes.
      resolveNode: (path: string) => harness.viewer.registry.getNode(path) ?? null,
    },
  });
  setStore({
    applyOp: (op: RvOp) => doc.applyOp(op),
    applyPlanned: <T>(plan: () => { op: RvOp | null; result: T }, o?: { ownEntry?: boolean }) => doc.applyPlanned(plan, o),
    withTransaction: <T>(label: string, fn: () => T | Promise<T>, o?: Parameters<RvDocument['withTransaction']>[2]) =>
      doc.withTransaction(label, fn, o),
    undo: () => doc.undo(), redo: () => doc.redo(),
    canUndo: () => doc.canUndo(), canRedo: () => doc.canRedo(),
    describeUndo: () => doc.describeUndo(), describeRedo: () => doc.describeRedo(),
    subscribe: () => () => {},
    // plan-2592 1b: like the SceneStore, the facade exposes its document (isolated placement jobs).
    document: doc,
  });
  const reg = new CommandRegistry();
  ensurePlannerCommandsRegistered(reg);
  const run = (id: string, args: unknown) => reg.execute(id, args, { origin: 'mcp', viewer: harness.viewer as unknown as RVViewer });
  const settle = async (): Promise<void> => { await doc.whenIdle?.(); await flush(); await doc.whenIdle?.(); await flush(); };
  const place = async (x: number) => {
    const r = await run('layout.place', { catalogId: GLB_ENTRY.id, x, y: 0, z: 0, onto: null });
    const id = (r as { value: { id: string } }).value.id;
    await settle();
    return { id, root: harness.plugin.getPlacedRootById(id)! };
  };
  const { id, root } = await place(0);
  let mount: Object3D = root;
  if (opts.nested) {
    const socket = new Group(); socket.name = 'Socket'; root.add(socket);
    const inner = new Group(); inner.name = 'Inner'; socket.add(inner); mount = inner;
  }
  const robot = new Object3D(); robot.name = 'Robot'; robot.position.set(0.2, 0, 0); mount.add(robot);
  const outsideRobot = new Object3D(); outsideRobot.name = 'OtherRobot'; harness.viewer.scene.add(outsideRobot);

  const registry = harness.viewer.registry;
  const scene = harness.viewer.scene;
  const created: Object3D[] = [];
  let pending = false;
  const node = (name: string, parent: Object3D, at: [number, number, number], ik = false): Object3D => {
    const n = new Object3D(); n.name = name;
    // Components first: setNodeId stamps the id INTO userData.realvirtual.
    if (ik) n.userData.realvirtual = { IKTarget: { AxisPos: [...AXIS], ExternalAxisPos: 125 } };
    setNodeId(n, `id-${name}`);
    n.position.set(...at); parent.add(n);
    created.push(n); pending = true;
    return n;
  };
  /** The project document owns every created node (its NodeId address, occurrence ''). */
  const ensureRegistered = (): void => {
    if (!pending) return;
    pending = false;
    registry.registerDocument(scene);
    for (const n of created) if (n.parent) registry.registerNode(NodeRegistry.computeNodePath(n), n);
  };
  const target = (n: Object3D): RVIKTarget => {
    ensureRegistered();
    const t = new RVIKTarget(n); registry.register('IKTarget', registry.getPathForNode(n)!, t); return t;
  };
  const robotStub = (n: Object3D) => ({ node: n, getAxisDrives: () => [], externalAxisDeclared: () => false });
  const ikPath = (n: Object3D, robotNode: Object3D | null, targets: RVIKTarget[]): RVIKPath => {
    ensureRegistered();
    const p = new RVIKPath(n);
    (p as unknown as { _robot: unknown })._robot = robotNode ? robotStub(robotNode) : null;
    (p as unknown as { _path: RVIKTarget[] })._path = targets;
    registry.register('IKPath', registry.getPathForNode(n)!, p);
    return p;
  };

  // Project-document nodes beside the placement: the program, a point under it,
  // a point at the document root, a point shared with an unbound program, and a
  // point shared with a second program bound to the SAME placement.
  const program = node('Program1', scene, [1, 0, 0]);
  const child = node('Point1', program, [0.5, 0.1, 0], true);
  const loose = node('Point2', scene, [2, 0.3, 1], true);
  const shared = node('Shared', scene, [3, 0.2, 0], true);
  const twin = node('Twin', scene, [1.5, 0.4, -1], true);
  const otherProgram = node('Program2', scene, [5, 0, 0]);
  const siblingProgram = node('Program3', scene, [6, 0, 0]);
  const tChild = target(child), tLoose = target(loose), tShared = target(shared), tTwin = target(twin);
  const path = ikPath(program, robot, [tChild, tLoose, tShared, tTwin]);
  const other = ikPath(otherProgram, outsideRobot, [tShared]);
  const sibling = ikPath(siblingProgram, robot, [tTwin]);
  ensureRegistered();
  scene.updateMatrixWorld(true);
  for (const n of [program, child, loose, shared, twin]) expect(registry.docOccurrenceOf(n)).toBe('');

  const liveEvents = (): void => {
    harness.viewer.emit.mockImplementation(((event: string, data: unknown) => {
      for (const [e, fn] of harness.viewer.on.mock.calls as unknown as Array<[string, (d: unknown) => void]>) {
        if (e === event) fn(data);
      }
    }) as never);
  };
  return { harness, doc, reg, registry, gate, id, root, robot, outsideRobot, program, child, loose, shared, twin,
    path, other, sibling, tChild, tLoose, tShared, tTwin, node, target, register: ensureRegistered, ikPath, place, run, settle, liveEvents };
}

export const world = (n: Object3D): Matrix4 => { n.updateWorldMatrix(true, false); return n.matrixWorld.clone(); };
export function expectMatrix(actual: Matrix4, expected: Matrix4): void {
  actual.elements.forEach((v, i) => expect(v).toBeCloseTo(expected.elements[i], 6));
}
/** World poses before, and the placement's world motion `D`, for a step done by `act`. */
export async function moved(rig: ProgramRig, nodes: Object3D[], act: () => Promise<unknown> | unknown, root = rig.root) {
  const before = new Map(nodes.map(n => [n, world(n)]));
  const rootBefore = world(root);
  await act(); await rig.settle();
  const D = world(root).multiply(rootBefore.invert());
  return { before, D };
}
