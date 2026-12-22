// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

// @rv-requires-private: exercises the real editor command implementation through the registry.
// Reuses the real-viewer / scratch-document pattern of editor-redo-components.test.ts
// and the inline macro import/replay path of rv-mcp-macro-e2e.test.ts.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Group } from 'three';
import { createTestViewer, type TestViewerHandle } from './helpers/create-test-viewer';
import { scratchAssetDocument } from './helpers/scratch-asset-document';
import { objectToGlb, sceneMirroringLoad } from '../src/core/import/rv-import-object';
import type { AssetDocument } from '../src/core/editor/rv-asset-document';
import { setActiveAssetContext } from '../src/core/editor/active-asset-store';
import { commandRegistry } from '../src/core/hmi/rv-command-registry';
import { ensureEditorCommandsRegistered } from '../src/core/hmi/editor-command-descriptors';
import { describeComponentType } from '../src/core/engine/rv-component-schema-info';
import { getSchemaDefaults } from '../src/core/engine/rv-component-registry';
import { createMcpDelegates } from '../src/plugins/mcp-bridge/rv-mcp-instances';
import type { McpComponentSchemaTool } from '../src/plugins/mcp-bridge/rv-mcp-component-schema-tool';
import { McpCommandTools } from '../src/plugins/mcp-bridge/rv-mcp-command-tools';
import { McpMacroTools } from '../src/plugins/mcp-bridge/rv-mcp-macro-tools';
import { macroBookOf, macroJobs, macroRecorder, type RvMacroCommandStep } from '../src/plugins/mcp-bridge/rv-mcp-macro';
import { clearAllProblems, getProblems } from '../src/core/hmi/problems-store';
import { registerDesFeature } from '../src/features/des.register';
import { InPlaceTestSession } from '@rv-private/plugins/asset-editor/in-place-test-session';

let handle: TestViewerHandle | undefined;
let doc: AssetDocument | undefined;

function closeSession(): void {
  setActiveAssetContext(null);
  doc?.dispose(); doc = undefined;
  handle?.dispose(); handle = undefined;
}

afterEach(() => {
  vi.restoreAllMocks();
  macroRecorder._resetForTest();
  macroJobs._resetForTest();
  closeSession();
  clearAllProblems();
});

async function freshSession(modelUrl = 'lazy-component-empty.glb') {
  handle = await createTestViewer('webgl', { desRunner: false });
  const viewer = handle.viewer;
  registerDesFeature(viewer);
  viewer.modes.register({ id: 'editor', label: 'Editor', runtime: 'detached' });
  viewer.modes.setMode('editor');
  const root = new Group(); root.name = 'Asset';
  if (modelUrl === 'LegacyConveyor.glb') {
    root.name = 'LegacyConveyor';
    for (const name of ['Transport-Z', 'Sensor']) {
      const node = new Group(); node.name = name; root.add(node);
    }
  }
  await viewer.loadModel(modelUrl, {
    // Keep the asset's name on the loaded scene, including across test start/stop.
    // A raw Group exports inside AuxScene; after restoring from a blob URL that
    // wrapper has neither the legacy name nor a filename for diagnostics.
    data: await objectToGlb(sceneMirroringLoad(root)), preserveHierarchy: true, preserveAuthoringHierarchy: true,
  });
  await viewer.whenSceneReady();
  doc = scratchAssetDocument(viewer);
  setActiveAssetContext({ viewer, doc });
  ensureEditorCommandsRegistered();
  await commandRegistry.preload(['editor.addComponent', 'editor.undo', 'editor.redo']);
  const path = await doc.createEmptyNode(null, 'Empty');
  const node = viewer.registry!.getNode(path)!;
  expect(node).toBeTruthy();
  expect(viewer.features.isDeclared('mu-data')).toBe(true);
  expect(viewer.features.isActive('mu-data')).toBe(false);
  return {
    viewer, doc, path, node,
    commands: new McpCommandTools(() => viewer),
    macros: new McpMacroTools(() => viewer),
    schema: createMcpDelegates(() => viewer).McpComponentSchemaTool as McpComponentSchemaTool,
  };
}

describe('editor.addComponent activates lazy component features (plan-2361 L1)', () => {
  it('repairs a legacy conveyor through the Inspector command and follows undo/redo (plan-2667)', async () => {
    const session = await freshSession('LegacyConveyor.glb');
    const { viewer } = session;
    const warnings = () => getProblems().filter(problem => problem.code === 'library-component-missing');
    await vi.waitFor(() => expect(warnings()).toHaveLength(1));
    expect(viewer.features.isActive('conveyor')).toBe(false);
    expect(describeComponentType('Conveyor', null, viewer.features)).toMatchObject({ authorable: true, feature: 'conveyor' });
    const node = viewer.currentModelRoot!, path = viewer.registry!.getPathForNode(node)!;
    const args = { path, type: 'Conveyor', propsJson: null };
    expect(await commandRegistry.execute('editor.addComponent', args, { origin: 'ui', viewer })).toMatchObject({ ok: true });
    expect(viewer.features.isActive('conveyor')).toBe(true);
    const defaults = getSchemaDefaults('Conveyor');
    const assertComponent = (present: boolean) => {
      const current = viewer.currentModelRoot!;
      expect(current.name).toBe('LegacyConveyor');
      expect(current.userData.realvirtual?.Conveyor).toEqual(present ? defaults : undefined);
      expect(viewer.registry!.getNode(path)).toBe(current);
    };
    assertComponent(true);
    await vi.waitFor(() => expect(warnings()).toEqual([]));
    const binds = () => viewer.behaviors.getActiveBinds().filter(bind => bind.behaviorId === 'Conveyor');
    const assertRuntimeBinds = async (count: number) => {
      // BehaviorManager applies the same authoring/logic gate to an eagerly
      // registered payload. Only the editor's runtime reload may bind it.
      assertComponent(count === 1);
      expect(viewer.currentModelSource?.preserveAuthoringHierarchy).toBe(true);
      expect(binds()).toEqual([]);
      expect(viewer.currentModelRoot!.userData.realvirtual?.ConveyorBehavior).toBeUndefined();
      const errors: string[] = [];
      const run = new InPlaceTestSession({ viewer, getDocument: () => session.doc, onError: message => errors.push(message) });
      try {
        await run.start();
        expect(errors).toEqual([]); expect(run.state).toBe('running');
        expect(viewer.currentModelSource?.preserveAuthoringHierarchy).toBe(false);
        expect(viewer.logicRunState).toBe('active');
        assertComponent(count === 1);
        await vi.waitFor(() => expect(binds()).toHaveLength(count));
        // Late feature discovery and scene readiness must not add another bind.
        await viewer.whenSceneReady();
        expect(binds()).toHaveLength(count);
        if (count) {
          expect(binds()[0].nodePath).toBe(path);
          expect(viewer.currentModelRoot!.userData.realvirtual?.ConveyorBehavior).toBeDefined();
        } else expect(viewer.currentModelRoot!.userData.realvirtual?.ConveyorBehavior).toBeUndefined();
      } finally { await run.stop(); }
      expect(errors).toEqual([]); expect(run.state).toBe('idle');
      assertComponent(count === 1);
      expect(viewer.currentModelSource?.preserveAuthoringHierarchy).toBe(true);
      expect(binds()).toEqual([]);
    };
    await assertRuntimeBinds(1);
    expect(await commandRegistry.execute('editor.undo', { count: 1 }, { origin: 'ui', viewer })).toMatchObject({ ok: true });
    assertComponent(false);
    await vi.waitFor(() => expect(warnings()).toHaveLength(1));
    expect(binds()).toEqual([]);
    await assertRuntimeBinds(0);
    expect(await commandRegistry.execute('editor.redo', { count: 1 }, { origin: 'ui', viewer })).toMatchObject({ ok: true });
    assertComponent(true);
    await assertRuntimeBinds(1);
    expect(warnings()).toEqual([]);
    viewer.clearModel(); expect(warnings()).toEqual([]);
  }, 60_000);
  it('discovers pending MU data, adds defaults in one history step, and replays one macro line in a fresh viewer', async () => {
    const first = await freshSession();
    const args = { path: first.path, type: 'MUData', propsJson: null };
    expect(commandRegistry.enabled('editor.addComponent', args, first.viewer)).toBe(true);
    expect(describeComponentType('MUData', null, first.viewer.features)).toMatchObject({
      authorable: true, feature: 'mu-data',
    });
    expect(JSON.parse(await first.schema.webComponentSchema('MUData'))).toMatchObject({
      type: 'MUData', authorable: true, feature: 'mu-data',
    });
    const list = JSON.parse(await first.schema.webComponentSchema('')).types as Array<{ type: string }>;
    expect(list.filter((entry) => entry.type === 'MUData')).toHaveLength(1);
    expect(first.viewer.features.isActive('mu-data')).toBe(false);

    expect(first.viewer.features.pendingComponentTriggerTypes().has('Station')).toBe(true);
    for (const type of ['Station', 'Storage']) {
      expect(describeComponentType(type, null, first.viewer.features)).toMatchObject({ authorable: true, feature: 'des' });
      expect(JSON.parse(await first.schema.webComponentSchema(type))).toMatchObject({ type, authorable: true, feature: 'des' });
      expect(list.filter((entry) => entry.type === type)).toHaveLength(1);
    }
    expect(first.viewer.features.isActive('des')).toBe(false);

    const unknown = await commandRegistry.execute('editor.addComponent', {
      ...args, type: 'NoSuchComponentXyz',
    }, { origin: 'mcp', viewer: first.viewer });
    expect(unknown).toMatchObject({
      ok: false, kind: 'disabled', reason: 'Unknown component type "NoSuchComponentXyz"',
      details: { availableTypes: expect.arrayContaining(['MUData', 'MUDataWriter', 'BarcodeReader']) },
    });
    expect(first.viewer.features.isActive('mu-data')).toBe(false);

    expect(JSON.parse(await first.macros.webMacroRecordStart('add-mu-data'))).toMatchObject({ recording: 'add-mu-data' });
    const before = first.doc.document.ops.length;
    const added = JSON.parse(await first.commands.webExecute('editor.addComponent', JSON.stringify(args)));
    expect(added).toMatchObject({ ok: true, status: 'ok', value: { component: 'MUData' } });
    expect(first.viewer.features.isActive('mu-data')).toBe(true);
    const defaults = getSchemaDefaults('MUData');
    expect(defaults).toHaveProperty('Fields', []);
    expect(first.node.userData.realvirtual.MUData).toEqual(defaults);
    expect(first.doc.document.ops.length).toBe(before + 1);
    expect(first.viewer.registry!.getByPath('MUData', first.path)).toBeTruthy();
    expect(JSON.parse(await first.macros.webMacroRecordStop())).toMatchObject({ steps: 1 });
    const macro = macroBookOf(first.doc.document).macros.get('add-mu-data')!;
    expect(macro.steps).toHaveLength(1);
    expect((macro.steps[0] as RvMacroCommandStep).args).toEqual({ ...args, propsJson: JSON.stringify(defaults) });
    expect(macro.steps[0]).toMatchObject({ kind: 'command', command: 'editor.addComponent', result: { status: 'ok' } });
    const json = JSON.stringify(macro);

    expect(await commandRegistry.execute('editor.undo', { count: 1 }, { origin: 'ui', viewer: first.viewer })).toMatchObject({ ok: true });
    expect(first.node.userData.realvirtual?.MUData).toBeUndefined();
    expect(first.viewer.registry!.getByPath('MUData', first.path)).toBeFalsy();
    expect(first.viewer.registry!.getNode(first.path)).toBe(first.node);
    expect(await commandRegistry.execute('editor.redo', { count: 1 }, { origin: 'ui', viewer: first.viewer })).toMatchObject({ ok: true });
    expect(first.node.userData.realvirtual.MUData).toEqual(defaults);
    expect(first.viewer.registry!.getByPath('MUData', first.path)).toBeTruthy();
    expect(describeComponentType('MUData', null, first.viewer.features)).not.toHaveProperty('feature');

    closeSession();
    const second = await freshSession();
    expect(second.path).toBe(args.path);
    expect(JSON.parse(await second.macros.webMacroImport(undefined, json))).toMatchObject({ name: 'add-mu-data', steps: 1 });
    const job = JSON.parse(await second.macros.webMacroReplay('add-mu-data'));
    expect(job).toMatchObject({ total: 1 });
    await expect.poll(async () => JSON.parse(await second.macros.webMacroStatus(job.jobId)).state).toBe('done');
    expect(JSON.parse(await second.macros.webMacroStatus(job.jobId))).toMatchObject({
      counts: { ok: 1 }, report: [{ command: 'editor.addComponent', status: 'ok' }],
    });
    expect(second.viewer.features.isActive('mu-data')).toBe(true);
    expect(second.node.userData.realvirtual.MUData).toEqual(defaults);
    expect(second.viewer.registry!.getByPath('MUData', second.path)).toBeTruthy();
  }, 60_000);

  it.each([
    ['Station', false], ['Storage', false], ['Station', true], ['Storage', true],
  ] as const)('adds %s with defaults (DES already loaded: %s)', async (type, preloaded) => {
    const session = await freshSession();
    expect(session.viewer.features.isActive('des')).toBe(false);
    // A component trigger alone must not make target-dependent attachments authorable.
    const refuseAttachments = async () => {
      for (const attachment of ['Processing', 'Downtime']) {
        const before = session.doc.document.ops.length;
        expect(describeComponentType(attachment, null, session.viewer.features)).toMatchObject({ authorable: false });
        expect(await commandRegistry.execute('editor.addComponent', {
          path: session.path, type: attachment, propsJson: null,
        }, { origin: 'mcp', viewer: session.viewer })).toMatchObject({
          ok: false, kind: 'disabled', reason: `Unknown component type "${attachment}"`,
        });
        expect(session.doc.document.ops.length).toBe(before);
        expect(session.node.userData.realvirtual?.[attachment]).toBeUndefined();
      }
    };
    await refuseAttachments();
    expect(session.viewer.features.isActive('des')).toBe(false);
    if (preloaded) await session.viewer.features.ensure('des', 'mode:des');
    const args = { path: session.path, type, propsJson: null };
    expect(commandRegistry.enabled('editor.addComponent', args, session.viewer)).toBe(true);
    const before = session.doc.document.ops.length;
    expect(JSON.parse(await session.commands.webExecute('editor.addComponent', JSON.stringify(args))))
      .toMatchObject({ ok: true, status: 'ok', value: { component: type } });
    expect(session.viewer.features.isActive('des')).toBe(true);
    expect(session.doc.document.ops.length).toBe(before + 1);
    const defaults = type === 'Station'
      ? {
          Name: '', ProcessingTime: 5, MaxCapacity: 1,
          FirstPassYield: 100, MaxRetests: 1, MTBF: 0, MTTR: 600, StochasticFailures: true,
        }
      : {
          Name: '', MaxCapacity: 10, Strategy: 'FIFO', AutoRelease: false, AutoReleaseDelay: 0,
          SlotColumns: 0, SlotLevels: 1, SlotSides: 1, SlotPitchX: 1000, SlotPitchY: 800,
          SlotSideSpacing: 0, SlotOriginX: 0, SlotOriginY: 0, SlotOriginZ: 0,
        };
    expect(getSchemaDefaults(type)).toEqual(defaults);
    expect(session.node.userData.realvirtual[type]).toEqual(defaults);
    expect(describeComponentType(type, null, session.viewer.features)).toMatchObject({ authorable: true });
    expect(describeComponentType(type, null, session.viewer.features)).not.toHaveProperty('feature');
    await refuseAttachments();
    expect(await commandRegistry.execute('editor.undo', { count: 1 }, { origin: 'ui', viewer: session.viewer }))
      .toMatchObject({ ok: true });
    expect(session.node.userData.realvirtual?.[type]).toBeUndefined();
    expect(await commandRegistry.execute('editor.redo', { count: 1 }, { origin: 'ui', viewer: session.viewer }))
      .toMatchObject({ ok: true });
    expect(session.node.userData.realvirtual[type]).toEqual(defaults);
  }, 60_000);

  it('reports failed activation or rechecked refusal without writing an op', async () => {
    const session = await freshSession();
    for (const fails of [true, false]) {
      const type = fails ? 'LazyFailureProbe' : 'LazyMissingFactoryProbe';
      const feature = fails ? 'lazy-failure-probe' : 'lazy-missing-factory-probe';
      session.viewer.features.define({
        id: feature, label: 'Lazy component probe', origin: 'core', activation: [`component:${type}`],
        authorableComponents: [type],
        load: async () => {
          if (fails) throw new Error('chunk unavailable');
          return { activate() {} };
        },
      });
      const args = { path: session.path, type, propsJson: null };
      expect(commandRegistry.enabled('editor.addComponent', args, session.viewer)).toBe(true);
      const before = session.doc.document.ops.length;
      const result = await commandRegistry.execute('editor.addComponent', args, { origin: 'mcp', viewer: session.viewer });
      expect(result).toMatchObject(fails
        ? { ok: false, kind: 'threw', reason: expect.stringContaining(feature), details: { type, feature } }
        : { ok: false, kind: 'stale', reason: `Unknown component type "${type}"` });
      expect(session.doc.document.ops.length).toBe(before);
      expect(session.node.userData.realvirtual?.[type]).toBeUndefined();
    }
  }, 60_000);

  it('refuses a document switch while component activation is pending', async () => {
    const session = await freshSession();
    let release!: () => void;
    let loading!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const started = new Promise<void>((resolve) => { loading = resolve; });
    session.viewer.features.define({
      id: 'lazy-stale-probe', label: 'Lazy component probe', origin: 'core', activation: ['component:LazyStaleProbe'],
      authorableComponents: ['LazyStaleProbe'],
      load: async () => {
        loading();
        await gate;
        return { activate() {} };
      },
    });
    const before = session.doc.document.ops.length;
    const running = commandRegistry.execute('editor.addComponent', {
      path: session.path, type: 'LazyStaleProbe', propsJson: null,
    }, { origin: 'mcp', viewer: session.viewer });
    await started;
    setActiveAssetContext(null);
    release();
    expect(await running).toMatchObject({ ok: false, kind: 'stale' });
    expect(session.doc.document.ops.length).toBe(before);
    expect(session.node.userData.realvirtual?.LazyStaleProbe).toBeUndefined();
  }, 60_000);

  it.each(['deleted', 'replaced'] as const)('refuses a target %s during delayed activation without adding an op', async (change) => {
    const session = await freshSession();
    let release!: () => void;
    let loading!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const started = new Promise<void>((resolve) => { loading = resolve; });
    const ensure = session.viewer.features.ensureForComponentTypes.bind(session.viewer.features);
    vi.spyOn(session.viewer.features, 'ensureForComponentTypes').mockImplementation(async (types) => {
      loading();
      await gate;
      await ensure(types);
    });
    const running = commandRegistry.execute('editor.addComponent', {
      path: session.path, type: 'MUData', propsJson: null,
    }, { origin: 'mcp', viewer: session.viewer });
    await started;
    await session.doc.deleteNodes([session.path]);
    if (change === 'replaced') {
      expect(await session.doc.createEmptyNode(null, 'Empty')).toBe(session.path);
      expect(session.viewer.registry!.getNode(session.path)).not.toBe(session.node);
    }
    const before = session.doc.document.ops.length;
    release();
    expect(await running).toMatchObject({
      ok: false, kind: 'stale', reason: 'Target node changed while the component feature was loading',
    });
    expect(session.doc.document.ops.length).toBe(before);
    expect(session.viewer.registry!.getNode(session.path)?.userData.realvirtual?.MUData).toBeUndefined();
    expect(session.node.userData.realvirtual?.MUData).toBeUndefined();
  }, 60_000);

  it('rechecks the command refusal after activation on the same node', async () => {
    const session = await freshSession();
    const ensure = session.viewer.features.ensureForComponentTypes.bind(session.viewer.features);
    vi.spyOn(session.viewer.features, 'ensureForComponentTypes').mockImplementation(async (types) => {
      await ensure(types);
      session.node.userData.realvirtual = { LogicStep_Test: {} };
    });
    const args = { path: session.path, type: 'MUData', propsJson: null };
    const before = session.doc.document.ops.length;
    const result = await commandRegistry.execute('editor.addComponent', args, { origin: 'mcp', viewer: session.viewer });
    const refusal = commandRegistry.enabled('editor.addComponent', args, session.viewer);
    expect(refusal).not.toBe(true);
    expect(result).toMatchObject({ ok: false, kind: 'stale', ...(refusal !== true ? { reason: refusal.reason } : {}) });
    expect(session.doc.document.ops.length).toBe(before);
  }, 60_000);
});
