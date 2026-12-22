// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, describe, expect, it, vi } from 'vitest';
import { BoxGeometry, Group, Mesh, MeshStandardMaterial, Object3D, Scene } from 'three';
import { RVPlcLibrary, findPlcLibraryNodes, plcLibrarySourceKey, registerPlcLibraryComponent, type PlcLibrarySource } from '@rv-private/plc/rv-plc-library';
import { compileSt } from '@rv-private/plc/st-compiler';
import { plcSnapshotParticipant } from '@rv-private/plc/rv-plc-snapshot';
import { fromSnapshotData, toSnapshotData } from '../src/core/engine/rv-snapshot-contract';
import { setNodeId } from '../src/core/engine/rv-node-id';
import { RVPlcRuntime } from '@rv-private/plc/rv-plc-runtime';
import { PlcPlugin } from '@rv-private/plugins/plc/plc-plugin';
import { PlcCodePreview } from '@rv-private/plugins/plc/PlcCodePreview';
import { getPlcEditorState, loadPlcProgram } from '@rv-private/plugins/plc/plc-editor-store';
import { getRegisteredFactories, getTypesWithCapability, type ComponentContext } from '../src/core/engine/rv-component-registry';
import { NodeRegistry } from '../src/core/engine/rv-node-registry';
import { SignalStore } from '../src/core/engine/rv-signal-store';
import { getPlcRuntime } from '../src/core/plc-control';
import { fieldRendererRegistry } from '../src/core/hmi/rv-field-renderer-registry';
import { getProblems } from '../src/core/hmi/problems-store';
import { reapplySchemaForComponent } from '../src/core/hmi/scene/rv-scene-executors';
import { loadGLB, type LoadResult } from '../src/core/engine/rv-scene-loader';
import { objectToGlb } from '../src/core/import/rv-import-object';
import { BakeRegistry } from '../src/core/engine/rv-bake-registry';
import { createPickBuildPort } from '../src/core/engine/rv-pick-build-port';
import { FeatureLoader } from '../src/core/rv-feature-loader';
import { register as registerPlcFeature } from '@rv-private/features/plc.register';
import type { RVViewer } from '../src/core/rv-viewer';
import { createTestViewer, type TestSignalStore } from './helpers/test-viewer';

const DT = 1 / 60;
const code = (offset: number) => `FUNCTION Offset : INT
VAR_INPUT Value : INT; END_VAR
Offset := Value + ${offset};
END_FUNCTION`;
const library = (source = code(1), overrides: Partial<PlcLibrarySource> = {}): PlcLibrarySource => ({
  documentId: 'document-a', nodeId: overrides.path ?? 'library-node',
  path: 'Cell/Library', name: 'Utilities', code: source, active: true, order: 0, ...overrides,
});
const program = (output: string) => `PROGRAM Main
VAR_EXTERNAL ${output} : INT; END_VAR
VAR Count : INT; END_VAR
Count := Count + 1;
${output} := Offset(Count);
END_PROGRAM`;

const cleanup: (() => void)[] = [];
afterEach(() => { for (const dispose of cleanup.splice(0).reverse()) dispose(); });
function fixture() {
  const store = new SignalStore();
  const runtime = new RVPlcRuntime(store);
  cleanup.push(() => runtime.dispose());
  return { store, runtime };
}

describe('PLCLibrary component and runtime', () => {
  it('shares TYPE enums with two programs and preserves their separate state', async () => {
    const { runtime, store } = fixture();
    await runtime.setLibraries([library(`{attribute 'qualified_only'} {attribute 'strict'}
      TYPE E_State : (Idle, Run); END_TYPE`)]);
    expect(runtime.libraryDiagnostics()).toEqual([]);
    const runners = ['OutA', 'OutB'].map(output => ({ output, runner: runtime.ensure(`Cell/${output}`, output) }));
    for (const { output, runner } of runners) {
      expect(await runner.deploy(`PROGRAM Main VAR state : E_State; END_VAR VAR_EXTERNAL ${output} : E_State; END_VAR
        state := E_State.Run; ${output} := state; END_PROGRAM`)).toEqual([]);
      await runner.run();
    }
    runtime.tick(DT);
    for (const { output, runner } of runners) {
      expect(store.getInt(output)).toBe(1);
      expect(runner.varMeta!.varTypes.state).toBe('ENUM:E_State');
      expect(runner.varMeta!.enums!.E_State.members[1]).toEqual({ name: 'Run', value: 1 });
    }
  });

  it('rejects duplicate enum names and reports both library sources', async () => {
    const { runtime } = fixture();
    const source = 'TYPE E_State : (Idle, Run); END_TYPE';
    const a = library(source, { name: 'Primary types', nodeId: 'types-a' });
    const b = library(source.replace('E_State', 'e_state'), { name: 'Secondary types', nodeId: 'types-b', path: 'Cell/OtherTypes' });
    await runtime.setLibraries([a, b]);
    for (const lib of [a, b]) expect(runtime.libraryDiagnostics(lib.path)).toEqual(expect.arrayContaining([
      expect.objectContaining({ severity: 'error', message: expect.stringMatching(/Primary types.*types-a.*Secondary types.*types-b/) }),
    ]));
    expect(compileSt('PROGRAM Main VAR state : E_State; END_VAR END_PROGRAM', { libraries: runtime.modelLibraries() }).program).toBeUndefined();
  });

  const counter = `FUNCTION_BLOCK Counter
VAR_OUTPUT Q : INT; END_VAR
VAR timer : TON; END_VAR
timer(IN := TRUE, PT := T#1s);
Q := Q + 1;
END_FUNCTION_BLOCK`;
  const countProgram = `PROGRAM Main VAR cell : Counter; END_VAR cell(); END_PROGRAM`;

  it('separates the defining document, NodeId and canonical IEC type name', async () => {
    const { runtime } = fixture();
    const lib = library(counter, { documentId: 'document#one::two', nodeId: 'node#one::two' });
    const key = plcLibrarySourceKey(lib);
    expect(key).toBe('document%23one%3A%3Atwo#node%23one%3A%3Atwo');
    await runtime.setLibraries([lib]);
    const result = compileSt(countProgram, { libraries: runtime.modelLibraries() });
    expect(result.diagnostics).toEqual([]);
    expect([...result.frontEnd!.pous.keys()]).toEqual([`${key}::COUNTER`, 'MAIN']);
    expect(result.frontEnd!.pous.get('MAIN')!.fbInstances[0].fbType).toBe(`${key}::COUNTER`);
    expect(result.program!.fbInstances).toEqual([{ name: 'cell.timer', fbType: 'TON' }]);
    const runner = runtime.ensure('Cell/P', 'P');
    expect(await runner.deploy(countProgram)).toEqual([]); // sanitised guest identifier must load
    await runner.run(); runtime.tick(DT);
    expect(runner.state).toBe('running');
    expect(runner.snapshotState().mem!.get('cell.Q')).toBe(1);
    expect(runtime.libraryCompletions()).toEqual([{ name: 'Counter', kind: 'functionBlock', detail: 'Utilities' }]);
  });

  it.each(['function', 'functionBlock'] as const)('rejects a duplicate %s name from different active sources and names both libraries', async kind => {
    const { runtime } = fixture();
    const declaration = kind === 'function' ? code(1) : counter;
    const a = library(declaration, { name: 'Primary library', nodeId: 'node-a' });
    const b = library(declaration, { name: 'Secondary library', nodeId: 'node-b', path: 'Cell/Other' });
    await runtime.setLibraries([a]);
    const runner = runtime.ensure('Cell/P', 'P');
    await runner.deploy(kind === 'function' ? program('OutA') : countProgram); await runner.run();
    await runtime.setLibraries([a, b]);
    expect(runner.state).toBe('error');
    for (const lib of [a, b]) expect(runtime.libraryDiagnostics(lib.path)).toEqual(expect.arrayContaining([
      expect.objectContaining({ severity: 'error', message: expect.stringMatching(/Primary library.*node-a.*Secondary library.*node-b/) }),
    ]));
    expect(compileSt(countProgram, { libraries: runtime.modelLibraries() }).program).toBeUndefined();
  });

  it('inventories two placements of the same source as one type and keeps hashes independent of placement/name', async () => {
    const { runtime } = fixture();
    const scene = new Scene(), registry = new NodeRegistry();
    for (const placementId of ['placement-a', 'placement-b']) {
      const placement = new Object3D(); placement.name = placementId;
      placement.userData.realvirtual = { AssetReference: { assetId: 'defining-document' } };
      const node = new Object3D(); node.name = 'Library'; setNodeId(node, 'shared-library');
      node.userData.realvirtual.PLCLibrary = { Name: 'Utilities', Code: counter };
      scene.add(placement); placement.add(node);
      registry.registerOccurrence(placement, placementId);
    }
    const sources = findPlcLibraryNodes(scene, 'composition-document', registry);
    expect(sources.map(plcLibrarySourceKey)).toEqual(['defining-document#shared-library', 'defining-document#shared-library']);
    await runtime.setLibraries(sources);
    expect(runtime.modelLibraries()).toHaveLength(1);
    expect(runtime.libraryDiagnostics()).toEqual([]);
    const runner = runtime.ensure('P', 'P'); await runner.deploy(countProgram); await runner.run(); runtime.tick(DT);
    const saved = runner.snapshotState(), revision = runner.deployRevision;
    await runtime.setLibraries([{ ...sources[1], name: 'Renamed library', path: 'Renamed/Library' }]);
    expect(runner.deployRevision).toBe(revision);
    expect(runner.snapshotState().sourceHash).toBe(saved.sourceHash);
    expect(runner.snapshotProblems(saved)).toEqual([]);
  });

  it('uses the defining root NodeId when a placed library component lives on the placement root', () => {
    const scene = new Scene(), registry = new NodeRegistry();
    for (const placementId of ['a', 'b']) {
      const placement = new Object3D(); placement.name = placementId; setNodeId(placement, placementId);
      placement.userData.realvirtual.AssetReference = { assetId: 'source-document' };
      placement.userData.realvirtual.PLCLibrary = { Code: counter };
      scene.add(placement);
      registry.registerNodeId(placement);
      registry.registerOccurrence(placement, placementId, { contentRootId: 'library-root' });
    }
    expect(findPlcLibraryNodes(scene, 'own-document', registry).map(plcLibrarySourceKey))
      .toEqual(['source-document#library-root', 'source-document#library-root']);
  });

  it('keeps syntax diagnostics library-local while types use source identity', async () => {
    const { runtime } = fixture();
    await runtime.setLibraries([library('FUNCTION Broken INT END_FUNCTION')]);
    expect(runtime.libraryDiagnostics()).toEqual(expect.arrayContaining([
      expect.objectContaining({ sourceId: 'Cell/Library', severity: 'error' }),
    ]));
  });

  it('serialises user-instance type identities and refuses restore under a different source even with the same instance path', async () => {
    const { runtime } = fixture();
    await runtime.setLibraries([library(counter)]);
    const runner = runtime.ensure('P', 'P'); await runner.deploy(countProgram); await runner.run(); runtime.tick(DT);
    const participant = plcSnapshotParticipant({ runtime, addressOf: path => `#${path}`, modelCode: () => countProgram,
      isActive: () => true, autoStarted: () => true });
    const json = toSnapshotData(participant.capture(), { participant: participant.key, ...participant.schema });
    expect(participant.validate(json)).toEqual([]);
    const decoded = fromSnapshotData(json, { participant: participant.key, ...participant.schema }) as {
      programs: Map<string, ReturnType<typeof runner.snapshotState>>;
    };
    const saved = decoded.programs.get('#P')!;
    expect(saved.fbu!.get('cell')).toEqual({ type: 'document-a#library-node::COUNTER' });
    await runtime.setLibraries([library(counter, { documentId: 'document-b' })]);
    expect(runner.snapshotState().sourceHash).not.toBe(saved.sourceHash);
    // Isolate the per-record guard from the independent source hash guard.
    saved.sourceHash = runner.snapshotState().sourceHash;
    const changed = toSnapshotData(decoded, { participant: participant.key, ...participant.schema });
    expect(participant.validate(changed).join('; ')).toContain('user FB cell: missing or type mismatch');
    expect(() => participant.prepare(changed)).toThrow('type mismatch');
    expect(runner.state).toBe('running');
  });

  it('declares all authored defaults and registers an authorable data component explicitly', () => {
    const node = new Object3D();
    const instance = new RVPlcLibrary(node);
    expect([instance.Name, instance.Code, instance.Active, instance.Order]).toEqual(['', '', true, 0]);
    expect(RVPlcLibrary.schema).toEqual({
      Name: { type: 'string', default: '' }, Code: { type: 'string', default: '' },
      Active: { type: 'boolean', default: true }, Order: { type: 'number', default: 0 },
    });
    registerPlcLibraryComponent();
    const factory = getRegisteredFactories().get('PLCLibrary');
    registerPlcLibraryComponent();
    expect(getRegisteredFactories().get('PLCLibrary')).toBe(factory);
    expect(factory?.create(node, null)).toBeInstanceOf(RVPlcLibrary);
    expect(getTypesWithCapability('authorable')).toContain('PLCLibrary');
    instance.Code = 'invalid ST';
    expect(() => instance.init({} as ComponentContext)).not.toThrow();
  });

  it('orders active libraries by Order then path and does not consume revisions for unchanged inventory', async () => {
    const { runtime } = fixture();
    const sources = [
      library('FUNCTION Z : INT Z := 0; END_FUNCTION', { path: 'Z', order: 0 }),
      library('invalid', { path: 'Inactive', active: false }),
      library('FUNCTION A : INT A := 0; END_FUNCTION', { path: 'A', order: 0 }),
      library('FUNCTION First : INT First := 0; END_FUNCTION', { path: 'First', order: -1 }),
    ];
    await runtime.setLibraries(sources);
    expect(runtime.modelLibraries('Cell/A').map(lib => lib.id)).toEqual(['document-a#First', 'document-a#A', 'document-a#Z']);
    expect(runtime.libraryDiagnostics()).toEqual([]);
    const revision = runtime.libraryRevision;
    await runtime.setLibraries([...sources].reverse());
    expect(runtime.libraryRevision).toBe(revision);
  });

  it('supplies libraries to direct runner deploys and COLD-redeploys two programs sharing one library', async () => {
    const { store, runtime } = fixture();
    await runtime.setLibraries([library()]);
    const a = runtime.ensure('Cell/A', 'A');
    const b = runtime.ensure('Cell/B', 'B');
    expect(await a.deploy(program('OutA'))).toEqual([]);
    expect(await b.deploy(program('OutB'))).toEqual([]);
    await a.run(); await b.run();
    runtime.tick(DT); runtime.tick(DT);
    expect([store.getInt('OutA'), store.getInt('OutB')]).toEqual([3, 3]);
    const revisions = [a.deployRevision, b.deployRevision];
    const hint = vi.fn(); runtime.onLibraryRedeploy = hint;
    await runtime.setLibraries([library(code(10))]);
    expect([a.deployRevision, b.deployRevision]).toEqual(revisions.map(r => r + 1));
    expect([a.state, b.state]).toEqual(['running', 'running']);
    runtime.tick(DT);
    expect([store.getInt('OutA'), store.getInt('OutB')]).toEqual([11, 11]);
    expect(hint).toHaveBeenCalledWith(expect.stringContaining('COLD'));
  });

  it('attributes errors to the library, keeps failed programs visible, and recovers on a corrected edit', async () => {
    const { store, runtime } = fixture();
    await runtime.setLibraries([library()]);
    const a = runtime.ensure('Cell/A', 'A'), b = runtime.ensure('Cell/B', 'B');
    await a.deploy(program('OutA')); await b.deploy(program('OutB'));
    await a.run(); await b.run();
    runtime.tick(DT);
    await runtime.setLibraries([library('FUNCTION Broken : INT\nBroken := Missing;\nEND_FUNCTION')]);
    expect(runtime.libraryDiagnostics('Cell/Library')).toEqual(expect.arrayContaining([
      expect.objectContaining({ severity: 'error', sourceId: 'Cell/Library', line: 2 }),
    ]));
    expect(runtime.programs().filter(p => p.state === 'error').map(p => p.name)).toEqual(['A', 'B']);
    runtime.tick(DT);
    expect(store.getInt('OutA')).toBe(2);
    await runtime.setLibraries([library(code(20))]);
    expect(runtime.libraryDiagnostics()).toEqual([]);
    expect([a.state, b.state]).toEqual(['running', 'running']);
    runtime.tick(DT);
    expect([store.getInt('OutA'), store.getInt('OutB')]).toEqual([21, 21]);
  });

  it.each(['deactivate', 'remove'] as const)('%s refuses stale dependent code and a restored library recovers it', async action => {
    const { runtime } = fixture();
    await runtime.setLibraries([library()]);
    const runner = runtime.ensure('Cell/A', 'A');
    await runner.deploy(program('OutA')); await runner.run();
    await runtime.setLibraries(action === 'remove' ? [] : [library(code(1), { active: false })]);
    expect(runner.state).toBe('error');
    expect(runtime.program('Cell/A')).toBe(runner);
    expect(runner.lastError).toBeTruthy();
    await runtime.setLibraries([library()]);
    expect(runner.state).toBe('running');
  });

  it('adding a missing library retries failed compilation and rapid edits settle on the latest revision', async () => {
    const { runtime, store } = fixture();
    const runner = runtime.ensure('Cell/A', 'A');
    expect((await runner.deploy(program('OutA'))).some(d => d.severity === 'error')).toBe(true);
    await runtime.setLibraries([library()]);
    expect(runner.state).toBe('stopped');
    await runner.run();
    const first = runtime.setLibraries([library(code(10))]);
    const second = runtime.setLibraries([library(code(20))]);
    await Promise.all([first, second, runtime.whenDeployed()]);
    runtime.tick(DT);
    expect(store.getInt('OutA')).toBe(21);
  });

  it('validates a library without any programs, rejects PROGRAM, and clears diagnostics on model clear', async () => {
    const { runtime } = fixture();
    await runtime.setLibraries([library('PROGRAM Invalid END_PROGRAM')]);
    expect(runtime.libraryDiagnostics()).toEqual(expect.arrayContaining([
      expect.objectContaining({ sourceId: 'Cell/Library', severity: 'error', message: expect.stringContaining('PROGRAM') }),
    ]));
    runtime.clear();
    expect(runtime.modelLibraries()).toEqual([]);
    expect(runtime.libraryDiagnostics()).toEqual([]);
  });
});

describe('PLC feature activation (loadGLB pre-scan pattern)', () => {
  async function loadModel(type: 'PLCLibrary' | 'MotionAxis' | null) {
    const use = vi.fn();
    const viewer = { use } as unknown as RVViewer;
    const features = new FeatureLoader(viewer);
    Object.assign(viewer, { features });
    await registerPlcFeature(viewer);
    expect(use).not.toHaveBeenCalled();
    expect(features.isActive('plc')).toBe(false);
    const root = new Group(); root.name = 'Cell';
    const child = new Group(); child.name = 'Content';
    if (type) child.userData.realvirtual = { [type]: type === 'PLCLibrary' ? { Code: code(1) } : {} };
    child.add(new Mesh(new BoxGeometry(1, 1, 1), new MeshStandardMaterial()));
    root.add(child);
    const bytes = await objectToGlb(root);
    const result = await loadGLB('plc-feature.glb', new Scene(), {
      data: bytes, features, loadKinematicsSidecar: false,
      bakeRegistry: new BakeRegistry(), bakePickPort: createPickBuildPort({ createWorker: () => null }),
    });
    return { features, use, result };
  }

  it.each(['PLCLibrary', 'MotionAxis'] as const)('a model with only %s activates the PLC feature', async type => {
    const { features, use } = await loadModel(type);
    expect(features.isActive('plc')).toBe(true);
    // One activation registers exactly the PLC plugin and its motion-target overlay (plan-2425) and grid preview (plan-2404 2b), each once.
    expect(use.mock.calls.map(call => call[0].id)).toEqual(['plc', 'motion-target-edit', 'motion-target-overlay', 'motion-target-grid-preview']); // motion-target-edit: gate robot.pointGizmo stable since 11.12. (f141d7491 ff.)
  });

  it('a model with no PLC content never imports/activates the PLC body', async () => {
    const { features, use } = await loadModel(null);
    expect(features.statuses().find(f => f.id === 'plc')?.state).toBe('declared');
    expect(use).not.toHaveBeenCalled();
  });
});

describe('PLCLibrary plugin wiring', () => {
  it('recovers a failed initial auto-start when the defining library arrives at scene-ready', async () => {
    const viewer = createTestViewer(), store = new SignalStore();
    viewer._setSignalStore(store as unknown as TestSignalStore);
    const scene = new Scene(), root = new Object3D(); root.name = 'Cell'; scene.add(root);
    const prog = new Object3D(); prog.name = 'Program';
    prog.userData.realvirtual = { PLCProgram: { Name: 'Main', Code: program('OutA'), Active: true, Replaces: 'Sequence' } };
    root.add(prog);
    let ready!: () => void;
    const gate = new Promise<void>(resolve => { ready = resolve; });
    const suppress = vi.fn(() => true);
    Object.assign(viewer.logicEngine, { setRootSuppressed: suppress });
    Object.assign(viewer, { scene, whenSceneReady: () => gate });
    const plugin = new PlcPlugin(); plugin.init(viewer as unknown as RVViewer);
    cleanup.push(() => plugin.dispose());
    plugin.onModelLoaded({} as LoadResult, viewer as unknown as RVViewer);
    const runtime = getPlcRuntime() as RVPlcRuntime;
    const runner = runtime.program('Cell/Program')!;
    await runner.whenDeployed();
    // Let the auto-start failure release its sequence before the late inventory.
    await vi.waitFor(() => expect(suppress).toHaveBeenCalledWith('Sequence', false));
    const lib = new Object3D(); lib.name = 'Library'; setNodeId(lib, 'late-library');
    lib.userData.realvirtual.PLCLibrary = { Name: 'Utilities', Code: code(1) }; root.add(lib);
    ready(); await plugin.whenProgramsReady();
    expect(runner.state).toBe('running');
    expect(suppress).toHaveBeenLastCalledWith('Sequence', true);
    runtime.tick(DT); expect(store.getInt('OutA')).toBe(2);
    runner.stop();
    lib.userData.realvirtual.PLCLibrary.Code = code(10);
    viewer.emit('component-field-changed', { nodePath: 'Cell/Library', componentType: 'PLCLibrary', fieldName: 'Code' });
    await plugin.whenProgramsReady();
    expect(runner.state).toBe('stopped');
  });

  it('uses the same inspector renderer and reacts to field edits and inverse schema reapplication (undo)', async () => {
    registerPlcLibraryComponent();
    const store = new SignalStore();
    const viewer = createTestViewer();
    viewer._setSignalStore(store as unknown as TestSignalStore);
    const root = new Object3D(); root.name = 'Cell';
    const scene = new Scene(); scene.add(root);
    const lib = new Object3D(); lib.name = 'Library';
    lib.userData.realvirtual = { PLCLibrary: { Name: 'Utilities', Code: code(1), Active: true, Order: 0 } };
    const prog = new Object3D(); prog.name = 'Program';
    prog.userData.realvirtual = { PLCProgram: { Name: 'Main', Code: program('OutA'), Active: true } };
    root.add(lib, prog);
    const registry = new NodeRegistry();
    registry.registerNode('Cell/Library', lib); registry.registerNode('Cell/Program', prog);
    const instance = new RVPlcLibrary(lib);
    instance.init({ events: { emit: viewer.emit } } as unknown as ComponentContext);
    registry.register('PLCLibrary', 'Cell/Library', instance);
    Object.assign(viewer, { scene, registry });
    const plugin = new PlcPlugin();
    plugin.init(viewer as unknown as RVViewer);
    cleanup.push(() => plugin.dispose());
    plugin.onModelLoaded({} as LoadResult, viewer as unknown as RVViewer);
    await plugin.whenProgramsReady();
    const runtime = getPlcRuntime() as RVPlcRuntime;
    const runner = runtime.program('Cell/Program')!;
    expect(runner.state).toBe('running');
    expect(fieldRendererRegistry.getRenderer('PLCLibrary', 'Code')).toBe(PlcCodePreview);
    expect(fieldRendererRegistry.getRenderer('PLCProgram', 'Code')).toBe(PlcCodePreview);
    loadPlcProgram('Cell/Library', code(1), 'Utilities', 'PLCLibrary');
    expect(runtime.entriesForDes().map(e => e.path)).toEqual(['Cell/Program']);
    runtime.tick(DT); runtime.tick(DT);
    const firstRevision = runner.deployRevision;
    lib.userData.realvirtual.PLCLibrary.Code = code(10);
    viewer.emit('component-field-changed', { nodePath: 'Cell/Library', componentType: 'PLCLibrary', fieldName: 'Code' });
    await runtime.whenLibrariesReady();
    runtime.tick(DT);
    expect(store.getInt('OutA')).toBe(11);
    // Same inverse path as AssetExecutors: update extras then reapply the schema.
    lib.userData.realvirtual.PLCLibrary.Code = code(1);
    reapplySchemaForComponent(viewer as unknown as RVViewer, 'Cell/Library', 'PLCLibrary');
    await runtime.whenLibrariesReady();
    expect(runner.deployRevision).toBe(firstRevision + 2);
    expect(getPlcEditorState().code).toBe(code(1));
    runtime.tick(DT);
    expect(store.getInt('OutA')).toBe(2);
    lib.userData.realvirtual.PLCLibrary.Code = 'PROGRAM Invalid END_PROGRAM';
    viewer.emit('component-field-changed', { nodePath: 'Cell/Library', componentType: 'PLCLibrary', fieldName: 'Code' });
    await runtime.whenLibrariesReady();
    expect(getProblems().filter(p => p.code === 'plc-library')).toEqual(expect.arrayContaining([
      expect.objectContaining({ nodePath: 'Cell/Library', severity: 'error' }),
    ]));
    expect(runner.state).toBe('error');
    // Undo the invalid edit through schema reapplication, then redo the valid
    // source. Both go through the same production diagnostic/redeploy path.
    lib.userData.realvirtual.PLCLibrary.Code = code(1);
    reapplySchemaForComponent(viewer as unknown as RVViewer, 'Cell/Library', 'PLCLibrary');
    await runtime.whenLibrariesReady();
    expect(runner.state).toBe('running');
    expect(getProblems().filter(p => p.code === 'plc-library')).toEqual([]);
    lib.userData.realvirtual.PLCLibrary.Code = code(10);
    reapplySchemaForComponent(viewer as unknown as RVViewer, 'Cell/Library', 'PLCLibrary');
    await runtime.whenLibrariesReady();
    expect(getPlcEditorState().code).toBe(code(10));
    runtime.tick(DT);
    expect(store.getInt('OutA')).toBe(11);
    plugin.onModelCleared(viewer as unknown as RVViewer);
    expect(getProblems().filter(p => p.code === 'plc-library')).toEqual([]);
  });
});
