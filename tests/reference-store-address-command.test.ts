// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/** Plan-2678 9.3–9.6 / 9.9: real loader, viewer, field edit, document
 * transaction, save and MCP doors. Helpers contain no module mocks. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Group } from 'three';
import { objectToGlb } from '../src/core/import/rv-import-object';
import { setNodeId } from '../src/core/engine/rv-node-id';
import { registerComponentSchema } from '../src/core/engine/rv-component-registry';
import type { RVDriveGear } from '../src/core/engine/rv-drive-gear';
import { commandRegistry } from '../src/core/hmi/rv-command-registry';
import { ensureReferenceStoreAddressCommandsRegistered } from '../src/core/hmi/reference-store-address-commands';
import { ensureComponentCommandsRegistered } from '../src/core/hmi/component-commands';
import { SceneStore } from '../src/core/hmi/scene/scene-store';
import { getSceneStore, setSceneStore } from '../src/core/hmi/scene/scene-store-ref';
import { RvExtrasEditorPlugin } from '../src/core/hmi/rv-extras-editor';
import { getProblems, resetProblemsForTests } from '../src/core/hmi/problems-store';
import { getActiveEditTarget, setActiveEditTarget } from '../src/core/hmi/rv-edit-target';
import { setDocumentEditLock } from '../src/core/rv-view-lock-policy';
import { McpCommandTools, runCommandStep } from '../src/plugins/mcp-bridge/rv-mcp-command-tools';
import { McpMacroTools } from '../src/plugins/mcp-bridge/rv-mcp-macro-tools';
import { MacroRecorder, macroBookOf } from '../src/plugins/mcp-bridge/rv-mcp-macro';
import { LayoutPlannerPlugin } from '../src/plugins/layout-planner';
import { installFakeDocumentProject } from './helpers/fake-document-project';
import { resetComponentSaveStorage } from './helpers/scene-component-save-fixture';
import { withComponent, group } from './fixtures/bake-fixture';
import {
  bootRealLoaderViewer, innerDataUrl, referenceNode, tick, jsonNodes,
  CELL_REF_NODE_ID, SLIDE_NODE_ID,
} from './helpers/nested-placement-fixture';

const COMMAND = 'reference.storeAsAddress';
const WRITTEN = 'Layout/Cell_1/Slide';
const ADDRESS = `${CELL_REF_NODE_ID}#${SLIDE_NODE_ID}`;
const DOC = 'store-address-doc', FILE = 'scenes/Address.glb';
const ref = (path = WRITTEN) => ({ type: 'ComponentReference', path, componentType: 'realvirtual.Drive' });
const addressed = { type: 'ComponentReference', address: ADDRESS, componentType: 'realvirtual.Drive' };
registerComponentSchema('StoreAddressFixture', { entries: { type: 'json' } });

async function world(opts: { count?: number; list?: boolean; path?: string } = {}) {
  const root = new Group(); root.name = 'Layout';
  root.add(referenceNode('Cell_1', CELL_REF_NODE_ID, await innerDataUrl(), true, [3, 0, 0], 'cat:cell'));
  for (let i = 0; i < (opts.count ?? 1); i++) {
    const follower = withComponent(group(`Follower${i || ''}`), 'Drive', { Direction: 'LinearX', TargetSpeed: 100 });
    setNodeId(follower, `follower-${i}`);
    if (opts.list) follower.userData.realvirtual.StoreAddressFixture = {
      entries: [{ left: ref(), right: ref('AuxScene/Layout/Cell_1/Slide'), label: 'Keep this sibling' }],
    };
    else follower.userData.realvirtual.Drive_Gear = { MasterDrive: ref(opts.path), GearFactor: 1, Offset: 0 };
    root.add(follower);
  }
  const source = new Uint8Array(await objectToGlb(root));
  const project = installFakeDocumentProject({ documents: [{ id: DOC, path: FILE, name: 'Address' }], files: { [FILE]: source.slice() } });
  const booted = await bootRealLoaderViewer(), viewer = booted.h.viewer;
  viewer.modes.register({ id: 'planner', label: 'Planner' });
  viewer.use(new LayoutPlannerPlugin());
  viewer.use(new RvExtrasEditorPlugin());
  await viewer.modes.setModeAsync('planner');
  const previous = getSceneStore(), store = new SceneStore(viewer); setSceneStore(store);
  ensureReferenceStoreAddressCommandsRegistered(); ensureComponentCommandsRegistered(); commandRegistry.attachViewer(viewer);
  await store.openDocument(DOC, { updateUrl: false, modeDecidedByCaller: true }); await viewer.whenSceneReady();
  const node = (index = 0) => viewer.registry!.getNodeByAddress(`follower-${index}`)!;
  const path = (index = 0) => viewer.registry!.getPathForNode(node(index))!;
  const args = (index = 0) => ({ node: path(index), component: 'Drive_Gear', field: 'MasterDrive', trail: [] });
  const value = (index = 0) => node(index).userData.realvirtual.Drive_Gear.MasterDrive;
  const problems = () => { viewer.auditReferences(); return getProblems().filter(p => p.code.startsWith('reference-')); };
  return { booted, viewer, project, store, source, node, path, args, value, problems,
    tools: new McpCommandTools(() => viewer),
    execute: (input: unknown = args()) => commandRegistry.execute(COMMAND, input, { viewer, origin: 'ui' }),
    async reopen() { await store.openDocument(DOC, { updateUrl: false, modeDecidedByCaller: true }); await viewer.whenSceneReady(); },
    dispose() { store.dispose(); setSceneStore(previous!); project.restore(); booted.h.dispose(); },
  };
}
type World = Awaited<ReturnType<typeof world>>;
let w: World | undefined;
beforeEach(async () => { await resetComponentSaveStorage(); resetProblemsForTests(); });
afterEach(async () => {
  setDocumentEditLock(null); setActiveEditTarget(null); vi.restoreAllMocks();
  w?.dispose(); w = undefined; commandRegistry.attachViewer(undefined);
  await resetComponentSaveStorage(); resetProblemsForTests();
});

function savedReference(world: World) {
  const nodes = jsonNodes(world.project.files.get(FILE)!);
  const follower = nodes.find(n => (n.extras as { realvirtual?: { NodeId?: string } })?.realvirtual?.NodeId === 'follower-0');
  return (follower?.extras as { realvirtual?: { Drive_Gear?: { MasterDrive?: unknown } } })?.realvirtual?.Drive_Gear?.MasterDrive;
}
function historyOf(world: World) {
  return { ops: structuredClone(world.store.document.ops), redo: structuredClone(world.store.document.redoBranch()),
    undoLabel: world.store.describeUndo(), redoLabel: world.store.describeRedo() };
}

describe('plan-2678 Store as address command', { timeout: 120_000 }, () => {
  it.each([WRITTEN, 'AuxScene/Layout/Cell_1/Slide'])(
    '9.3 UI action for %s binds live, retires Problems, dirties only memory, then saves and reloads an address', async path => {
      w = await world({ path });
      const gear = () => w!.viewer.registry!.componentOn<RVDriveGear>(w!.node(), 'Drive_Gear')!;
      expect(gear().masterDrive).toBeNull();
      const row = w.problems().find(p => p.nodePath === w!.path())!;
      expect(row.action?.commandId).toBe(COMMAND);
      const result = await commandRegistry.execute(COMMAND, row.action!.args, { viewer: w.viewer, origin: 'ui' });
      expect(result).toMatchObject({ ok: true, value: { status: 'applied', fixed: [{ from: path, to: ADDRESS }], skipped: [] } });
      expect(w.value()).toEqual(addressed); expect(gear().masterDrive?.name).toBe('Slide');
      const before = w.node().position.x; tick(w.booted.h, 60);
      expect(Math.abs(w.node().position.x - before)).toBeGreaterThan(0.1);
      expect(w.problems()).toEqual([]); expect(w.store.document.dirty).toBe(true);
      expect(w.project.files.get(FILE)).toEqual(w.source); expect(w.project.writes).toEqual([]);
      expect(await w.store.save()).toBe('saved');
      expect(savedReference(w)).toEqual(addressed);
      expect(JSON.stringify(savedReference(w))).not.toMatch(/"path"|unresolvedPath/);
      await w.reopen(); expect(gear().masterDrive?.name).toBe('Slide'); expect(w.problems()).toEqual([]);
    });

  it.each(['Cell_1/Slide', 'Layout/Layout/Cell_1/Slide', 'Foo/Layout/Cell_1/Slide'])(
    '9.3 MCP web_execute rejects %s as skipped: no-exact-node', async path => {
      w = await world({ path }); const before = historyOf(w);
      const result = JSON.parse(await w.tools.webExecute(COMMAND, JSON.stringify(w.args())));
      expect(result).toMatchObject({ ok: true, value: { status: 'unchanged', fixed: [],
        skipped: [{ ref: 'Drive_Gear.MasterDrive', path, reason: 'no-exact-node' }] } });
      expect(w.value()).toEqual(ref(path)); expect(historyOf(w)).toEqual(before);
      expect(w.problems()[0]!.action).toBeUndefined();
    });

  it('9.3 MCP web_execute stores the same exact address and binds the live follower', async () => {
    w = await world();
    expect(JSON.parse(await w.tools.webExecute(COMMAND, JSON.stringify(w.args())))).toMatchObject({ ok: true, value: { status: 'applied' } });
    expect(w.value()).toEqual(addressed);
    expect(w.viewer.registry!.componentOn<RVDriveGear>(w.node(), 'Drive_Gear')!.masterDrive?.name).toBe('Slide');
  });

  it('9.4 a trail edits only one of two references in a struct-list entry and retires the summary below two', async () => {
    w = await world({ list: true });
    const summary = w.problems().find(p => (p.action?.args as { all?: boolean })?.all);
    expect(summary).toMatchObject({ title: '2 references into placed assets can be stored as addresses',
      action: { label: 'Fix all 2 in this document', commandId: COMMAND, args: { all: true } } });
    const row = w.problems().find(p => JSON.stringify((p.action?.args as { trail?: unknown })?.trail) === '[0,"left"]')!;
    expect(row.action).toBeDefined();
    expect(await w.execute(row.action!.args)).toMatchObject({ ok: true });
    expect(w.node().userData.realvirtual.StoreAddressFixture.entries).toEqual([
      { left: addressed, right: ref('AuxScene/Layout/Cell_1/Slide'), label: 'Keep this sibling' },
    ]);
    expect(w.problems().filter(p => (p.action?.args as { all?: boolean })?.all)).toEqual([]);
    expect(w.problems().filter(p => p.action?.commandId === COMMAND)).toHaveLength(1);
  });

  it('9.4 all merges both leaves of one field into one field op', async () => {
    w = await world({ list: true });
    expect(await w.execute({ all: true })).toMatchObject({ ok: true, value: { status: 'applied', fixed: [expect.anything(), expect.anything()] } });
    expect(w.node().userData.realvirtual.StoreAddressFixture.entries).toEqual([{ left: addressed, right: addressed, label: 'Keep this sibling' }]);
    expect(w.store.document.ops).toHaveLength(1); expect(w.problems()).toEqual([]);
  });

  it('9.5 all across two nodes is one undo step; undo restores both paths and redo binds both', async () => {
    w = await world({ count: 2 });
    expect(await w.execute({ all: true })).toMatchObject({ ok: true });
    expect(w.store.document.ops).toHaveLength(1);
    expect(w.store.describeUndo()).toBe('Undo: Store references as addresses');
    for (const i of [0, 1]) expect(w.value(i)).toEqual(addressed);
    await w.store.undo();
    for (const i of [0, 1]) expect(w.value(i)).toEqual(ref());
    expect(w.problems().filter(p => p.action?.commandId === COMMAND)).toHaveLength(3);
    await w.store.redo();
    for (const i of [0, 1]) {
      expect(w.value(i)).toEqual(addressed);
      expect(w.viewer.registry!.componentOn<RVDriveGear>(w.node(i), 'Drive_Gear')!.masterDrive?.name).toBe('Slide');
    }
    expect(w.problems()).toEqual([]);
  });

  it.each(['throw', 'normal-refusal', 'returned-error', 'returned-rejected'] as const)(
    '9.5 second node %s after the first write rolls back all values and history with an error status', async failure => {
      w = await world({ count: 2 }); const current = w;
      const before = historyOf(w); const originals = [structuredClone(w.value()), structuredClone(w.value(1))];
      const target = getActiveEditTarget();
      let secondAdmissions = 0;
      let sawFirstApplied = false;
      setActiveEditTarget({ ...target,
        trySetField(path, component, field, value) {
          if (path === current.path(1) && ++secondAdmissions > 1 && failure === 'normal-refusal') {
            sawFirstApplied = JSON.stringify(current.value()) === JSON.stringify(addressed);
            return { ok: false, reason: 'normal second node refusal' };
          }
          return target.trySetField?.(path, component, field, value) ?? { ok: true };
        },
        async setFieldAsync(path, component, field, value, previous) {
          if (path === current.path(1)) {
            sawFirstApplied = JSON.stringify(current.value()) === JSON.stringify(addressed);
            if (failure === 'throw') throw new Error('forced second write failure');
            // Deliberately return runtime failure values through the void writer contract.
            if (failure === 'returned-error') return { error: 'returned second write error' } as unknown as void;
            if (failure === 'returned-rejected') return { rejected: [{ reason: 'returned second write rejection' }] } as unknown as void;
          }
          await target.setFieldAsync!(path, component, field, value, previous);
        },
      });
      const recorder = new MacroRecorder(), book = macroBookOf(w.store.document);
      recorder.start(w.store.document, book, 'Failed repair', { id: DOC, name: 'Address' });
      try {
        const out = await runCommandStep({ registry: commandRegistry, viewer: w.viewer, doc: w.store.document,
          recorder, command: COMMAND, args: { all: true } });
        expect(out.result).toMatchObject({ ok: false }); expect(out.outcome.status).toBe('failed');
        // plan-2678 D7: failed macro lines follow the shared wrapper; do not assert recording either way.
      } finally { recorder.stop(); }
      expect(sawFirstApplied).toBe(true);
      expect([w.value(), w.value(1)]).toEqual(originals); expect(historyOf(w)).toEqual(before);
      expect(w.project.files.get(FILE)).toEqual(w.source); expect(w.project.writes).toEqual([]);
      expect(w.viewer.registry!.componentOn<RVDriveGear>(w.node(), 'Drive_Gear')!.masterDrive).toBeNull();
    });

  it('9.5 prechecks every field before the first write when the second target refuses admission', async () => {
    w = await world({ count: 2 }); const current = w;
    const before = historyOf(w), target = getActiveEditTarget();
    const write = vi.fn(target.setFieldAsync!);
    setActiveEditTarget({ ...target, setFieldAsync: write, trySetField(path) {
      return path === current.path(1) ? { ok: false, reason: 'second field is read-only' } : { ok: true };
    } });
    expect(await w.execute({ all: true })).toMatchObject({ ok: false, reason: 'second field is read-only' });
    expect(write).not.toHaveBeenCalled(); expect(historyOf(w)).toEqual(before);
    expect([w.value(), w.value(1)]).toEqual([ref(), ref()]);
  });

  it('9.6 macro records explicit owner and trail, then real replay repairs that leaf with another selection', async () => {
    w = await world({ count: 2 });
    const recorder = new MacroRecorder(), book = macroBookOf(w.store.document);
    recorder.start(w.store.document, book, 'Repair one', { id: DOC, name: 'Address' });
    try {
      const out = await runCommandStep({ registry: commandRegistry, viewer: w.viewer, doc: w.store.document,
        recorder, command: COMMAND, args: w.args() });
      expect(out.recorded).toBe(true);
    } finally { recorder.stop(); }
    expect(book.macros.get('Repair one')!.steps).toMatchObject([{ kind: 'command', command: COMMAND,
      args: { node: '#follower-0', component: 'Drive_Gear', field: 'MasterDrive', trail: [] } }]);
    expect(book.macros.get('Repair one')!.steps).toHaveLength(1);
    await w.store.undo();
    w.viewer.selectionManager!.select(w.path(1));
    const tools = new McpMacroTools(() => w!.viewer);
    const job = JSON.parse(await tools.webMacroReplay('Repair one'));
    expect(job.jobId).toBeTypeOf('string');
    await expect.poll(async () => JSON.parse(await tools.webMacroStatus(job.jobId)).state, { timeout: 15_000 }).toBe('done');
    expect(w.value()).toEqual(addressed); expect(w.value(1)).toEqual(ref());
  });

  it('9.6 a document edit lock has identical UI and MCP refusal and no edit', async () => {
    w = await world(); const before = historyOf(w);
    setDocumentEditLock('Shared document is locked');
    const ui = await w.execute(); const mcp = JSON.parse(await w.tools.webExecute(COMMAND, JSON.stringify(w.args())));
    expect(ui).toMatchObject({ ok: false }); expect(mcp).toMatchObject({ ok: false, status: 'failed' });
    if (ui.ok) throw new Error('UI unexpectedly wrote the locked document');
    expect(mcp.error).toBe(ui.reason); expect(mcp.details).toEqual(ui.details);
    expect(historyOf(w)).toEqual(before); expect(w.value()).toEqual(ref()); expect(w.project.writes).toEqual([]);
  });

  it('9.6 web_query refuses the write command before executing it', async () => {
    w = await world(); const before = historyOf(w);
    expect(JSON.parse(await w.tools.webQuery(COMMAND, JSON.stringify(w.args()))))
      .toMatchObject({ ok: false, kind: 'not-read-only', status: 'failed' });
    expect(historyOf(w)).toEqual(before); expect(w.value()).toEqual(ref());
  });

  it('9.9 a pre-repair save/reload exposes unresolvedPath, offers the action, binds, then saves an address', async () => {
    w = await world();
    // Make an unrelated, real field edit so the normal Save writes this legacy file.
    expect(await commandRegistry.execute('component.setFields', { path: w.path(), type: 'Drive', props: '{"TargetSpeed":101}' },
      { viewer: w.viewer, origin: 'ui' })).toMatchObject({ ok: true });
    expect(await w.store.save()).toBe('saved');
    expect(savedReference(w)).toMatchObject({ type: 'ComponentReference', unresolvedPath: WRITTEN });
    await w.reopen();
    expect(w.value()).toMatchObject({ unresolvedPath: WRITTEN });
    const row = w.problems().find(p => p.nodePath === w!.path())!;
    expect(row.action).toMatchObject({ commandId: COMMAND, args: { trail: [] } });
    expect(await w.execute(row.action!.args)).toMatchObject({ ok: true, value: { status: 'applied' } });
    expect(w.viewer.registry!.componentOn<RVDriveGear>(w.node(), 'Drive_Gear')!.masterDrive?.name).toBe('Slide');
    expect(await w.store.save()).toBe('saved'); expect(savedReference(w)).toEqual(addressed);
    await w.reopen(); expect(w.problems()).toEqual([]);
  });
});
