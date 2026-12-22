// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
// plan-2389 P1b: the eager, optional blending seam and its import boundary.
// @vitest-environment node
import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import ts from 'typescript';
import { pathBlendSlot } from '../src/core/engine/rv-ik-path';
import { createPathBlendRun } from '../src/core/engine/rv-ik-path-blend';
import { ikSolverRegistry, type JointChainParams } from '../src/core/engine/rv-ik-solver';
import type { RVRobotIK } from '../src/core/engine/rv-robot-ik';
import type { PathBlendRun } from '../src/core/engine/rv-path-blend-port';
import type { RVIKTarget } from '../src/core/engine/rv-ik-target';
import { clearAllProblems, getProblems } from '../src/core/hmi/problems-store';
import { releaseAllAxes } from '../src/core/engine/rv-axis-ownership';
import { buildRig, RAIL, SIX, type Rig } from './helpers/external-axis-rig';

const rigs: Rig[] = [];
afterEach(() => {
  rigs.splice(0).forEach(rig => rig.path.dispose());
  releaseAllAxes(); ikSolverRegistry.resetLiveSolveClaims();
  pathBlendSlot.createRun = null; clearAllProblems(); vi.restoreAllMocks();
});

function replay(blend: boolean) {
  const rig = buildRig(SIX(), RAIL, [0, 30, -20].map(q => ({ axisPos: [q, 0, 0, 0, 0, 0], railMm: 0 })), false);
  rigs.push(rig);
  rig.registry.getAll<RVIKTarget>('IKTarget').forEach(({ instance: target }, i) => {
    target.InterpolationToTarget = i === 0 ? 'PointToPoint' : 'Linear';
    target.EnableBlending = blend && i === 1;
  });
  const samples: number[][] = [];
  rig.path.startPath();
  for (let n = 0; n < 5000 && !rig.path.PathIsFinished; n++) {
    rig.tick(0.004); samples.push(rig.joints.map(d => d.currentPosition));
  }
  expect(rig.path.PathIsFinished).toBe(true);
  return { rig, samples, events: rig.events };
}

describe('pathBlendSlot', () => {
  it.each(['null', 'throwing'] as const)('R1 the controller contains a %s driver closure and restores the solve claim', mode => {
    const rig = buildRig(SIX(), RAIL, [0, 30, 60].map(q => ({ axisPos: [q, 0, 0, 0, 0, 0], railMm: 0 })), false);
    rigs.push(rig);
    const robot = rig.registry.getAll<RVRobotIK>('RobotIK')[0].instance;
    const targets = rig.registry.getAll<RVIKTarget>('IKTarget').map(e => e.instance);
    targets.forEach((target, i) => {
      target.InterpolationToTarget = 'Linear'; target.EnableBlending = i === 1;
      target.node.position.set(i === 0 ? 0 : 0.15, 0, i === 2 ? 0.15 : 0);
      target.node.updateMatrixWorld(true);
    });
    // The refusal happens before any solve or step: capability stubs need no commercial engine.
    const chain: JointChainParams = {
      axisHomePos: new Float64Array(18), axisHomeRot: new Float64Array(Array(6).fill([0, 0, 0, 1]).flat()),
      axisDir: new Float64Array(Array(6).fill([0, 0, 1]).flat()), tcpLocalOffset: [0.1, 0, 0], tcpLocalRot: [0, 0, 0, 1],
    };
    robot.WristType = 'Spherical';
    vi.spyOn(robot, 'getJointChain').mockReturnValue(chain);
    vi.spyOn(robot, 'getOpwParams').mockReturnValue({ a1: 0.1, a2: 0, b: 0, c1: 0.1, c2: 0.1, c3: 0.1, c4: 0.1,
      elbowInUnityX: false, toolOffset: [0, 0, 0] });
    vi.spyOn(ikSolverRegistry, 'available', 'get').mockReturnValue(true);
    vi.spyOn(ikSolverRegistry, 'tier', 'get').mockReturnValue('pro');
    vi.spyOn(ikSolverRegistry, 'maxRobots', 'get').mockReturnValue(Infinity);
    const key = robot.node.uuid; expect(ikSolverRegistry.claimLiveSolve(key)).toBe(true);
    const create = vi.fn(() => { if (mode === 'throwing') throw new Error('driver refused'); return null; });
    const run = createPathBlendRun(rig.path, create); rig.path.NumTarget = 1;
    try {
      expect(run.tryStart(targets[1])).toBe(false); expect(run.active).toBe(false);
      expect(create).toHaveBeenCalledOnce();
      expect(ikSolverRegistry.hasLiveSolveClaim(key)).toBe(true);
    } finally { run.dispose(); }
  });

  it('LOP #893 skips the start point silently and reports an unsupported corner', () => {
    const rig = buildRig(SIX(), RAIL, [0, 30, 60].map(q => ({ axisPos: [q, 0, 0, 0, 0, 0], railMm: 0 })), false);
    rigs.push(rig);
    const targets = rig.registry.getAll<RVIKTarget>('IKTarget').map(e => e.instance);
    targets.forEach((target, i) => {
      target.InterpolationToTarget = 'Linear'; target.EnableBlending = i === 0;
    });
    const run = createPathBlendRun(rig.path, vi.fn(() => null));
    try {
      rig.path.NumTarget = 0;
      expect(run.tryStart(targets[0])).toBe(false);
      expect(getProblems().filter(p => p.code === 'ik-path-blend-unsupported')).toEqual([]);
      targets[1].EnableBlending = true; rig.path.NumTarget = 1;
      expect(run.tryStart(targets[1])).toBe(false);
      expect(getProblems().filter(p => p.code === 'ik-path-blend-unsupported')).toHaveLength(1);
    } finally { run.dispose(); }
  });

  it.each(['null', 'throwing'] as const)('R1 %s slot preserves ordinary replay and reports one hint', mode => {
    pathBlendSlot.createRun = null; clearAllProblems();
    const baseline = replay(false);
    expect(getProblems().filter(p => p.code === 'ik-path-blend-unsupported')).toEqual([]);
    const factory = vi.fn(() => { throw new Error('run refused'); });
    if (mode === 'throwing') pathBlendSlot.createRun = factory;
    const actual = replay(true);
    expect(actual.samples).toEqual(baseline.samples);
    expect(actual.events).toEqual(baseline.events);
    expect(getProblems().filter(p => p.code === 'ik-path-blend-unsupported')).toEqual([
      expect.objectContaining({ severity: 'info', id: expect.stringMatching(/^ik-path-blend-unsupported:/) }),
    ]);
    if (mode === 'throwing') expect(factory).toHaveBeenCalledWith(actual.rig.path);
    else expect(pathBlendSlot.createRun).toBeNull();
  });

  it('R1 passes the real path to the factory once and reuses its run', () => {
    const run: PathBlendRun = { active: false, tryStart: vi.fn(() => false), step() {}, abort() {}, dispose: vi.fn() };
    const factory = vi.fn(() => run); pathBlendSlot.createRun = factory;
    const { rig } = replay(true);
    expect(factory).toHaveBeenCalledExactlyOnceWith(rig.path);
    expect(run.tryStart).toHaveBeenCalledTimes(3);
    rig.path.dispose(); expect(run.dispose).toHaveBeenCalledOnce();
    rigs.splice(rigs.indexOf(rig), 1);
    pathBlendSlot.createRun = null; expect(pathBlendSlot.createRun).toBeNull();
  });

  it('R1 port contains only type imports and exported types/interfaces, with no runtime code', () => {
    const source = readFileSync(new URL('../src/core/engine/rv-path-blend-port.ts', import.meta.url), 'utf8');
    const ast = ts.createSourceFile('port.ts', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
    expect(ast.statements.length).toBeGreaterThan(0);
    for (const statement of ast.statements) {
      const allowed = ts.isImportDeclaration(statement) ? statement.importClause?.isTypeOnly === true
        : ts.isExportDeclaration(statement) ? statement.isTypeOnly
        : (ts.isInterfaceDeclaration(statement) || ts.isTypeAliasDeclaration(statement))
          && statement.modifiers?.some(m => m.kind === ts.SyntaxKind.ExportKeyword);
      expect(allowed, statement.getText(ast)).toBe(true);
    }
    expect(source).not.toMatch(/\bexport\s+(?:const|function|let|class)\b/);
  });

  it('keeps eager sources independent of commercial code and the lazy blend module', () => {
    for (const name of ['rv-path-blend-port', 'rv-ik-path']) {
      const source = readFileSync(new URL(`../src/core/engine/${name}.ts`, import.meta.url), 'utf8');
      const imports = [...source.matchAll(/(?:\bfrom\s*|\bimport\s*(?:\(\s*)?|\brequire\s*\(\s*)['"]([^'"]+)['"]/g)]
        .map(match => match[1]);
      expect(imports.filter(p => /Private|@rv-private/i.test(p))).toEqual([]);
      if (name === 'rv-ik-path') {
        expect(imports.filter(p => /(?:^|\/)rv-ik-path-blend(?:\.[cm]?[jt]s)?$/.test(p))).toEqual([]);
      }
    }
  });
});
