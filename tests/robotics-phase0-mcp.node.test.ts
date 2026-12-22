// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { Object3D } from 'three';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { robotEditorRig } from './helpers/robot-point-editor-rig';
import { robotToolsViewer } from './helpers/robot-fk-oracle';
import type { LoadResult } from '../src/core/engine/rv-scene-loader';
import { McpRobotTools, createIkCommandDescriptors } from '../src/plugins/mcp-bridge/rv-mcp-robot-tools';
import { CommandRegistry, commandRegistry } from '../src/core/hmi/rv-command-registry';
import { commandResultJson } from '../src/core/hmi/rv-command-context';
import { ikSolverRegistry } from '../src/core/engine/rv-ik-solver';
import { resetProblemsForTests } from '../src/core/hmi/problems-store';
import { setActiveEditTarget } from '../src/core/hmi/rv-edit-target';
import { SceneStore } from '../src/core/hmi/scene/scene-store';
import { setSceneStore } from '../src/core/hmi/scene/scene-store-ref';
import { registerRobotProgramSource } from '../src/core/robot-program/rv-robot-program-source';
import { exportProgram } from './helpers/robotics-phase0-export';
import { RVIKTarget } from '../src/core/engine/rv-ik-target';
import { setNodeId } from '../src/core/engine/rv-node-id';
import { getProjectStore } from '../src/core/project/project-store';
import type { ProjectBackend } from '../src/core/project/backends/project-backend';
import { McpCommandTools } from '../src/plugins/mcp-bridge/rv-mcp-command-tools';

let f: ReturnType<typeof robotEditorRig>;
let registry: CommandRegistry;
let store: SceneStore | undefined;
let releaseSource: (() => void) | undefined;
const releaseCommands: (() => void)[] = [];
beforeEach(() => {
  resetProblemsForTests();
  vi.spyOn(Date, 'now').mockReturnValue(1_800_000_000_000);
  vi.spyOn(performance, 'now').mockReturnValue(1000);
  f = robotEditorRig();
  Object.assign(window, { setTimeout, clearTimeout });
  const real = robotToolsViewer({ registry: f.registry, signalStore: f.signalStore } as LoadResult, f.scene);
  Object.assign(f.viewer, { currentModelRoot: f.scene, documentOpenId: 'phase0', runtime: { isAttached: true },
    markRenderDirty: real.markRenderDirty, markShadowsDirty: real.markShadowsDirty,
    createComponentNode: real.createComponentNode, removeComponentNode: real.removeComponentNode, rebuildIKPaths: real.rebuildIKPaths });
  const extra = new Object3D(); extra.name = 'TargetExtra'; setNodeId(extra, 'phase0-extra'); f.scene.add(extra);
  extra.userData.realvirtual = { ...extra.userData.realvirtual, IKTarget: { AxisPos: [2, 3, 4, 5, 6, 7] } };
  f.registry.registerNode('TargetExtra', extra);
  const target = new RVIKTarget(extra); target.AxisPos = [2, 3, 4, 5, 6, 7];
  f.registry.register('IKTarget', 'TargetExtra', target);
  f.registry.registerDocument(f.scene);
  f.robots[0].path.node.userData.realvirtual.IKPath.Path.push({ type: 'ComponentReference', componentType: 'IKTarget', address: f.registry.getAddressForNode(extra) });
  f.viewer.rebuildIKPaths();
  const nodes: Object3D[] = []; f.scene.traverse(n => nodes.push(n));
  f.registry.setGltfNodeIndices(new Map(nodes.map((n, i) => [n, i])), nodes.map(n => n.name));
  new McpRobotTools(() => f.viewer, { registerCommands: false });
  registry = new CommandRegistry();
  for (const d of createIkCommandDescriptors()) { registry.register(d); releaseCommands.push(commandRegistry.register(d)); }
  releaseSource = registerRobotProgramSource({ id: 'phase0-fixture', build: async () => exportProgram('valid') });
});
afterEach(() => {
  releaseSource?.(); store?.dispose(); store = undefined;
  releaseCommands.splice(0).reverse().forEach(off => off());
  setSceneStore(null as unknown as SceneStore); setActiveEditTarget(null);
  f?.dispose(); ikSolverRegistry.register(null); ikSolverRegistry.resetLiveSolveClaims();
  resetProblemsForTests(); vi.restoreAllMocks(); vi.unstubAllGlobals();
});

function argsFor(command: string): Record<string, unknown> {
  const r = f.robots[0];
  const targetPath = f.registry.getPathForNode(r.target.node)!;
  const pathPath = f.registry.getPathForNode(r.path.node)!;
  if (command === 'ik.target.add') return { pathPath, name: 'AddedPoint' };
  if (command === 'ik.target.set') return { targetPath, fieldsJson: '{"WaitForSeconds":0.5}' };
  if (command === 'ik.target.solve') return { targetPath };
  if (command === 'ik.target.reorder') return { pathPath, fromIndex: 0, toIndex: 1 };
  if (command === 'ik.target.remove') return { targetPath, keepNode: true };
  if (command === 'ik.target.setGrip') return { targetPath, gripPath: null };
  if (command === 'ik.robot.rig') return { path: f.registry.getPathForNode(r.robot.node)!, wristType: 'NonSpherical' };
  if (command === 'ik.program.export') return { pathPath, vendor: 'abb-rapid', source: 'phase0-fixture' };
  return { pathPath };
}

function golden(id: string, observed: unknown) {
  const file = resolve(__dirname, `fixtures/robotics-phase0-mcp/${id}.json`);
  const wire = JSON.parse(JSON.stringify(observed));
  if (process.env.RV_PHASE0_RECORD_NEW === '1' && !existsSync(file)) {
    mkdirSync(resolve(file, '..'), { recursive: true }); writeFileSync(file, JSON.stringify(wire, null, 2) + '\n', { flag: 'wx' });
  }
  expect(wire).toEqual(JSON.parse(readFileSync(file, 'utf8')));
}

async function observe(command: string, args: Record<string, unknown>, stale = false) {
  if (command === 'ik.target.remove' && !store) openStore();
  const captured = registry.captureContext(f.viewer);
  // Freeze the creation id here so the checked-in resolved argument envelope is deterministic.
  const input = command === 'ik.target.add' ? { ...args, nodeId: 'phase0-added' } : args;
  const prepared = await registry.prepare(command, captured, input, f.viewer);
  const pending = registry.execute(command, prepared.ok ? prepared.args : args, {
    viewer: f.viewer, context: captured, origin: 'mcp', isCurrent: () => !stale,
  });
  if (command === 'ik.path.run' && !stale && args.pathPath !== 'Missing') {
    for (let i = 0; i < 50 && !f.robots[0].path.PathIsActive; i++) await new Promise(r => setTimeout(r, 1));
    for (let i = 0; i < 10_000 && f.robots[0].path.PathIsActive; i++) {
      f.robots[0].path.fixedUpdate(0.01); f.robots[0].drives.forEach(d => d.update(0.01));
    }
  }
  const result = await pending;
  return { prepared, registry: result, public: JSON.parse(commandResultJson(result)) };
}

function openStore() {
  store = new SceneStore(f.viewer); setSceneStore(store);
  // No backend I/O: supply the Save authority facts of an open writable scene.
  const snapshot = store.getSnapshot();
  vi.spyOn(store, 'getSnapshot').mockReturnValue({ ...snapshot, draft: { id: 'phase0' } } as ReturnType<SceneStore['getSnapshot']>);
  vi.spyOn(store, 'isTransient').mockReturnValue(false);
  vi.spyOn(getProjectStore(), 'getBackend').mockReturnValue({ kind: 'folder', writable: true } as ProjectBackend);
}

const commands = ['ik.target.add', 'ik.target.set', 'ik.target.solve', 'ik.target.reorder', 'ik.target.remove',
  'ik.target.setGrip', 'ik.robot.rig', 'ik.path.check', 'ik.program.export', 'ik.path.run'] as const;
describe('plan-2555 phase0 full command values, registry results and resolved macro args', () => {
  for (const command of commands) {
    if (command !== 'ik.path.run') it(`${command}: web_execute wire envelope`, async () => {
      if (command === 'ik.target.remove') openStore();
      const wire = JSON.parse(await new McpCommandTools(() => f.viewer).webExecute(command, JSON.stringify(argsFor(command))));
      expect(wire.ok, JSON.stringify(wire)).toBe(true);
      golden(`${command}-wire`, wire);
    });
    it(`${command}: success`, async () => {
      const observed = await observe(command, argsFor(command));
      expect(observed.registry.ok, JSON.stringify(observed)).toBe(true);
      if (observed.registry.ok && command !== 'ik.path.check' && command !== 'ik.path.run') expect((observed.registry.value as { ok: boolean }).ok).toBe(true);
      if (command === 'ik.path.run') expect(observed.public.finished).toBe(true);
      golden(`${command}-success`, observed);
    });
    it(`${command}: stale dispatch`, async () => {
      const observed = await observe(command, argsFor(command), true);
      expect(observed.registry).toMatchObject({ ok: false, kind: 'stale' });
      golden(`${command}-stale`, observed);
    });
    it(`${command}: registry/public refusal`, async () => {
      const args = { ...argsFor(command), targetPath: 'Missing', pathPath: 'Missing', path: 'Missing',
        vendor: 'Missing', fromIndex: -1, gripPath: 'Missing' };
      const observed = await observe(command, args);
      expect(observed.registry.ok).toBe(false);
      expect(observed.public).toHaveProperty('error');
      golden(`${command}-refused`, observed);
    });
  }

  for (const command of ['ik.target.add', 'ik.target.set', 'ik.target.solve']) {
    it(`${command}: invalid frozen rail data retains the resolver and public failure shapes`, async () => {
      const args = { ...argsFor(command), railFrozen: { broken: true } };
      const observed = await observe(command, args);
      expect(observed.prepared.ok).toBe(false);
      expect(observed.public).toHaveProperty('error');
      golden(`${command}-frozen`, observed);
    });
    for (const kind of ['unreachable', 'limits'] as const) it(`${command}: ${kind}`, async () => {
      const angles = kind === 'limits' ? [180, 180, 180, 180, 180, 180] : null;
      ikSolverRegistry.register({ tier: 'pro', maxRobots: 8, canBlend: false, solvePieper: () => [],
        solveCobot: () => angles ? [{ angles, reachable: true }] : [] });
      if (kind === 'limits') for (const drive of f.robots[0].drives) { drive.UseLimits = true; drive.LowerLimit = -1; drive.UpperLimit = 1; }
      const args = { ...argsFor(command), ...(command === 'ik.target.set' ? { positionJson: '[0.2,0.3,0.4]' } : {}) };
      const observed = await observe(command, args);
      golden(`${command}-${kind}`, observed);
      expect(observed.public.ok === false || 'error' in observed.public).toBe(true);
      if (command === 'ik.target.set' || command === 'ik.target.solve') {
        expect(observed.registry).toMatchObject({ ok: true, value: { ok: false } });
      }
    });
    it(`${command}: well-formed frozen payload with FK mismatch`, async () => {
      const args = { ...argsFor(command), railFrozen: { angles: [20, 30, 40, 50, 60, 70], reference: [1, 2, 3, 4, 5, 6],
        startMm: 0, mm: 0, mode: 'Fixed' },
        ...(command === 'ik.target.set' ? { positionJson: '[0.2,0.3,0.4]' } : {}) };
      const observed = await observe(command, args);
      expect(observed.public.error).toContain('frozen-angles-mismatch');
      golden(`${command}-frozen-mismatch`, observed);
    });
  }

  for (const command of ['ik.target.add', 'ik.target.set', 'ik.target.solve', 'ik.target.reorder', 'ik.target.remove', 'ik.target.setGrip']) {
    it(`${command}: commit persistence refusal`, async () => {
      openStore();
      store!.document.addOpGuard(() => { throw new Error('phase0 storage refused'); });
      const observed = await observe(command, argsFor(command));
      expect(observed.public.error).toContain('The edit could not be applied: phase0 storage refused');
      expect(store!.document.ops).toEqual([]);
      golden(`${command}-persistence`, observed);
    });
  }
  it('ik.robot.rig: acknowledged persistence error retains its own public text', async () => {
    setActiveEditTarget({ available: true, persistsTo: 'scene', setField() {}, unsetField() {},
      async setFieldAsync() { throw new Error('phase0 rig storage refused'); },
      async withTransaction(_label, fn) { await fn(); } });
    const observed = await observe('ik.robot.rig', argsFor('ik.robot.rig'));
    expect(observed.public.error).toContain('The rig could not be persisted: phase0 rig storage refused');
    golden('ik.robot.rig-persistence', observed);
  });
});
