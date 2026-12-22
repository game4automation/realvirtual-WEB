// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

// Written before the implementation for plan-2516 macro variant (a). Do not run in this task.
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';

// These tests exercise the development surface with its release gate enabled.
vi.hoisted(() => vi.stubGlobal('__RV_RELEASED_GATES__', ['robot.pointGizmo', 'robot.armConfiguration']));
beforeEach(() => vi.stubGlobal('__RV_RELEASED_GATES__', ['robot.pointGizmo', 'robot.armConfiguration']));
import { Euler, Group, Object3D, Quaternion, Scene } from 'three';
import { NodeRegistry } from '../src/core/engine/rv-node-registry';
import { SignalStore } from '../src/core/engine/rv-signal-store';
import { RvDocument } from '../src/core/ops/rv-document';
import { RvUnifiedExecutor } from '../src/core/ops/rv-unified-executors';
import { registerTransformCommitParticipant } from '../src/core/engine/rv-transform-commit-participants';
import { ikTargetTransformParticipant, type PointMoveSolve } from '../src/core/hmi/robot-point-transform-participant';
import type { RVRobotIK } from '../src/core/engine/rv-robot-ik';
import type { IkSolveOutcome } from '../src/core/engine/rv-ik-authoring';
import type { RVViewer } from '../src/core/rv-viewer';
import { CommandRegistry } from '../src/core/hmi/rv-command-registry';
import { ERR_EDITOR_UNAVAILABLE } from '../src/core/editor/rv-editor-guard-core';
import { getProblems, clearAllProblems } from '../src/core/hmi/problems-store';
import { macroBookOf, MacroRecorder, normalizeMacro, serializeMacro, type RvMacroCommandStep } from '../src/plugins/mcp-bridge/rv-mcp-macro';
import { runCommandStep } from '../src/plugins/mcp-bridge/rv-mcp-command-tools';
import { pieperConfigurationOf } from '../src/core/engine/rv-ik-arm-configuration';

const cleanup: Array<() => void> = [];
afterEach(() => { cleanup.splice(0).reverse().forEach(f => f()); clearAllProblems(); });

function world(configuration = true) {
  const scene = new Scene(), root = new Group(), point = new Object3D();
  root.name = 'Cell'; point.name = 'Point'; scene.add(root); root.add(point);
  point.position.set(0, 0.2, 0.3);
  point.rotation.set(0.1, 0.2, 0.3);
  point.userData.realvirtual = { IKTarget: { AxisPos: [1, 2, 3, 4, 5, 6], ExternalAxisPos: 50 } };
  const registry = new NodeRegistry(); root.traverse(n => registry.registerNode(NodeRegistry.computeNodePath(n), n));
  const path = registry.getPathForNode(point)!;
  const viewer = { scene, registry, currentModelRoot: root, signalStore: new SignalStore(), documentOpenId: 'doc', _loadGeneration: 0,
    modes: { activeMode: 'editor' }, selectionManager: { getSnapshot: () => ({ selectedPaths: [path] }) },
    markRenderDirty() {}, markShadowsDirty() {}, emit() {}, on: () => () => {} } as unknown as RVViewer;
  const doc = new RvDocument({ id: 'doc', name: 'D', mode: 'scene', executor: new RvUnifiedExecutor(viewer, 'scene') });
  cleanup.push(() => doc.dispose());
  const drives = Array.from({ length: 6 }, () => ({ Direction: 'RotationZ', UseLimits: false, currentPosition: 0 }));
  const robot = { getAxisDrives: () => drives, externalAxisDeclared: () => false } as unknown as RVRobotIK;
  const target = { node: point };
  const robots = { componentOn: (n: Object3D, t: string) => n === point && t === 'IKTarget' ? target : null,
    getAll: () => [{ instance: { targets: [target], robot } }] } as unknown as NodeRegistry;
  let branch = 0, seq = 0, hasConfiguration = configuration;
  const solve = vi.fn<PointMoveSolve>((): IkSolveOutcome => ({ reachable: true, angles: [10 + branch, 20, 30, 40, 50, 60],
    solutions: [], selectedIndex: 0, solver: 'pieper', solveFrame: 'chain', tier: 'pro', refusal: null, refusalCode: null,
    limitRejected: 0, limitRejectedAxes: [], ...(hasConfiguration ? { configuration: { solver: 'pieper', branch } } : {}) }));
  cleanup.push(registerTransformCommitParticipant('IKTarget', ikTargetTransformParticipant(() => robots, solve)));
  const commands = new CommandRegistry(); commands.attachViewer(viewer);
  const impl = {
    enabled: () => true as const,
    resolveArgs: (_c: unknown, a: Record<string, number | string>) => {
      const e = new Euler().setFromQuaternion(point.quaternion, 'XYZ'), deg = 180 / Math.PI;
      return { path, px: a.px ?? point.position.x, py: a.py ?? point.position.y, pz: a.pz ?? point.position.z,
        rx: a.rx ?? e.x * deg, ry: a.ry ?? e.y * deg, rz: a.rz ?? e.z * deg, sx: 1, sy: 1, sz: 1 };
    },
    async run(_c: unknown, a: Record<string, number | string>) {
      const rad = Math.PI / 180;
      const quaternion = new Quaternion().setFromEuler(new Euler(Number(a.rx) * rad, Number(a.ry) * rad, Number(a.rz) * rad, 'XYZ'));
      await doc.applyOp({ id: `m${++seq}`, ts: Date.now(), schemaV: 1, kind: 'transformNode', nodePath: String(a.path),
        prev: { position: point.position.toArray(), quaternion: point.quaternion.toArray() },
        transform: { position: [Number(a.px), Number(a.py), Number(a.pz)], quaternion: quaternion.toArray(), scale: [1, 1, 1] } });
      return { ok: true };
    },
  };
  commands.register({ id: 'editor.transform', label: 'Move', readOnly: false, scope: 'none', available: true, macro: true,
    unavailableReason: ERR_EDITOR_UNAVAILABLE, argsSchema: {}, impl: async () => impl, eagerImpl: impl });
  const recorder = new MacroRecorder(); cleanup.push(() => recorder._resetForTest());
  recorder.start(doc, macroBookOf(doc), 'Pose', { name: 'D' });
  const record = async () => {
    await runCommandStep({ command: 'editor.transform', args: { path, px: 0.4 }, registry: commands, recorder, doc, viewer });
    recorder.stop();
    const macro = normalizeMacro(serializeMacro(macroBookOf(doc).macros.get('Pose')!))!;
    return macro.steps[0] as RvMacroCommandStep;
  };
  const replay = (line: RvMacroCommandStep) => runCommandStep({ command: line.command, args: line.args,
    ikConfigurations: line.ikConfigurations, registry: commands, recorder, doc, viewer, record: false });
  return { point, doc, solve, record, replay, changeBranch: (value = 1) => { branch = value; },
    omitConfiguration: () => { hasConfiguration = false; } };
}

describe('macro robot point target poses', () => {
  it('records one complete target pose, no participant writes; replay solves normally and undo/redo do not', async () => {
    const w = world(); const line = await w.record();
    const targetQuaternion = w.point.quaternion.clone();
    expect(Object.keys(line.args).sort()).toEqual(['path', 'px', 'py', 'pz', 'rx', 'ry', 'rz', 'sx', 'sy', 'sz']);
    expect(line.args).toMatchObject({ path: 'Cell/Point', px: 0.4, py: 0.2, pz: 0.3, sx: 1, sy: 1, sz: 1 });
    expect(line.args.rx).toBeCloseTo(0.1 * 180 / Math.PI, 10);
    expect(line.args.ry).toBeCloseTo(0.2 * 180 / Math.PI, 10);
    expect(line.args.rz).toBeCloseTo(0.3 * 180 / Math.PI, 10);
    expect(line.ikConfigurations).toEqual([{ path: 'Cell/Point', configuration: { solver: 'pieper', branch: 0 } }]);
    expect(JSON.stringify(line)).not.toMatch(/AxisPos|ExternalAxisPos|participants/);
    await w.doc.undo();
    w.point.position.set(9, 8, 7);
    w.point.rotation.set(0.8, 0.7, 0.6);
    expect((await w.replay(line)).outcome.status).toBe('ok');
    expect(w.point.position.toArray()).toEqual([0.4, 0.2, 0.3]);
    expect(1 - Math.abs(w.point.quaternion.dot(targetQuaternion))).toBeLessThan(1e-12);
    expect(w.solve).toHaveBeenCalledTimes(2);
    expect(w.solve.mock.calls[1][1].elements[12]).toBeCloseTo(0.4, 12);
    expect(w.solve.mock.calls[1][2]).toEqual([1, 2, 3, 4, 5, 6]);
    expect(getProblems().filter(p => p.code === 'macro-replay-ik-configuration-changed')).toHaveLength(0);
    await w.doc.undo(); await w.doc.redo(); expect(w.solve).toHaveBeenCalledTimes(2);
  });

  it('warns exactly once with point and both configurations, and continues applying commands', async () => {
    const w = world(); const line = await w.record(); await w.doc.undo(); w.changeBranch();
    expect((await w.replay(line)).outcome.status).toBe('ok');
    const warnings = getProblems().filter(p => p.code === 'macro-replay-ik-configuration-changed');
    expect(warnings).toHaveLength(1); expect(warnings[0].severity).toBe('warning');
    expect(warnings[0].detail).toContain('Cell/Point');
    expect(warnings[0].detail).toContain('branch 0'); expect(warnings[0].detail).toContain('branch 1');
    expect(w.point.position.x).toBe(0.4);
    expect(w.point.userData.realvirtual.IKTarget.AxisPos[0]).toBe(11);
    expect((await w.replay({ ...line, args: { ...line.args, px: 0.5 }, ikConfigurations: undefined })).result.ok).toBe(true);
    expect(w.point.position.x).toBe(0.5);
  });

  it('omits configuration metadata when the solver supplies no stable configuration', async () => {
    const w = world(false); const line = await w.record(); expect(line.ikConfigurations).toBeUndefined();
    await w.doc.undo(); expect((await w.replay(line)).result.ok).toBe(true);
  });

  it.each(['same', 'missing'] as const)('clears an existing warning when a later replay configuration is %s', async (configuration) => {
    const w = world(); const line = await w.record(); await w.doc.undo(); w.changeBranch();
    await w.replay(line);
    expect(getProblems().filter(p => p.code === 'macro-replay-ik-configuration-changed')).toHaveLength(1);
    await w.doc.undo();
    if (configuration === 'same') w.changeBranch(0);
    else w.omitConfiguration();
    expect((await w.replay(line)).outcome.status).toBe('ok');
    expect(getProblems().filter(p => p.code === 'macro-replay-ik-configuration-changed')).toHaveLength(0);
  });

  it('uses the original Pieper slot, including filtered unreachable slots; ambiguous slots have no metadata', () => {
    const slots = [{ reachable: false, angles: [0, 0] }, { reachable: true, angles: [20, 30] }];
    expect(pieperConfigurationOf(slots, [380, 30])).toEqual({ solver: 'pieper', branch: 1 });
    expect(pieperConfigurationOf([...slots, { reachable: true, angles: [20, 30] }], [20, 30])).toBeUndefined();
  });

  it('round-trips only diagnostic configurations and drops obsolete participant payloads', () => {
    const macro = normalizeMacro({ name: 'Old', steps: [{ command: 'editor.transform', args: { path: 'P', px: 1 },
      participants: [{ moved: ['P'], values: [{ field: 'AxisPos', value: [99] }] }],
      ikConfigurations: [{ path: 'P', configuration: { solver: 'pieper', branch: 2 } }] }] })!;
    expect(serializeMacro(macro).steps[0]).toHaveProperty('ikConfigurations', [{ path: 'P', configuration: { solver: 'pieper', branch: 2 } }]);
    expect(JSON.stringify(serializeMacro(macro))).not.toMatch(/participants|AxisPos/);
  });

  it('malformed optional configuration metadata neither changes arguments nor removes a command line', () => {
    const macro = normalizeMacro({ name: 'm', steps: [{ command: 'editor.transform', args: { path: 'P', px: 1 },
      ikConfigurations: [{ path: 'P', configuration: { solver: 'cobot', branch: 99 } }] }] })!;
    expect(macro.steps).toHaveLength(1); expect(macro.steps[0].args).toEqual({ path: 'P', px: 1 });
    expect(macro.steps[0]).not.toHaveProperty('ikConfigurations');
  });
});
