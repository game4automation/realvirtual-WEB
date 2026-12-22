// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

// @rv-requires-private: reads the committed Laser Welding V1 and V2 GLBs of the private projects.
//
// The committed GLBs are the source (Thomas, 2026-11-12). V2 was derived once from V1 by a
// generator that is archived now (Private archive/generators/LaserWeldingAssemblyStation/); these
// checks read both committed files and pin what V2 must be relative to V1. A deliberate edit of
// either file in the editor / via MCP changes the pinned sha256 (and possibly the counts) below.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { beforeAll, describe, it } from 'vitest';
import { compileSt } from '@rv-private/plc/st-compiler';
import { readGlb } from '../scripts/lib/rv-glb.mjs';
import { seedNodeIdsForFile } from '../src/core/engine/rv-node-id-seed.mjs';
import { visitReferences } from '../src/core/engine/rv-node-path-rewrite.mjs';
import { stampJsonIdentity } from '../src/core/engine/rv-json-identity';

interface ModelNode {
  name: string;
  children?: number[];
  extras?: { realvirtual?: Record<string, unknown>; [key: string]: unknown };
  [key: string]: unknown;
}
interface Model {
  nodes: ModelNode[];
  scenes: ModelNode[];
  scene?: number;
  skins?: unknown;
  animations?: unknown;
  [key: string]: unknown;
}
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const INPUT = resolve(ROOT, '../realvirtual-WebViewer-Private~/projects/LaserWeldingAssemblyStation/LaserWeldingAssemblyStation.glb');
const OUTPUT = resolve(ROOT, '../realvirtual-WebViewer-Private~/projects/LaserWeldingAssemblyStation/LaserWeldingAssemblyStation-Motion.glb');
// plan-2709 P4a (Private 450a6286): V1 now carries authored Showcase metadata; gallery category virtual-commissioning (Thomas 11.12.).
const EXPECTED_SHA = '88bdeb71e2a4f6d5ad837d02dcb1ae0f0c3e9e5ce8c3c94f5a232643e0c32db3';
const AXES = [
  ['Lift01', 'FG_TS_Lift01_Y_Lift', 'Lift01_1'],
  ['Lift02', 'FG_TS_Lift02_Y_Lift', 'Lift02_1'],
  ['FG03_X1', 'FG03_Y_AxisY1', 'Station03'],
  ['FG03_Y1', 'FG03_Y_AxisX1', 'Station03'],
  ['FG03_X2', 'FG03_Y_AxisX2', 'Station03'],
  ['FG03_Y2', 'FG03_Y_AxisY2', 'Station03'],
  ['FG04_AxisZ', 'FG04_Y_AxisZ', 'Station04'],
  ['FG05_X', 'FG05_Y_AxisX', 'Station05'],
  ['FG05_Z1', 'FG05_Y_AxisZ1', 'Station05'],
  ['Belt_Main', 'Belt_Main', 'Transport'],
  ['Belt_Return', 'Belt_Return', 'Transport'],
  ['Belt_Lift01', 'Belt_Lift01', 'Lift01_1'],
  ['Belt_Lift02', 'Belt_Lift02', 'Lift02_1'],
] as const;
const CONVERTED_PROGRAMS = new Set<string>(AXES.map(([, , program]) => program));
const COMMON_MC = new Set(['MC_POWER', 'MC_RESET', 'MC_MOVEABSOLUTE', 'MC_MOVEVELOCITY',
  'MC_HALT', 'MC_STOP', 'MC_READACTUALPOSITION']);
const MARKER = '(* ---- AXES ---- *)';
/** The stopper-detect change of 2026-11-12 was made in the editor in BOTH files after the derivation:
 *  one `WT_Tag_<pallet>` collider per pallet and one `Sensor_<stopper>_Detect` per stopper. The editor
 *  gave the new nodes independent NodeIds in each file, so they are matched by path. */
const STOPPER_DETECT = /^(WT_Tag_|Sensor_\w+_Detect$)/;
/** The MU data change of 2026-11-13 (plan-2361) was likewise made in the editor in BOTH files: the
 *  groups `Signals/MUData` and `Plant/MUData_Plant`, nine readers and one writer node, 36 reader
 *  signals and a visible `RFID_Tag_<pallet>` (housing + label) per pallet. Matched by path as well. */
const MU_DATA = /^(MUData|MUData_Plant|MD_\w+|RFID_Tag_\d_\d(_Housing|_Label)?|RFID_(Stopper|Index)\d\d|DM_FG01|BC_Stopper02)$/;
const MU_DATA_NODES = 2 + 10 + 36 + 3 * 14;
/** Address-form references of the MU data change: Sensor + four slots per reader, Sensor per writer. */
const MU_DATA_REFERENCES = 9 * 5 + 4;
/** V1's first web save (2026-11-12) dropped the 16 dead nodes the derivation pruned and the 22
 *  duplicated sensor-ray gizmo nodes an earlier export had written under the two lift sensors; V2 keeps those 22. */
const SENSOR_RAY_GIZMOS = 22;
/** Content key of a mesh: name plus each primitive's vertex count, bounds and material name. */
function meshKey(model: Model, index: number) {
  const meshes = model.meshes as Array<{ name?: string; primitives: Array<{ attributes: { POSITION: number }; material?: number }> }>;
  const accessors = model.accessors as Array<{ count: number; min?: number[]; max?: number[] }>;
  const materials = (model.materials ?? []) as Array<{ name?: string }>;
  const mesh = meshes[index];
  return {
    name: mesh.name,
    primitives: mesh.primitives.map((p) => {
      const a = accessors[p.attributes.POSITION];
      return { count: a.count, min: a.min, max: a.max, material: p.material === undefined ? null : materials[p.material]?.name ?? null };
    }),
  };
}
const withoutComments = (code: string) => code.replace(/\(\*[\s\S]*?\*\)|\/\/[^\n]*/g, '');
const programBody = (code: string) => code.slice(code.lastIndexOf('END_VAR') + 'END_VAR'.length, code.lastIndexOf('END_PROGRAM'));
const sha = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const rv = (node: ModelNode) => node.extras?.realvirtual ?? {};
const component = (node: ModelNode, type: string) => {
  const value = rv(node)[type];
  assert(value && typeof value === 'object' && !Array.isArray(value), `${node.name}: missing ${type}`);
  return value as Record<string, unknown>;
};
const idOf = (node: ModelNode) => rv(node).NodeId as string;
function pathIndex(model: Model) {
  const paths = new Map<string, ModelNode>();
  const ambiguous = new Set<string>();
  const walk = (i: number, parent = '') => {
    const node = model.nodes[i];
    const path = parent ? `${parent}/${node.name}` : node.name;
    // V1 contains identically named sensor mesh siblings. They have distinct
    // viewer identities; only unique authored paths may be used for lookups.
    if (paths.has(path)) ambiguous.add(path);
    paths.set(path, node);
    for (const child of node.children ?? []) walk(child, path);
  };
  for (const i of model.scenes[model.scene ?? 0].nodes as number[]) walk(i);
  for (const path of ambiguous) paths.delete(path);
  return paths;
}
function reference(value: unknown): { type: string; address: string; componentType: string } {
  assert(value && typeof value === 'object' && 'address' in value);
  assert.equal(typeof value.address, 'string');
  return value as { type: string; address: string; componentType: string };
}

describe('Laser Welding Motion V2 model (plan-2324 Phases 1–2)', () => {
  let input: Buffer;
  let bytes: Buffer;
  let v1: Model;
  let v2: Model;
  let oldPaths: Map<string, ModelNode>;
  let paths: Map<string, ModelNode>;
  let targets: Map<string, ModelNode>;
  let seeds: ReturnType<typeof seedNodeIdsForFile>;
  /** V1 NodeId -> V2 NodeId of the stopper-detect nodes (identity elsewhere). */
  const sameNode = new Map<string, string>();
  const v2id = (id: string) => sameNode.get(id) ?? id;
  const oldAxis = (name: string) => {
    const hits = v1.nodes.filter((node) => node.name === name);
    assert.equal(hits.length, 1);
    return hits[0];
  };
  const newAxis = (name: string) => targets.get(`#${idOf(oldAxis(name))}`)!;
  const target = (value: unknown, type: string) => {
    const ref = reference(value);
    assert.equal(ref.type, 'ComponentReference');
    assert.equal(ref.componentType.replace(/^realvirtual\./, ''), type);
    assert(!('path' in ref));
    const node = targets.get(ref.address);
    assert(node, `Missing address ${ref.address}`);
    component(node, type);
    return node;
  };

  beforeAll(() => {
    input = readFileSync(INPUT);
    assert.equal(sha(input), EXPECTED_SHA);
    v1 = readGlb(input).json as Model;
    seeds = seedNodeIdsForFile(v1, v1.scene ?? 0);
    // Exact writer canonicalization gives a comparable baseline for references.
    stampJsonIdentity(v1);
    oldPaths = pathIndex(v1);
    bytes = readFileSync(OUTPUT);
    v2 = readGlb(bytes).json as Model;
    paths = pathIndex(v2);
    targets = new Map(v2.nodes.map((node) => [`#${idOf(node)}`, node]));
    for (const [path, old] of oldPaths) {
      if (!STOPPER_DETECT.test(old.name) && !MU_DATA.test(old.name)) continue;
      const next = paths.get(path);
      assert(next, `editor-added node ${path} in V2`);
      sameNode.set(idOf(old), idOf(next));
    }
    assert.equal(sameNode.size, 14 + 9 + MU_DATA_NODES);
  }, 30_000);

  it('carries no CONNECT/interface configuration in V2 realvirtual extras (plan-2338)', () => {
    const inspect = (value: unknown, path: string): void => {
      if (!value || typeof value !== 'object') return;
      for (const [key, child] of Object.entries(value)) {
        assert(!/interfaceId|signalMappings|ExternalInterface|iface/i.test(key), `${path}.${key}: external interface configuration`);
        inspect(child, `${path}.${key}`);
      }
    };
    // ConnectionMode is the saved start mode, not a CONNECT interface or signal mapping.
    for (const node of [...v2.nodes, ...v2.scenes]) inspect(rv(node), node.name ?? 'scene');
    assert(v2.nodes.some(node => rv(node).ConnectionMode), 'Retain the model start mode');
  });

  it('replaces exactly nine cylinders and four belt behaviours with one follower each', () => {
    assert.equal(v2.nodes.filter((node) => rv(node).Drive_FollowPosition).length, 13);
    assert.equal(v2.nodes.filter((node) => rv(node).Drive_Cylinder).length,
      v1.nodes.filter((node) => rv(node).Drive_Cylinder).length - 9);
    assert.equal(v2.nodes.filter((node) => rv(node).Drive_Simple).length,
      v1.nodes.filter((node) => rv(node).Drive_Simple).length - 4);
    for (const [name] of AXES) {
      const node = newAxis(name);
      assert.deepEqual(Object.keys(rv(node)).filter((key) => key.startsWith('Drive_')), ['Drive_FollowPosition']);
      assert.deepEqual(component(node, 'Drive'), component(oldAxis(name), 'Drive'));
      const follower = component(node, 'Drive_FollowPosition');
      assert.equal(follower.Scale, 1); assert.equal(follower.Offset, 0);
      assert.equal(follower.CurrentPositionScale, 1); assert.equal(follower.ScaleFeedbackPosition, true);
      const oldType = name.startsWith('Belt_') ? 'Drive_Simple' : 'Drive_Cylinder';
      assert.deepEqual(follower.Enable, component(oldAxis(name), oldType).Enable);
      assert.equal(target(follower.Enable, 'PLCOutputBool').name, 'SIM_MotionEnable');
    }
  });

  it('keeps oriented Home/Work and the existing input tags, including FG03_Y1 DOWN', () => {
    for (const [name] of AXES.slice(0, 9)) {
      const old = component(oldAxis(name), 'Drive_Cylinder');
      const follower = component(newAxis(name), 'Drive_FollowPosition');
      assert.equal(follower.HomePosition, old.MinPos);
      assert.equal(follower.WorkPosition, old.MaxPos);
      assert.equal(follower.PositionTolerance, 0.5);
      assert.deepEqual(follower.InHome, old.IsIn); assert.deepEqual(follower.InWork, old.IsOut);
      target(follower.InHome, 'PLCInputBool'); target(follower.InWork, 'PLCInputBool');
    }
    const vertical = component(newAxis('FG03_Y1'), 'Drive_FollowPosition');
    assert.equal(vertical.HomePosition, -67); assert.equal(vertical.WorkPosition, 8);
  });

  it('creates 26 correctly directed signals beside the original tags at the drive start position', () => {
    const originalIds = new Set(v1.nodes.map(idOf));
    const signals = v2.nodes.filter((node) => !originalIds.has(idOf(node))
      && (rv(node).PLCOutputFloat || rv(node).PLCInputFloat));
    assert.equal(signals.length, 26);
    for (const [name, prefix] of AXES) {
      const old = component(oldAxis(name), name.startsWith('Belt_') ? 'Drive_Simple' : 'Drive_Cylinder');
      const control = targets.get(reference(old.In ?? old.Forward).address)!;
      const path = [...paths].find(([, node]) => node === control)![0];
      const folder = path.slice(0, path.lastIndexOf('/'));
      const follower = component(newAxis(name), 'Drive_FollowPosition');
      for (const [slot, suffix, type] of [
        ['Position', 'SetPos', 'PLCOutputFloat'], ['CurrentPosition', 'ActPos', 'PLCInputFloat'],
      ]) {
        const signal = target(follower[slot], type);
        assert.equal(signal, paths.get(`${folder}/${prefix}_${suffix}`));
        const config = component(signal, type);
        assert.equal(config.Name, `${prefix}_${suffix}`);
        assert.equal((config.Status as { Value: number }).Value, component(oldAxis(name), 'Drive').StartPosition);
        assert.equal(config.Active, 'Always');
        assert(!/%[IQ]|opc\.tcp|ns=/.test(config.Comment as string));
      }
    }
  });

  it('authors one single-axis MotionGroup per drive under PLC/Motion with V1 ownership and units', () => {
    assert.equal(v2.nodes.filter((node) => rv(node).MotionGroup).length, 13);
    assert.equal(v2.nodes.filter((node) => rv(node).MotionAxis).length, 13);
    for (const [name, , program] of AXES) {
      const node = paths.get(`PLC/Motion/${name}`)!;
      const group = component(node, 'MotionGroup');
      assert.equal(group.Kind, 'Cartesian'); assert.equal(group.Variable, `ax${name}`);
      assert.equal(target(group.Program, 'PLCProgram'), paths.get(`PLC/${program}`));
      assert.equal(group.Acceleration, 2000); assert.equal(group.Deceleration, 2000); assert.equal(group.Jerk, 100000);
      assert.equal(node.children?.length, 1);
      const axis = component(v2.nodes[node.children![0]], 'MotionAxis');
      assert.equal(axis.Name, 'X'); assert.equal(axis.Sign, 1); assert.equal(axis.Offset, 0);
      const follower = component(newAxis(name), 'Drive_FollowPosition');
      assert.deepEqual(axis.Setpoint, follower.Position); assert.deepEqual(axis.Feedback, follower.CurrentPosition);
      if (name.startsWith('Belt_')) {
        assert.equal(axis.Min, -1e9); assert.equal(axis.Max, 1e9);
        assert.equal(group.Velocity, component(oldAxis(name), 'Drive').TargetSpeed);
      } else {
        const cylinder = component(oldAxis(name), 'Drive_Cylinder');
        const home = cylinder.MinPos as number, work = cylinder.MaxPos as number;
        assert.equal(axis.Min, Math.min(home, work) - 1); assert.equal(axis.Max, Math.max(home, work) + 1);
        assert.equal(group.Velocity, Math.abs(work - home) / (cylinder.TimeOut as number));
      }
    }
  });

  it('retains legacy valve/motor tags but unbinds them from model reference slots', () => {
    const refs = new Set<string>();
    for (const node of v2.nodes) visitReferences(rv(node), (pos) => refs.add(reference(pos.value).address));
    for (const [name] of AXES) {
      const old = component(oldAxis(name), name.startsWith('Belt_') ? 'Drive_Simple' : 'Drive_Cylinder');
      for (const value of [old.In ?? old.Forward, old.Out ?? old.Backward]) {
        const address = reference(value).address;
        assert(targets.has(address), `Legacy signal removed: ${address}`);
        assert(!refs.has(address), `Legacy command still bound: ${address}`);
      }
    }
  });

  it('compiles all eleven programs, writes only outputs and no converted legacy command', () => {
    const legacy = new Set<string>();
    for (const [name] of AXES) {
      const old = component(oldAxis(name), name.startsWith('Belt_') ? 'Drive_Simple' : 'Drive_Cylinder');
      for (const value of [old.In ?? old.Forward, old.Out ?? old.Backward]) {
        legacy.add(targets.get(reference(value).address)!.name);
      }
    }
    const signals = new Map<string, string>(v2.nodes.flatMap((node) => Object.entries(rv(node))
      .filter(([type]) => /^PLC(?:Input|Output)/.test(type))
      .map(([type, config]): [string, string] => [(config as { Name?: string }).Name ?? node.name, type])));
    for (const node of v2.nodes.filter((node) => rv(node).PLCProgram)) {
      const result = compileSt(component(node, 'PLCProgram').Code as string);
      assert(result.program, `${node.name}: ${JSON.stringify(result.diagnostics)}`);
      assert(!result.diagnostics.some((d) => d.severity === 'error'));
      for (const ext of result.program.externals.filter((ext) => ext.written)) {
        const signal = ext.signalName ?? ext.name;
        assert(signals.get(signal)?.startsWith('PLCOutput'), `${node.name} writes input/unknown ${signal}`);
        assert(!legacy.has(signal), `${node.name} writes old command ${signal}`);
      }
      for (const fb of result.program.fbInstances) {
        assert(!fb.fbType.startsWith('ML_'), `${node.name}: nonportable ML block`);
        if (fb.fbType.startsWith('MC_')) assert(COMMON_MC.has(fb.fbType), `${node.name}: ${fb.fbType}`);
      }
      if (CONVERTED_PROGRAMS.has(node.name)) {
        const enable = result.program.externals.find((ext) => ext.name === 'SIM_MotionEnable');
        assert(enable?.read && !enable.written, `${node.name}: safety output is read-only`);
        const ack = result.program.externals.find((ext) => ext.name === 'BT6_Ack');
        assert(ack?.read && !ack.written, `${node.name}: acknowledge input is read-only`);
        assert.equal(signals.get('BT6_Ack'), 'PLCInputBool');
      }
    }
  });

  it('binds every PROGRAM VAR AXIS_REF to exactly its owning MotionGroup and marks the axes blocks', () => {
    let handles = 0;
    for (const node of v2.nodes.filter((node) => rv(node).PLCProgram)) {
      const code = component(node, 'PLCProgram').Code as string;
      const compiled = compileSt(code).program!;
      const groups = v2.nodes.filter((group) => rv(group).MotionGroup
        && reference(component(group, 'MotionGroup').Program).address === `#${idOf(node)}`);
      assert.deepEqual((compiled.motionHandles ?? []).map((handle) => [handle.name, handle.kind]).sort(),
        groups.map((group) => [component(group, 'MotionGroup').Variable, 'AXIS']).sort(), node.name);
      handles += compiled.motionHandles?.length ?? 0;
      if (!groups.length) { assert(!code.includes(MARKER)); continue; }
      assert.match(code, /\nVAR\n  \(\* ---- AXES ---- \*\)/);
      assert(programBody(code).includes(MARKER), `${node.name}: cyclic AXES block`);
      const executable = withoutComments(code);
      for (const [name] of AXES.filter(([, , owner]) => owner === node.name)) {
        for (const instance of [`pw${name}`, `rs${name}`, `rd${name}`, `h${name}`, `${name.startsWith('Belt_') ? 'vl' : 'mv'}${name}`]) {
          const calls = [...executable.matchAll(new RegExp(`\\b${instance}\\(([^;]*)\\);`, 'g'))];
          assert.equal(calls.length, 1, `${node.name}: ${instance} called once per scan`);
          assert.match(calls[0][1], new RegExp(`Axis := ax${name}\\b`));
        }
        if (!name.startsWith('Belt_')) {
          const follower = component(newAxis(name), 'Drive_FollowPosition');
          assert(code.includes(`${name}_HOME : REAL := ${Number(follower.HomePosition).toFixed(1)};`));
          assert(code.includes(`${name}_WORK : REAL := ${Number(follower.WorkPosition).toFixed(1)};`));
        }
      }
    }
    assert.equal(handles, 13);
  });

  it('retains every local command through takeover and reissues the target after power returns', () => {
    for (const node of v2.nodes.filter((node) => CONVERTED_PROGRAMS.has(node.name) && rv(node).PLCProgram)) {
      const code = component(node, 'PLCProgram').Code as string;
      const tail = withoutComments(code.slice(code.lastIndexOf(MARKER)));
      assert.match(tail, /axesEnabled := RV_SimulationMode AND SIM_MotionEnable;/);
      for (const [name, , owner] of AXES.filter(([, , owner]) => owner === node.name)) {
        assert.equal(owner, node.name);
        const suffixes = name.startsWith('Belt_') ? ['Fwd', 'Rev'] : ['Home', 'Work'];
        for (const suffix of suffixes) {
          assert(!new RegExp(`\\bcmd${name}${suffix}\\s*:=`).test(tail), `${name}: AXES tail must retain commands`);
        }
        assert(tail.includes(`pw${name}(Axis := ax${name}, Enable := axesEnabled);`));
        assert(tail.includes(`ready${name} := axesEnabled AND pw${name}.Status AND NOT fault${name}`));
        assert(tail.includes(`request${name} := 0;\n  IF ready${name} THEN`));
        assert(tail.includes(`IF request${name} <> last${name} THEN\n    execute${name} := FALSE;\n    last${name} := request${name};`));
        assert(tail.includes(`execute${name} := request${name} <> 0;`));
      }
    }
  });

  it('latches BT6 acknowledgement and resets faults only at standstill, independently of power', () => {
    for (const node of v2.nodes.filter((node) => CONVERTED_PROGRAMS.has(node.name) && rv(node).PLCProgram)) {
      const code = withoutComments(component(node, 'PLCProgram').Code as string);
      assert.match(code, /acknowledgeAxes\s*:\s*R_TRIG;/);
      assert.equal([...code.matchAll(/acknowledgeAxes\(CLK := BT6_Ack\);/g)].length, 1);
      for (const [name] of AXES.filter(([, , owner]) => owner === node.name)) {
        assert(code.includes(`IF RV_SimulationMode AND acknowledgeAxes.Q AND fault${name} THEN acknowledge${name} := TRUE; END_IF;`));
        const reset = new RegExp(`\\breset${name} := ([^;]+);`).exec(code)?.[1];
        assert(reset, `${name}: reset request`);
        for (const condition of [`RV_SimulationMode`, `acknowledge${name}`, `fault${name}`, `still${name}.Q`]) {
          assert(reset.split(' AND ').includes(condition), `${name}: reset requires ${condition}`);
        }
        assert(!/axesEnabled|SIM_MotionEnable|\.Status/.test(reset), `${name}: ack must reset with power off`);
        assert(code.includes(`still${name}(IN := rd${name}.Valid AND sampled${name} AND ABS(rd${name}.Position - previous${name}) < 0.000001, PT := T#50ms);`));
        assert(code.includes(`rs${name}(Axis := ax${name}, Execute := reset${name});`));
        assert(code.includes(`IF rs${name}.Done OR NOT fault${name} THEN acknowledge${name} := FALSE; END_IF;`));
      }
    }
  });

  it('documents V2 motion and unbound legacy commands in the scene note while retaining V1 credits', () => {
    const oldNote = component(v1.scenes[0], 'NodeKnowledge').Note as string;
    const note = component(v2.scenes[0], 'NodeKnowledge').Note as string;
    const credits = oldNote.split('\n').find((line) => line.startsWith('> **Credits:**'));
    assert(credits);
    assert(note.includes(credits), 'V1 credits must be preserved verbatim');
    for (const content of ['Version 2', '13 axes', 'nine handling servo axes', 'four conveyor belt axes',
      'MC_MoveAbsolute', 'MC_MoveVelocity', '_SetPos', '_ActPos', 'Drive_FollowPosition', 'InHome/InWork',
      'legacy valve/belt outputs', 'unbound', 'BT6_Ack']) assert(note.includes(content), `Missing V2 note content: ${content}`);
    assert(!note.includes('Every cylinder, sensor, zone, belt and lamp is bound to them;'));
    assert(!note.includes('their outputs fall back to false'));
    const expected = structuredClone(v1.scenes[0].extras);
    (expected!.realvirtual!.NodeKnowledge as Record<string, unknown>).Note = note;
    // V2 carries its own description in the file (the manifest only mirrors it).
    const info = v2.scenes[0].extras!.realvirtual!.DocumentInfo as Record<string, unknown>;
    assert.match(String(info.summary), /PLCopen motion/);
    assert.match(String(info.description), /^# Laser Welding Assembly Station \(Motion\)/);
    assert.notDeepEqual(info, v1.scenes[0].extras!.realvirtual!.DocumentInfo);
    (expected!.realvirtual as Record<string, unknown>).DocumentInfo = info;
    // Each file embeds the macro its own editor session recorded (plan-2361).
    const macroNames = (scene: ModelNode) => (rv(scene).Macros as Array<{ name: string }>).map((m) => m.name);
    // plan-2709 P4a (Private 450a6286): the editor save recorded Showcase authoring.
    // Gallery category of V1 changed through editor.setField (Thomas 11.12.2026), recorded as its own macro.
    assert.deepEqual(macroNames(v1.scenes[0]), ['lw-v1-mu-data', 'plan-2709-showcase', 'gallery-categories-1211']);
    // plan-2709 P4a (Private 450a6286): the Motion editor save also recorded Showcase authoring.
    assert.deepEqual(macroNames(v2.scenes[0]), ['lw-v2-mu-data', 'plan-2709-showcase', 'gallery-categories-1211']);
    (expected!.realvirtual as Record<string, unknown>).Macros = rv(v2.scenes[0]).Macros;
    // plan-2709 P4a (Private 450a6286): V1 and Motion intentionally carry different Showcase categories.
    (expected!.realvirtual as Record<string, unknown>).Showcase = rv(v2.scenes[0]).Showcase;
    assert.deepEqual(v2.scenes[0].extras, expected, 'Only the scene knowledge Note, the description, the macro and Showcase change');
  });

  it('preserves all V1 step chains exactly apart from command identifiers', () => {
    for (const node of v2.nodes.filter((node) => rv(node).PLCProgram)) {
      const old = oldPaths.get(`PLC/${node.name}`)!;
      const v1Code = component(old, 'PLCProgram').Code as string;
      const v2Code = component(node, 'PLCProgram').Code as string;
      if (!CONVERTED_PROGRAMS.has(node.name)) {
        assert.equal(v2Code, v1Code, `${node.name}: untouched program`);
        continue;
      }
      const reversed = new Map<string, string>();
      for (const [name, , owner] of AXES.filter(([, , owner]) => owner === node.name)) {
        assert.equal(owner, node.name);
        const belt = name.startsWith('Belt_');
        const control = component(oldAxis(name), belt ? 'Drive_Simple' : 'Drive_Cylinder');
        const tags = [control.In ?? control.Forward, control.Out ?? control.Backward]
          .map((value) => targets.get(reference(value).address)!.name);
        for (const [i, suffix] of (belt ? ['Fwd', 'Rev'] : ['Home', 'Work']).entries()) reversed.set(`cmd${name}${suffix}`, tags[i]);
      }
      const body = programBody(v2Code);
      const originalBody = body.slice(0, body.indexOf(`  ${MARKER}`))
        .replace(/\(\*[\s\S]*?\*\)|\/\/[^\n]*|\b[A-Za-z_][A-Za-z0-9_]*\b/g, (token) => reversed.get(token) ?? token);
      assert.equal(originalBody, programBody(v1Code), `${node.name}: original transitions, waits and edges`);
    }
  });

  it('V1 carries no dead nodes any more, V2 remaps every live hierarchy edge and preserves other content', () => {
    assert.equal(seeds.parent.filter((parent: number) => parent === -2).length, 0);
    assert.equal(v2.nodes.filter((node) => /_sensorRay/.test(node.name)).length, SENSOR_RAY_GIZMOS);
    assert.equal(v2.nodes.length, v1.nodes.length + 53 + SENSOR_RAY_GIZMOS);
    assert.equal(seedNodeIdsForFile(v2, v2.scene ?? 0).parent.filter((p: number) => p !== -2).length, v2.nodes.length);
    assert.equal(v1.skins, undefined); assert.equal(v1.animations, undefined);
    const axisIds = new Set(AXES.map(([name]) => idOf(oldAxis(name))));
    const known = new Set(seeds.ids.filter((id): id is string => id !== undefined).map(v2id));
    const additions = new Set(v2.nodes.map(idOf).filter((id) => !known.has(id)));
    for (const [index, old] of v1.nodes.entries()) {
      if (seeds.parent[index] === -2) { assert(!targets.has(`#${idOf(old)}`)); continue; }
      const next = targets.get(`#${v2id(idOf(old))}`)!;
      assert(next);
      const expected = structuredClone(old), actual = structuredClone(next);
      const oldEdges = (old.children ?? []).map((i) => v2id(idOf(v1.nodes[i])));
      const newEdges = (next.children ?? []).map((i) => idOf(v2.nodes[i])).filter((id) => !additions.has(id));
      assert.deepEqual(newEdges, oldEdges, `Remapped children of ${old.name}`);
      delete expected.children; delete actual.children;
      if (sameNode.has(idOf(old))) { delete expected.extras!.realvirtual!.NodeId; delete actual.extras!.realvirtual!.NodeId; }
      if (axisIds.has(idOf(old))) {
        delete expected.extras!.realvirtual!.Drive_Cylinder;
        delete expected.extras!.realvirtual!.Drive_Simple;
        delete actual.extras!.realvirtual!.Drive_FollowPosition;
      }
      if (rv(old).PLCProgram && CONVERTED_PROGRAMS.has(old.name)) {
        (actual.extras!.realvirtual!.PLCProgram as Record<string, unknown>).Code = component(old, 'PLCProgram').Code;
      }
      // Since V1's first web save the two files no longer share mesh/material indices or binary
      // buffers (the save drops unused meshes and renumbers): a mesh is compared by its content key.
      assert.equal(actual.mesh === undefined, expected.mesh === undefined, `Mesh of ${old.name}`);
      if (expected.mesh !== undefined) {
        assert.deepEqual(meshKey(v2, actual.mesh as number), meshKey(v1, expected.mesh as number), `Mesh of ${old.name}`);
      }
      delete expected.mesh; delete actual.mesh;
      // References to nodes both files gained in the editor carry each file's own NodeId.
      visitReferences(expected.extras?.realvirtual ?? {}, (pos) => {
        const ref = pos.value as { address?: string };
        if (typeof ref.address === 'string' && ref.address.startsWith('#')) ref.address = `#${v2id(ref.address.slice(1))}`;
      });
      // Every editor save of V1 recomposes node matrices (float noise ~1e-16, e.g. the gallery category save of
      // 11.12.2026); V2 keeps the values of its own build. Equal within 1e-9 counts as preserved.
      for (const key of ['matrix', 'translation', 'rotation', 'scale'] as const) {
        const ea = expected[key] as number[] | undefined, aa = actual[key] as number[] | undefined;
        if (ea && aa && ea.length === aa.length && ea.every((v, k) => Math.abs(v - aa[k]) <= 1e-9)) (actual as Record<string, unknown>)[key] = ea;
      }
      assert.deepEqual(actual, expected, `Preserved content of ${old.name}`);
    }
    assert.deepEqual(v2.scenes[0].nodes && (v2.scenes[0].nodes as number[]).map((i) => idOf(v2.nodes[i])),
      (v1.scenes[0].nodes as number[]).map((i) => idOf(v1.nodes[i])));
    const INDEXED = new Set(['nodes', 'scenes', 'meshes', 'accessors', 'bufferViews', 'buffers', 'materials', 'textures', 'images', 'samplers']);
    for (const key of Object.keys(v1).filter((key) => !INDEXED.has(key))) {
      assert.deepEqual(v2[key], v1[key], `Unchanged glTF ${key}`);
    }
    const materialNames = (m: Model) => new Set(((m.materials ?? []) as Array<{ name?: string }>).map((x) => x.name));
    for (const name of materialNames(v1)) assert(materialNames(v2).has(name), `Material ${name} kept in V2`);
    assert.equal(v2.nodes.filter((node) => rv(node).PLCProgram).length, 11);
    for (const [path, old] of oldPaths) {
      if (rv(old).WebOperatorPanel || (rv(old).PLCProgram && !CONVERTED_PROGRAMS.has(old.name))) {
        assert.deepEqual(rv(paths.get(path)!), rv(old));
      }
    }
  });

  it('uses every original load identity and only resolvable address-form references throughout', () => {
    assert.equal(rv(v2.scenes[0]).idVersion, 1);
    const ids = v2.nodes.map(idOf);
    assert(ids.every((id) => typeof id === 'string' && id.length > 0));
    assert.equal(new Set(ids).size, ids.length);
    for (const [i, seed] of seeds.ids.entries()) {
      if (seeds.parent[i] !== -2) assert(targets.has(`#${v2id(seed!)}`), `Missing V1 load id at ${i}`);
    }
    let count = 0;
    for (const holder of [...v2.nodes, ...v2.scenes]) visitReferences(rv(holder), (pos) => {
      assert.equal(pos.form, 'address');
      const ref = pos.value as { address: string; path?: string; unresolvedPath?: string };
      assert(!('path' in ref)); assert(!('unresolvedPath' in ref));
      assert.match(ref.address, /^#[0-9a-f-]{36}$/);
      assert(targets.has(ref.address) || ref.address === `#${seeds.rootId}`);
      count++;
    });
    // 434 + the five Drive_Gear masters of the index lift carriers + the MU data readers and writers
    assert.equal(count, 439 + MU_DATA_REFERENCES);
    const canonical = JSON.stringify(v2);
    stampJsonIdentity(v2);
    assert.equal(JSON.stringify(v2), canonical, 'Migration must be idempotent');
  });

  it('registers the released V2 immediately after V1 with exact artifact metadata', () => {
    const manifest = JSON.parse(readFileSync(resolve(ROOT, '../realvirtual-WebViewer-Private~/projects/LaserWeldingAssemblyStation/project.json'), 'utf8'));
    const index = manifest.documents.findIndex((doc: { path: string }) => doc.path === 'LaserWeldingAssemblyStation.glb');
    const doc = manifest.documents[index + 1];
    assert.equal(doc.id, 'doc_laserweldingassemblystation-motion_1hfm1gk');
    assert.equal(doc.name, 'Laser Welding Assembly Station (Motion)');
    assert.equal(doc.path, 'LaserWeldingAssemblyStation-Motion.glb');
    assert.equal(doc.mode, 'commissioning'); assert.equal(doc.devOnly, undefined, 'V2 is released: no devOnly');
    assert.equal(doc.sha256, sha(bytes)); assert.equal(doc.sizeBytes, bytes.length);
    assert.match(JSON.stringify(doc.documentInfo), /PLCopen motion/);
    assert.equal(manifest.documents[index].sha256, EXPECTED_SHA);
  });
});
