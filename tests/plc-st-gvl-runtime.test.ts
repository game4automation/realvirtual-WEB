// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, describe, expect, it, vi } from 'vitest';
import { Object3D, Scene } from 'three';
import { RVPlcRuntime } from '@rv-private/plc/rv-plc-runtime';
import { RVPlcDesScheduler } from '@rv-private/plc/rv-plc-des-scheduler';
import type { PlcLibrarySource } from '@rv-private/plc/rv-plc-library';
import { NodeRegistry } from '../src/core/engine/rv-node-registry';
import { setNodeId } from '../src/core/engine/rv-node-id';
import { SignalStore } from '../src/core/engine/rv-signal-store';
import { cycleRunnerFixture } from './des/cycle-runner-fixture';
import { RVScriptSandbox } from '@rv-private/plc/rv-script-sandbox';
import { compileSt } from '@rv-private/plc/st-compiler';
import { PlcPlugin } from '@rv-private/plugins/plc/plc-plugin';
import { PluginContextImpl } from '../src/core/rv-plugin-context';
import { getPlcRuntime } from '../src/core/plc-control';
import type { RVViewer } from '../src/core/rv-viewer';
import { createTestViewer, type TestSignalStore } from './helpers/test-viewer';

const cleanup: (() => void)[] = [];
afterEach(() => { cleanup.splice(0).reverse().forEach(dispose => dispose()); vi.restoreAllMocks(); });
const P = (body = '', declarations = '') => `PROGRAM Main ${declarations} ${body} END_PROGRAM`;
const library = (initial = 7, overrides: Partial<PlcLibrarySource> = {}): PlcLibrarySource => ({
  documentId: 'document', nodeId: 'globals', path: 'Cell/Globals', name: 'GVL_Cell', order: 0, active: true,
  code: `{attribute 'qualified_only'} VAR_GLOBAL count : INT := ${initial}; readOnly : INT := 13; END_VAR`, ...overrides,
});

function fixture(store = new SignalStore()) {
  const runtime = new RVPlcRuntime(store);
  cleanup.push(() => runtime.dispose());
  return { store, runtime };
}
async function deploy(runtime: RVPlcRuntime, path: string, body: string, order = 0, declarations = '') {
  const runner = runtime.ensure(path, 'Main', order);
  expect((await runner.deploy(P(body, declarations))).filter(d => d.severity === 'error')).toEqual([]);
  await runner.run();
  return runner;
}

describe('GVL signals and AT binding in the PLC runtime', () => {
  it.each([
    ['BYTE', 256, 0], ['INT', 65535, -1], ['INT', 12.75, 12],
  ] as const)('writes normalized %s outputs against raw values in Continuous and DES', async (type, raw, expected) => {
    for (const mode of ['continuous', 'des-image'] as const) {
      const { runtime, store } = fixture();
      store.register('x', 'Model/x', raw, 'PLCOutputInt');
      const runner = await deploy(runtime, 'Normalize', 'x := x;', 0, `VAR_EXTERNAL x : ${type}; END_VAR`);
      store.resetWriterInventory();
      if (mode === 'continuous') runtime.tick(1 / 60);
      else {
        // DES reads its process image; absent image inputs have typed defaults.
        const image = new Map([['x', raw]]);
        expect(runner.scanAt(0, image).outputsChanged).toBe(true);
        expect(runner.scanAt(0, new Map([['x', expected]])).outputsChanged).toBe(false);
      }
      expect(store.get('x')).toBe(expected);
      expect(store.getType('x')).toBe('PLCOutputInt');
      expect(store.getWriterInventory()).toEqual([
        expect.objectContaining({ signal: 'x', writeCount: 1, writerId: expect.stringMatching(/^plc:/) }),
      ]);
    }
  });

  it.each(['binding', 'sandbox'] as const)('rolls back all provisional registrations and preserves GVL reset values after a %s failure', async failure => {
    const { runtime, store } = fixture();
    const runner = runtime.ensure('Owner', 'Main');
    expect(await runner.deploy('VAR_GLOBAL old : INT := 5; retained : INT := 7; END_VAR ' + P())).toEqual([]);
    store.createWriter('test', 'plugin').setMany({ old: 42, retained: 43 });
    const candidate = 'VAR_GLOBAL fresh : INT := 9; retained : INT := 99; END_VAR ' + P(
      failure === 'binding' ? 'Out := TRUE; RV_FirstScan := FALSE;' : 'Out := TRUE;',
      `VAR marker AT %MW1 : WORD := 17; END_VAR VAR_EXTERNAL Out : BOOL; ${failure === 'binding' ? 'RV_FirstScan : BOOL;' : ''} END_VAR`);
    if (failure === 'sandbox') vi.spyOn(RVScriptSandbox, 'create').mockRejectedValueOnce(new Error('sandbox construction refused'));
    const findings = await runner.deploy(candidate);
    expect(runner.state).toBe('error');
    expect(findings.some(d => d.severity === 'error' && (failure === 'binding' ? /read-only/.test(d.message) : /sandbox construction/.test(d.message)))).toBe(true);
    for (const name of ['fresh', 'marker', 'Out']) expect(store.get(name)).toBeUndefined();
    expect(store.get('old')).toBe(42); expect(store.get('retained')).toBe(43);
    await runtime.reset();
    expect(store.get('old')).toBe(5); expect(store.get('retained')).toBe(7);
    for (const name of ['fresh', 'marker', 'Out']) expect(store.get(name)).toBeUndefined();
  });

  it.each([
    ['x : BOOL := TRUE;', 'X : INT := 5;'],
    ['x : INT := 5;', 'X : INT := 6;'],
    ['x : INT := 5;', 'other : INT := 5;'],
  ])('diagnoses both PROGRAM sources for GVL type, initial and namespace collisions (%s / %s)', async (first, second) => {
    const { runtime, store } = fixture();
    const a = runtime.ensure('Cell/A', 'Main'), b = runtime.ensure('Cell/B', 'Main');
    expect(await a.deploy(`VAR_GLOBAL ${first} END_VAR ${P()}`)).toEqual([]);
    const before = store.get('x');
    const findings = await b.deploy(`VAR_GLOBAL ${second} END_VAR ${P()}`);
    for (const sourceId of ['Cell/A', 'Cell/B']) expect(findings).toContainEqual(expect.objectContaining({
      severity: 'error', sourceId, message: expect.stringMatching(/Cell\/A.+Cell\/B|Cell\/B.+Cell\/A/),
    }));
    expect(store.get('x')).toBe(before); expect(store.get('X')).toBeUndefined();
    expect(store.get('other')).toBeUndefined();
    await runtime.reset(); expect(store.get('x')).toBe(before);
  });

  it.each(['Main', 'Secondary'])('shares an identical PROGRAM GVL case-insensitively until its last user is removed (%s)', async programName => {
    const { runtime, store } = fixture();
    const a = runtime.ensure('Cell/A', 'Main'), b = runtime.ensure('Cell/B', 'Main');
    expect(await a.deploy('VAR_GLOBAL x : INT := 5; END_VAR ' + P('x := 8;'))).toEqual([]);
    expect(await b.deploy('VAR_GLOBAL X : INT := 5; END_VAR ' + P('seen := X;', 'VAR seen : INT; END_VAR')
      .replace('PROGRAM Main', `PROGRAM ${programName}`))).toEqual([]);
    await a.run(); await b.run(); b.setOnlineView(true); runtime.tick(1 / 60);
    expect(store.get('x')).toBe(8); expect(store.get('X')).toBeUndefined();
    expect(b.watch().get('seen')).toBe(8);
    runtime.remove('Cell/A'); expect(store.get('x')).toBe(8);
    await runtime.reset(); expect(store.get('x')).toBe(5);
    runtime.remove('Cell/B'); expect(store.get('x')).toBeUndefined();
  });

  it('checks PROGRAM globals against Library globals and reports both sources', async () => {
    const { runtime, store } = fixture();
    await runtime.setLibraries([library(0, { code: 'VAR_GLOBAL x : BOOL := TRUE; END_VAR' })]);
    const findings = await runtime.ensure('Cell/Program', 'Main').deploy('VAR_GLOBAL X : INT := 5; END_VAR ' + P());
    expect(findings).toContainEqual(expect.objectContaining({ severity: 'error',
      message: expect.stringMatching(/clashes between.*GVL_Cell.*program/) }));
    expect(store.get('x')).toBe(true); expect(store.get('X')).toBeUndefined();
  });

  it('rejects a newly added Library GVL that collides with a deployed PROGRAM declaration', async () => {
    const { runtime, store } = fixture();
    expect(await runtime.ensure('Cell/Program', 'Main').deploy('VAR_GLOBAL x : BOOL := TRUE; END_VAR ' + P())).toEqual([]);
    await runtime.setLibraries([library(0, { code: 'VAR_GLOBAL X : INT := 5; END_VAR' })]);
    for (const sourceId of ['Cell/Globals', 'Cell/Program']) expect(runtime.libraryDiagnostics()).toContainEqual(expect.objectContaining({
      severity: 'error', sourceId, message: expect.stringMatching(/Cell\/Globals.+Cell\/Program|Cell\/Program.+Cell\/Globals/),
    }));
    expect(store.get('x')).toBe(true); expect(store.get('X')).toBeUndefined();
    await runtime.reset(); expect(store.get('x')).toBe(true);
  });

  it('transports AT-%M initials from declaration to artifact, registration and reset through the runtime writer', async () => {
    const { runtime, store } = fixture();
    const source = P('seen := marker;', 'VAR marker AT %MW1 : WORD := 17; seen : WORD; END_VAR');
    const result = compileSt(source);
    expect(result.diagnostics.filter(d => d.severity === 'error')).toEqual([]);
    expect(result.program!.externals).toContainEqual(expect.objectContaining({ name: 'marker', atDirection: 'M', initial: 17 }));
    const runner = runtime.ensure('Marker', 'Main');
    expect((await runner.deploy(source)).filter(d => d.severity === 'error')).toEqual([]);
    expect(store.get('marker')).toBe(17); expect(store.getPath('marker')).toBe('PLC/marker');
    expect(store.getWriterInventory()).toContainEqual(expect.objectContaining({ signal: 'marker', writerId: 'plc-runtime:gvl' }));
    runner.setOnlineView(true); await runner.run(); runtime.tick(1 / 60);
    expect(runner.watch().get('seen')).toBe(17);
    store.createWriter('test', 'plugin').set('marker', 99); store.resetWriterInventory();
    await runtime.reset(); runtime.tick(1 / 60);
    expect(runner.watch().get('seen')).toBe(17);
    expect(store.getWriterInventory()).toContainEqual(expect.objectContaining({ signal: 'marker', writerId: 'plc-runtime:gvl', writeCount: 1 }));
    expect(runtime.outputStartValues('reset').has('marker')).toBe(false);
    expect((await runner.deploy(source.replace(':= 17', ':= 23'))).filter(d => d.severity === 'error')).toEqual([]);
    expect(store.get('marker')).toBe(17);
    await runtime.reset(); expect(store.get('marker')).toBe(23);
  });

  it('releases AT-%M registrations after the last user on remove and redeploy, preserving foreign owners', async () => {
    const { runtime, store } = fixture();
    store.register('foreign', 'Model/Foreign', 31, 'PLCOutputInt');
    const declarations = 'VAR marker AT %MW1 : WORD := 17; foreign AT %MW2 : WORD := 9; END_VAR';
    await deploy(runtime, 'A', '', 0, declarations);
    const b = await deploy(runtime, 'B', '', 1, declarations);
    store.addOwnerPath('marker', 'Model/Marker', 0);
    const release = vi.spyOn(store, 'unregisterPath');
    runtime.remove('A'); expect(store.getByPath('PLC/marker')).toBe(17);
    expect((await b.deploy(P())).filter(d => d.severity === 'error')).toEqual([]);
    expect(release).toHaveBeenCalledWith('PLC/marker', 'marker');
    expect(store.getByPath('PLC/marker')).toBeUndefined(); expect(store.get('marker')).toBe(17);
    expect(store.getPath('marker')).toBe('Model/Marker'); expect(store.get('foreign')).toBe(31);
    await deploy(runtime, 'Temporary', '', 0, 'VAR temporary AT %MB1 : BYTE; END_VAR');
    runtime.remove('Temporary'); expect(store.get('temporary')).toBeUndefined();
  });

  it('preserves a foreign replacement of an AT-%M registration path', async () => {
    const { runtime, store } = fixture();
    await deploy(runtime, 'Marker', '', 0, 'VAR marker AT %MW1 : WORD := 17; END_VAR');
    store.unregisterPath('PLC/marker', 'marker'); store.register('replacement', 'PLC/marker', 42);
    runtime.remove('Marker'); expect(store.getByPath('PLC/marker')).toBe(42);
  });

  it('uses exact node lookup and reuses the occurrence writer across repeated scans', async () => {
    const { runtime, store } = fixture();
    const scene = new Scene(), node = new Object3D(), registry = new NodeRegistry();
    setNodeId(node, 'writer-program'); scene.add(node);
    registry.registerNode('Cell/PLC', node); registry.registerNodeId(node); runtime.setMotionScene(scene, registry);
    await deploy(runtime, 'Cell/PLC', 'Out := TRUE;', 0, 'VAR_EXTERNAL Out : BOOL; END_VAR');
    const guessing = vi.spyOn(registry, 'getNode').mockImplementation(() => { throw new Error('allocating lookup in scan'); });
    const writer = vi.spyOn(store, 'createWriter');
    for (let i = 0; i < 8; i++) runtime.tick(1 / 60);
    expect(guessing).not.toHaveBeenCalled();
    expect(writer).toHaveBeenCalledTimes(1);
    expect(store.getWriterInventory()).toEqual([expect.objectContaining({ signal: 'Out',
      writerId: `plc:${registry.getAddressForNode(node)}`, writeCount: 8 })]);
  });

  it('rebinds cached PlcPlugin writers from Store A through model clear to Store B and stops writes after remove or disable', async () => {
    const host = createTestViewer();
    Object.assign(host, { _simLoop: host.simLoop, connectionState: 'Disconnected' });
    const viewer = host as unknown as RVViewer;
    const storeA = new SignalStore(), storeB = new SignalStore();
    const plugin = new PlcPlugin();
    cleanup.push(() => plugin.dispose());
    const installModel = (store: SignalStore) => {
      const scene = new Scene(), registry = new NodeRegistry(), node = new Object3D();
      scene.name = 'Cell'; node.name = 'PLC'; setNodeId(node, 'same-program-asset'); scene.add(node);
      node.userData.realvirtual.PLCProgram = { Name: 'Main', Active: true, Code:
        'VAR_GLOBAL count : INT := 7; END_VAR ' + P('count := count + 1; marker := marker + 1; Out := TRUE;',
          'VAR marker AT %MW1 : WORD := 17; END_VAR VAR_EXTERNAL Out : BOOL; END_VAR') };
      const path = NodeRegistry.computeNodePath(node);
      registry.registerNode(path, node); registry.registerNodeId(node);
      Object.assign(host, { scene, registry }); host._setSignalStore(store as unknown as TestSignalStore);
      return { scene, node, path };
    };
    installModel(storeA);
    const context = new PluginContextImpl(viewer).forPlugin('plc');
    plugin.init(viewer, context); plugin.onModelLoaded(undefined, viewer); await plugin.whenProgramsReady();
    const runtime = getPlcRuntime() as RVPlcRuntime;
    const runnerA = runtime.programs().find(p => p.path)!.path;
    const oldRunner = runtime.program(runnerA)!;
    host._tickOnce(1 / 60);
    expect(storeA.get('count')).toBe(8); expect(storeA.get('marker')).toBe(18); expect(storeA.get('Out')).toBe(true);
    // Populate the cached reset handle in A as well as the scan writer.
    host.emit('simulation-reset', {}); await plugin.whenResetSettled();
    expect(storeA.getWriterInventory()).toEqual(expect.arrayContaining([
      expect.objectContaining({ writerId: 'plc-runtime:gvl' }), expect.objectContaining({ writerId: expect.stringMatching(/^plc:#/) }),
    ]));
    plugin.onModelCleared(viewer); host._setSignalStore(null); storeA.resetWriterInventory();
    expect(context.signals).toBeNull();
    const modelB = installModel(storeB);
    plugin.onModelLoaded(undefined, viewer); await plugin.whenProgramsReady();
    expect(getPlcRuntime()).toBe(runtime);
    storeB.resetWriterInventory(); oldRunner.tick(1 / 60); host._tickOnce(1 / 60);
    expect(storeB.get('count')).toBe(8); expect(storeB.get('marker')).toBe(18); expect(storeB.get('Out')).toBe(true);
    host.emit('simulation-reset', {}); await plugin.whenResetSettled();
    expect(storeB.get('count')).toBe(7); expect(storeB.get('marker')).toBe(17); expect(storeB.get('Out')).toBe(false);
    expect(storeB.getWriterInventory()).toEqual(expect.arrayContaining([
      expect.objectContaining({ signal: 'count', writerId: 'plc-runtime:gvl' }),
      expect.objectContaining({ signal: 'marker', writerId: 'plc-runtime:gvl' }),
      expect.objectContaining({ signal: 'Out', writerId: expect.stringMatching(/^plc:#/) }),
    ]));
    expect(storeA.getWriterInventory()).toEqual([]);
    const removedRunner = runtime.program(modelB.path)!;
    host.emit('layout-content-removed', { root: modelB.node, path: modelB.path }); modelB.scene.remove(modelB.node);
    await plugin.whenProgramsReady(); storeB.resetWriterInventory();
    removedRunner.tick(1 / 60); host._tickOnce(1 / 60); await runtime.reset();
    expect(storeB.getWriterInventory()).toEqual([]); expect(storeB.get('marker')).toBeUndefined();
    // A fresh placement recreates the runtime-owned marker before deactivation.
    modelB.scene.add(modelB.node); host.emit('layout-content-added', { root: modelB.node });
    await plugin.whenProgramsReady(); host._tickOnce(1 / 60);
    const disabledRunner = runtime.program(modelB.path)!;
    expect(storeB.get('marker')).toBe(18);
    plugin.onDeactivate(viewer); storeB.resetWriterInventory();
    disabledRunner.tick(1 / 60); host._tickOnce(1 / 60);
    host.emit('simulation-reset', {}); await plugin.whenResetSettled();
    expect(storeB.get('marker')).toBeUndefined(); expect(storeB.get('count')).toBeUndefined();
    expect(storeB.getWriterInventory()).toEqual([]); expect(storeA.getWriterInventory()).toEqual([]);
  });

  it('registers even unused/read-only globals and passes a write to the later program in one tick', async () => {
    const { runtime, store } = fixture();
    await runtime.setLibraries([library()]);
    expect(store.get('GVL_Cell.readOnly')).toBe(13);
    expect(store.getPath('GVL_Cell.count')).toBe('PLC/GVL/GVL_Cell.count');
    await deploy(runtime, 'Cell/A', 'GVL_Cell.count := 9;', 0);
    const b = await deploy(runtime, 'Cell/B', 'observed := GVL_Cell.count;', 1, 'VAR observed : INT; END_VAR');
    b.setOnlineView(true);
    runtime.tick(1 / 60);
    expect(b.watch().get('observed')).toBe(9);
    expect(store.getType('GVL_Cell.count')).toBeUndefined();
    expect(runtime.conflicts()).toEqual([]);
    await deploy(runtime, 'Cell/C', 'GVL_Cell.count := 10;', 2);
    expect(runtime.conflicts()).toContainEqual({ signal: 'GVL_Cell.count', programs: ['Main', 'Main'] });
  });

  it('resets from declarations once, independent of staggered deployments, and updates initials after library redeploy', async () => {
    const { runtime, store } = fixture();
    await runtime.setLibraries([library()]);
    await deploy(runtime, 'A', 'GVL_Cell.count := 20;');
    runtime.tick(1 / 60);
    await deploy(runtime, 'B', 'observed := GVL_Cell.count + GVL_Cell.readOnly;', 1, 'VAR observed : INT; END_VAR');
    expect(store.get('GVL_Cell.count')).toBe(20);
    store.createWriter('test', 'plugin').set('GVL_Cell.readOnly', 99);
    store.resetWriterInventory();
    await runtime.reset();
    expect(store.get('GVL_Cell.count')).toBe(7);
    expect(store.get('GVL_Cell.readOnly')).toBe(13);
    expect(store.getWriterInventory().filter(row => row.writerId === 'plc-runtime:gvl'))
      .toEqual(expect.arrayContaining([expect.objectContaining({ signal: 'GVL_Cell.readOnly', writeCount: 1, writerKind: 'plugin' })]));
    expect(runtime.outputStartValues('reset').has('GVL_Cell.count')).toBe(false);
    await runtime.setLibraries([library(4)]);
    expect(store.get('GVL_Cell.count')).toBe(7);
    await runtime.reset();
    expect(store.get('GVL_Cell.count')).toBe(4);
  });

  it('releases only owned paths on library removal, model clear and disposal, retaining a GLB owner of the same name', async () => {
    const { runtime, store } = fixture();
    store.register('GVL_Cell.readOnly', 'Model/Signals/Shared', 31, 'PLCOutputInt');
    await runtime.setLibraries([library()]);
    expect(store.get('GVL_Cell.readOnly')).toBe(31);
    await runtime.setLibraries([]);
    expect(store.get('GVL_Cell.count')).toBeUndefined();
    expect(store.get('GVL_Cell.readOnly')).toBe(31);
    expect(store.getPath('GVL_Cell.readOnly')).toBe('Model/Signals/Shared');
    await runtime.setLibraries([library()]);
    // A GLB owner added after runtime registration must survive release too.
    store.addOwnerPath('GVL_Cell.count', 'Model/Signals/Count', 0);
    runtime.clear();
    expect(store.get('GVL_Cell.count')).toBe(7);
    expect(store.getByPath('PLC/GVL/GVL_Cell.count')).toBeUndefined();
    await runtime.setLibraries([library(2, { code: 'VAR_GLOBAL temporary : BOOL; END_VAR' })]);
    runtime.dispose();
    expect(store.get('temporary')).toBeUndefined();
    expect(store.get('GVL_Cell.readOnly')).toBe(31);
  });

  it('does not register VAR_GLOBAL CONSTANT and diagnoses invalid/colliding GVL names', async () => {
    const { runtime, store } = fixture();
    await runtime.setLibraries([library(0, { code: 'VAR_GLOBAL CONSTANT Limit : INT := 4; END_VAR' })]);
    expect(store.get('Limit')).toBeUndefined();
    for (const name of ['', 'Invalid Name']) {
      await runtime.setLibraries([library(7, { name })]);
      expect(runtime.libraryDiagnostics().some(d => d.severity === 'error' && /gvlName/.test(d.message))).toBe(true);
    }
    await runtime.setLibraries([library(), library(1, { name: 'gvl_cell', nodeId: 'other', path: 'Cell/Other' })]);
    expect(runtime.libraryDiagnostics().some(d => /clashes between/.test(d.message))).toBe(true);
  });

  it('preserves a foreign registration that reuses a former GVL path', async () => {
    const { runtime, store } = fixture();
    await runtime.setLibraries([library()]);
    const path = 'PLC/GVL/GVL_Cell.count';
    store.unregisterPath(path, 'GVL_Cell.count');
    store.register('Replacement', path, 42, 'PLCOutputInt');
    await runtime.setLibraries([]);
    expect(store.get('Replacement')).toBe(42);
    expect(store.getByPath(path)).toBe(42);
  });

  it.each([false, true])('identifies two Main programs by full occurrence address (shared source NodeId: %s)', async sharedSource => {
    const { runtime, store } = fixture();
    const scene = new Scene(), registry = new NodeRegistry();
    const asset = new Object3D(); asset.name = 'PLC'; setNodeId(asset, 'same-source-program');
    asset.userData.realvirtual.PLCProgram = { Name: 'Main', Active: true };
    const nodes: Object3D[] = [];
    for (const placementId of ['left', 'right']) {
      const placement = new Object3D(); placement.name = placementId;
      // Two placements clone one authored asset, retaining its source NodeId.
      const program = sharedSource ? asset.clone(true) : new Object3D(); program.name = 'PLC';
      if (!sharedSource) setNodeId(program, `${placementId}-program`);
      program.userData.realvirtual.PLCProgram = { Name: 'Main', Active: true };
      placement.add(program); scene.add(placement);
      registry.registerOccurrence(placement, placementId);
      registry.registerNode(`${placementId}/PLC`, program);
      nodes.push(program);
    }
    runtime.setMotionScene(scene, registry);
    await runtime.setLibraries([library()]);
    for (const [index, node] of nodes.entries()) {
      await deploy(runtime, registry.getPathForNode(node)!, `GVL_Cell.count := ${index + 1}; Out${index} := TRUE;`, index,
        `VAR_EXTERNAL Out${index} : BOOL; END_VAR`);
    }
    runtime.tick(1 / 60);
    const identities = nodes.map(node => `plc:${registry.getAddressForNode(node)}`);
    expect(new Set(identities).size).toBe(2);
    for (const [index, id] of identities.entries()) {
      expect(store.getWriterInventory()).toEqual(expect.arrayContaining([
        expect.objectContaining({ signal: 'GVL_Cell.count', writerId: id, writerKind: 'plugin', slotContext: 'plc-program:Main' }),
        expect.objectContaining({ signal: `Out${index}`, writerId: id }),
      ]));
    }
    expect(store.getWriterInventory().some(row => row.writerId === 'unknown')).toBe(false);
  });

  it('binds AT by variable name or pragma, marks %Q written and keeps %M internal', async () => {
    const { runtime, store } = fixture();
    store.register('Sensor', 'Model/Sensor', true, 'PLCInputBool');
    const runner = runtime.ensure('AT', 'Main');
    const diagnostics = await runner.deploy(`PROGRAM Main
VAR
 input AT %IX0.0 : BOOL; (* @signal: Sensor *)
 output AT %QW2 : WORD;
 marker AT %MB4 : BYTE;
END_VAR
IF input THEN output := WORD#9; marker := BYTE#7; END_IF;
END_PROGRAM`);
    expect(diagnostics.filter(d => d.severity === 'error')).toEqual([]);
    expect(diagnostics).toContainEqual(expect.objectContaining({ severity: 'info',
      message: 'AT address %IX0.0 is not used for binding; the variable binds by name' }));
    await runner.run(); runtime.tick(1 / 60);
    expect(store.get('output')).toBe(9);
    expect(store.get('marker')).toBe(7);
    expect(store.getType('marker')).toBeUndefined();
    expect(store.get('%QW2')).toBeUndefined();
    expect(runner.desReadSet()).toContain('Sensor');
    expect(await runner.deploy(P('input := TRUE;', 'VAR input AT %I* : BOOL; END_VAR')))
      .toContainEqual(expect.objectContaining({ severity: 'error', message: expect.stringMatching(/read-only/) }));
  });

  it('keeps a live writer stable across reset and moves its identity to the adopted scene occurrence', async () => {
    const { runtime, store } = fixture();
    const live = runtime.selected;
    await live.deploy(P('Out := TRUE;', 'VAR_EXTERNAL Out : BOOL; END_VAR'));
    await live.run(); runtime.tick(1 / 60);
    const id = store.getWriterInventory().find(row => row.signal === 'Out')!.writerId;
    expect(id).toMatch(/^plc:live:/);
    await runtime.reset(); runtime.tick(1 / 60);
    expect(store.getWriterInventory().filter(row => row.signal === 'Out').map(row => row.writerId)).toEqual([id]);
    const scene = new Scene(), node = new Object3D(), registry = new NodeRegistry();
    setNodeId(node, 'adopted-program'); scene.add(node);
    node.userData.realvirtual.PLCProgram = { Name: 'Main' };
    registry.registerNode('Cell/PLC', node); registry.registerNodeId(node);
    runtime.setMotionScene(scene, registry);
    expect(runtime.ensure('Cell/PLC', 'Main')).toBe(live);
    store.resetWriterInventory(); runtime.tick(1 / 60);
    expect(store.getWriterInventory()).toContainEqual(expect.objectContaining({
      signal: 'Out', writerId: `plc:${registry.getAddressForNode(node)}`, writerKind: 'plugin',
    }));
    runtime.remove('Cell/PLC'); store.resetWriterInventory(); runtime.tick(1 / 60);
    expect(store.getWriterInventory()).toEqual([]);
  });

  it('wraps GVL values before their identified writer batch and normalizes reads in both scan modes', async () => {
    const { runtime, store } = fixture();
    await runtime.setLibraries([library(0, { code: 'VAR_GLOBAL small : BYTE := 255; wide : DINT := 2147483647; END_VAR' })]);
    const runner = await deploy(runtime, 'Wrap', 'small := small + 1; wide := wide * wide;');
    expect(store.getWriterInventory()).toContainEqual(expect.objectContaining({ signal: 'small', writerId: 'plc-runtime:gvl' }));
    store.resetWriterInventory(); // Measure the scan separately from identified GVL initialization.
    runtime.tick(1 / 60);
    expect(store.get('small')).toBe(0); expect(store.get('wide')).toBe(1);
    expect(store.getWriterInventory().filter(row => row.signal === 'small')).toEqual([
      expect.objectContaining({ writerKind: 'plugin', writerId: expect.stringMatching(/^plc:live:/) }),
    ]);
    store.createWriter('test', 'plugin').setMany({ small: 256, wide: 2147483647 });
    const image = new Map([['small', 256], ['wide', 2147483647]]);
    runner.scanAt(runner.simTimeSeconds, image);
    expect(store.get('small')).toBe(1); expect(store.get('wide')).toBe(1);
  });

  it('registers a read-only AT marker internally and a wildcard output even without an assignment', async () => {
    const { runtime, store } = fixture();
    const runner = await deploy(runtime, 'Marker', 'seen := marker;', 0,
      'VAR marker AT %MB0 : BYTE; output AT %Q* : BOOL; seen : BYTE; END_VAR');
    expect(store.get('marker')).toBe(0);
    expect(store.getType('marker')).toBeUndefined();
    expect(runner.writtenSignals).toContain('output');
    expect(runner.desReadSet()).toContain('marker');
    runtime.tick(1 / 60);
    expect(store.get('output')).toBe(false);
  });

  it('keeps legacy scene programs without occurrence addresses on distinct identified live writers', async () => {
    const { runtime, store } = fixture();
    const scene = new Scene(), node = new Object3D(), registry = new NodeRegistry();
    scene.add(node); registry.registerNode('Cell/PLC', node);
    runtime.setMotionScene(scene, registry);
    const other = new Object3D(); scene.add(other); registry.registerNode('Cell/Other', other);
    await deploy(runtime, 'Cell/PLC', 'Out := TRUE;', 0, 'VAR_EXTERNAL Out : BOOL; END_VAR');
    await deploy(runtime, 'Cell/Other', 'Out := TRUE;', 1, 'VAR_EXTERNAL Out : BOOL; END_VAR');
    runtime.tick(1 / 60);
    const writers = store.getWriterInventory().filter(row => row.signal === 'Out');
    expect(writers).toHaveLength(2);
    for (const row of writers) expect(row).toMatchObject({ writerId: expect.stringMatching(/^plc:live:/), writerKind: 'plugin' });
    expect(new Set(writers.map(row => row.writerId)).size).toBe(2);
    expect(store.get('Out')).toBe(true);
  });

  it('keeps identity when a program label changes and refreshes its display context', async () => {
    const { runtime, store } = fixture();
    const scene = new Scene(), node = new Object3D(), registry = new NodeRegistry();
    setNodeId(node, 'labelled-program'); scene.add(node);
    registry.registerNode('Cell/PLC', node); registry.registerNodeId(node);
    runtime.setMotionScene(scene, registry);
    await deploy(runtime, 'Cell/PLC', 'Out := TRUE;', 0, 'VAR_EXTERNAL Out : BOOL; END_VAR');
    runtime.tick(1 / 60);
    const id = `plc:${registry.getAddressForNode(node)}`;
    runtime.ensure('Cell/PLC', 'Renamed');
    store.resetWriterInventory(); runtime.tick(1 / 60);
    expect(store.getWriterInventory()).toEqual([
      expect.objectContaining({ signal: 'Out', writerId: id, writerKind: 'plugin', slotContext: 'plc-program:Renamed' }),
    ]);
  });

  it('releases PROGRAM-declared globals when the owning program is removed', async () => {
    const { runtime, store } = fixture();
    const runner = runtime.ensure('Program', 'Main');
    expect(await runner.deploy('VAR_GLOBAL value : INT := 5; END_VAR ' + P())).toEqual([]);
    expect(store.get('value')).toBe(5);
    await runtime.reset();
    expect(store.get('value')).toBe(5);
    runtime.remove('Program');
    expect(store.get('value')).toBeUndefined();
  });

  it('wakes a GVL reader through the DES scheduler when the producer writes', async () => {
    const w = cycleRunnerFixture();
    const { runtime } = fixture(w.signalStore);
    await runtime.setLibraries([library()]);
    w.signalStore.register('Trigger', 'Model/Trigger', false);
    await deploy(runtime, 'A', 'IF Trigger THEN GVL_Cell.count := 9; END_IF;', 0, 'VAR_EXTERNAL Trigger : BOOL; END_VAR');
    const b = await deploy(runtime, 'B', 'Seen := GVL_Cell.count;', 1, 'VAR_EXTERNAL Seen : INT; END_VAR');
    expect(b.desReadSet()).toContain('GVL_Cell.count');
    const scans = vi.spyOn(b, 'scanAt');
    const scheduler = new RVPlcDesScheduler(runtime, w.runner.simEvents);
    cleanup.push(() => scheduler.dispose());
    w.start(); w.manager.processAnimated(0);
    expect(w.signalStore.getInt('Seen')).toBe(7);
    const count = scans.mock.calls.length;
    w.signalStore.createWriter('test', 'plugin').set('Trigger', true);
    w.manager.processAnimated(0);
    expect(scans.mock.calls.length).toBeGreaterThan(count);
    expect(w.signalStore.getInt('Seen')).toBe(9);
  });
});
