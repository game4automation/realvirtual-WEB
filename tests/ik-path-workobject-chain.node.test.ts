// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { Object3D } from 'three';
import { analyzeWorkObjectChain, deployedDirectAssignments } from '../src/core/engine/rv-ik-path-workobject-chain';
import * as workObjectChain from '../src/core/engine/rv-ik-path-workobject-chain';
import { coupledPathState, WORKOBJECT_INPUTS, WORKOBJECT_PROBLEM_CODES } from '../src/core/engine/rv-ik-path-workobject';
import { getPlcControl, getPlcRuntime, registerPlcControl, registerPlcRuntime, type PlcControl, type PlcVarMeta } from '../src/core/plc-control';
import { installWorkObjectRig, disposeWorkObjectRigs, workobjectRig } from './helpers/workobject-rig';
import { getProblems } from '../src/core/hmi/problems-store';

let previousControl: ReturnType<typeof getPlcControl>, previousRuntime: ReturnType<typeof getPlcRuntime>;
beforeEach(() => {
  previousControl = getPlcControl(); previousRuntime = getPlcRuntime(); registerPlcRuntime(null); registerPlcControl(null);
  installWorkObjectRig();
});
afterEach(() => { disposeWorkObjectRigs(); registerPlcControl(previousControl); registerPlcRuntime(previousRuntime); });
const meta: PlcVarMeta = { declarations: [], varTypes: {}, externals: [
  { name: 'In', signalName: 'Leader.X' }, { name: 'Out', signalName: 'Follower.X' },
  { name: 'Middle', signalName: 'Middle.X' },
] };

it('traces deployed direct ST copies, aliases and case-insensitive identifiers without evaluating ST', () => {
  expect(deployedDirectAssignments(`VAR_EXTERNAL In : REAL; Out : REAL; END_VAR
    out := iN; Middle := Out;
    Out := In + 1; Out := ABS(In);
    (* Out := In; (* nested *) *) // Out := In;
    Text := 'Out := In;';`, meta)).toEqual([
    { input: 'Leader.X', output: 'Follower.X' }, { input: 'Follower.X', output: 'Middle.X' },
  ]);
});

it('follows direct copies through local variables and keeps locals scoped to their deployed program', () => {
  const metadata: PlcVarMeta = { ...meta, declarations: [{ name: 'Temp', type: 'REAL', line: 1, column: 1 }] };
  const a = deployedDirectAssignments('Temp := In; Out := Temp;', metadata, 'A');
  expect(a).toHaveLength(2); expect(a[0].output).toBe(a[1].input);
  const moved = new Object3D();
  expect(analyzeWorkObjectChain({ inputs: ['Follower.X'], sources: [{ node: moved, signals: ['Leader.X'] }],
    movedByCoupledPaths: new Set([moved]), assignments: a })).toBe(true);
  const inputOnly = deployedDirectAssignments('Temp := In;', metadata, 'A');
  const outputOnly = deployedDirectAssignments('Out := Temp;', metadata, 'B');
  expect(analyzeWorkObjectChain({ inputs: ['Follower.X'], sources: [{ node: moved, signals: ['Leader.X'] }],
    movedByCoupledPaths: new Set([moved]), assignments: [...inputOnly, ...outputOnly] })).toBe(false);
  expect(deployedDirectAssignments('fb.Out := In;', metadata)).toEqual([]);
});

it('allows A -> B and refuses A -> B -> C through direct ST copies even while B is idle', () => {
  const a = new Object3D(), b = new Object3D(), bTool = new Object3D(); b.add(bTool);
  const sources = [{ node: a, signals: ['A.X'] }, { node: bTool, signals: ['B.X'] }];
  const assignments = [{ input: 'A.X', output: 'B.WorkObjectX' }, { input: 'B.X', output: 'C.WorkObjectX' }];
  const topology = { sources, assignments, movedByCoupledPaths: new Set([b]) };
  expect(analyzeWorkObjectChain({ ...topology, inputs: ['B.WorkObjectX'] })).toBe(false);
  expect(analyzeWorkObjectChain({ ...topology, inputs: ['C.WorkObjectX'] })).toBe(true);
});

it('refuses both starts of A <-> B through ST copies and detects direct-assignment cycles', () => {
  const a = new Object3D(), b = new Object3D();
  const topology = { sources: [{ node: a, signals: ['A.X'] }, { node: b, signals: ['B.X'] }],
    movedByCoupledPaths: new Set([a, b]), assignments: [
      { input: 'A.X', output: 'B.WorkObjectX' }, { input: 'B.X', output: 'A.WorkObjectX' },
    ] };
  for (const inputs of [['A.WorkObjectX'], ['B.WorkObjectX']]) expect(analyzeWorkObjectChain({ ...topology, inputs })).toBe(true);
  expect(analyzeWorkObjectChain({ inputs: ['A'], sources: [], movedByCoupledPaths: new Set<Object3D>(),
    assignments: [{ input: 'A', output: 'B' }, { input: 'B', output: 'A' }] })).toBe(true);
});

it('includes logical tool parents and refuses a cycle in the source ancestry', () => {
  const tool = new Object3D(), joint = new Object3D();
  const topology = { inputs: ['Out'], sources: [{ node: tool, signals: ['In'] }],
    movedByCoupledPaths: new Set([joint]), assignments: [{ input: 'In', output: 'Out' }] };
  expect(analyzeWorkObjectChain({ ...topology, parentOf: node => node === tool ? joint : null })).toBe(true);
  expect(analyzeWorkObjectChain({ ...topology, movedByCoupledPaths: new Set<Object3D>(), parentOf: () => tool })).toBe(true);
});

function deployed(code: string, input: string, output: string): PlcControl {
  return { deployedSource: code, varMeta: { declarations: [], varTypes: {}, externals: [
    { name: 'In', signalName: input }, { name: 'Out', signalName: output },
  ] }, deploy: async () => [], run: async () => {}, stop() {}, step() {}, reset: async () => {},
  state: 'running', scanTimeMs: 0, lastError: null, watch: () => new Map<string, boolean | number | string>() };
}

it.each([false, true])('checks real start admission from public deployed metadata (coupled source=%s)', coupled => {
  const h = workobjectRig(), source = new Object3D(), drivenParent = coupled ? h.joints[3].node : new Object3D();
  drivenParent.add(source);
  const pose = new Object3D(), output = new Object3D();
  pose.userData.realvirtual = { PoseSignals: { X: { type: 'ComponentReference', componentType: 'PLCInputFloat', path: 'Pose/X' } } };
  h.registry.registerNode('Pose/X', output); h.store.register('Leader.X', 'Pose/X', 0, 'PLCInputFloat');
  h.registry.register('PoseSignals', 'Pose', { node: pose, Source: source, Active: true });
  registerPlcControl(deployed('Out := In;', 'Leader.X', `${h.prefix}/WorkObjectX`));
  const solves = h.control.solves; h.path.startPath();
  if (coupled) {
    expect(h.path.PathIsActive).toBe(false); expect(h.control.solves).toBe(solves);
    expect(coupledPathState(h.path)!.fault).toBe('ikpath-workobject-chain-unsupported');
    expect(h.bool('TrackFault')).toBe(true);
    expect(getProblems().some(p => p.code === 'ikpath-workobject-chain-unsupported')).toBe(true);
  } else { expect(h.path.PathIsActive).toBe(true); expect(h.bool('TrackFault')).toBe(false); }
});

it.each([false, true])('checks running B once on adoption in A -> B -> C (A coupled=%s)', chained => {
  const a = workobjectRig({ prefix: 'Cell/A', uncoupled: !chained });
  const b = workobjectRig({ prefix: 'Cell/B', uncoupled: true });
  const c = workobjectRig({ prefix: 'Cell/C' });
  for (const h of [a, b, c]) b.registry.register('IKPath', h.prefix, h.path);
  for (const [label, h] of [['A', a], ['B', b]] as const) {
    const pose = new Object3D(), output = new Object3D(), address = `Pose/${label}/X`;
    pose.userData.realvirtual = { PoseSignals: {
      X: { type: 'ComponentReference', componentType: 'PLCInputFloat', path: address },
    } };
    b.registry.registerNode(address, output); b.store.register(`${label}.X`, address, 0, 'PLCInputFloat');
    b.registry.register('PoseSignals', `Pose/${label}`, { node: pose, Source: h.joints[3].node, Active: true });
  }
  registerPlcControl({ ...deployed('BIn := AOut; CIn := BOut;', '', ''), varMeta: {
    declarations: [], varTypes: {}, externals: [
      { name: 'AOut', signalName: 'A.X' }, { name: 'BIn', signalName: `${b.prefix}/WorkObjectX` },
      { name: 'BOut', signalName: 'B.X' }, { name: 'CIn', signalName: `${c.prefix}/WorkObjectX` },
    ],
  } });
  b.path.startPath(); b.tick(); expect(b.path.PathIsActive).toBe(true);
  expect(coupledPathState(b.path)).toBeNull();
  const before = b.all.map(d => d.currentPosition), seq = b.path.runSeq, solves = b.control.solves;
  const analysis = vi.spyOn(workObjectChain, 'workObjectChainUnsupported');
  for (const field of WORKOBJECT_INPUTS) b.path[field] = `${b.prefix}/${field}`;
  b.path.reapplyConfig('WorkObjectX'); b.tick();
  expect(analysis).toHaveBeenCalledTimes(1); expect(b.path.runSeq).toBe(seq);
  expect(coupledPathState(b.path)!.running).toBe(true);
  if (chained) {
    expect(coupledPathState(b.path)!.fault).toBe(WORKOBJECT_PROBLEM_CODES.chain);
    expect(b.bool('TrackFault')).toBe(true); expect(b.bool('InSync')).toBe(false);
    expect(getProblems().some(p => p.code === WORKOBJECT_PROBLEM_CODES.chain && p.nodePath === b.prefix)).toBe(true);
    registerPlcControl(null);
    for (let n = 0; n < 4; n++) b.tick();
    expect(coupledPathState(b.path)!.fault).toBe(WORKOBJECT_PROBLEM_CODES.chain);
    expect(b.all.map(d => d.currentPosition)).toEqual(before); expect(b.control.solves).toBe(solves);
    expect(b.bool('TrackFault')).toBe(true); expect(b.bool('InSync')).toBe(false);
  } else {
    b.until(() => b.bool('InSync'));
    expect(b.bool('InSync')).toBe(true); expect(b.bool('TrackFault')).toBe(false);
    expect(coupledPathState(b.path)!.fault).toBeNull();
  }
  expect(analysis).toHaveBeenCalledTimes(1); expect(b.path.runSeq).toBe(seq);
});

it('RR1 leaves computed expressions untraced and never examines an editor buffer instead of deployed source', () => {
  expect(deployedDirectAssignments('Out := In + 1;', meta)).toEqual([]);
  expect(deployedDirectAssignments('(* Out := In; *)', meta)).toEqual([]);
  expect(analyzeWorkObjectChain({ inputs: ['Follower.X'], sources: [{ node: new Object3D(), signals: ['Leader.X'] }],
    movedByCoupledPaths: new Set<Object3D>(), assignments: [] })).toBe(false);
});
