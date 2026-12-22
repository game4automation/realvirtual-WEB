// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/** plan-2646 P1 §9.2a/b: real editor bodies, document queue, save and MCP JSON. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Group, Object3D, Scene } from 'three';
import type { RVViewer } from '../src/core/rv-viewer';
import { NodeRegistry } from '../src/core/engine/rv-node-registry';
import { setNodeId } from '../src/core/engine/rv-node-id';
import { setAssetReference } from '../src/core/engine/rv-asset-reference';
import { assetOpHeader } from '../src/core/editor/rv-asset-ops';
import { setActiveAssetContext } from '../src/core/editor/active-asset-store';
import { exportAssetGlb } from '../src/core/editor/rv-asset-glb-export';
import { forgetSavedRevisions, saveDocument } from '../src/core/editor/rv-save-document';
import { commandRegistry, type CommandContext, type CommandImpl } from '../src/core/hmi/rv-command-registry';
import { ensureEditorCommandsRegistered } from '../src/core/hmi/editor-command-descriptors';
import { McpCommandTools } from '../src/plugins/mcp-bridge/rv-mcp-command-tools';
import { macroJobs, macroRecorder } from '../src/plugins/mcp-bridge/rv-mcp-macro';
import { __clearDraftStoresForTests } from '../src/core/ops/rv-document-drafts';
import { scratchAssetDocument } from './helpers/scratch-asset-document';
import { installFakeDocumentProject } from './helpers/fake-document-project';
import { _resetButtonSimStateForTest } from '../src/core/hmi/button-sim-state';
import { OP_FIXTURES } from './helpers/rv-op-fixtures';

vi.mock('../src/core/thumbnails/rv-thumbnail-write', async () =>
  (await import('./helpers/mock-thumbnail-write')).mockThumbnailWriteModule());

async function fixture() {
  const scene = new Scene(), root = new Group(); root.name = 'Asset'; scene.add(root);
  const add = (parent: Object3D, name: string) => {
    const node = new Object3D(); node.name = name; parent.add(node); return node;
  };
  const own = add(root, 'Own'), source = add(own, 'Source');
  const target = add(root, 'Target');
  const placed = add(root, 'Placed'), inner = add(placed, 'Inner');
  setAssetReference(placed, { assetId: 'synthetic-part' });
  const embedded = add(root, 'Embedded');
  setAssetReference(embedded, { assetId: 'synthetic-embedded', embedded: true });
  const socket = add(root, 'Socket'); socket.userData.realvirtual = { AssetSocket: {} };
  const registry = new NodeRegistry();
  root.traverse(node => {
    const path = NodeRegistry.computeNodePath(node);
    setNodeId(node, `nid-${path.replaceAll('/', '-')}`);
    registry.registerNode(path, node); registry.registerNodeId(node, '');
  });
  let selected: string[] = [];
  const viewer = {
    scene, registry, currentModelRoot: root,
    modes: { activeMode: 'editor' },
    selectionManager: { select: (path: string) => { selected = [path]; }, clear: () => { selected = []; },
      getSnapshot: () => ({ selectedPaths: selected, primaryPath: selected[0] ?? null }) },
    getPlugin: () => undefined, emit() {}, on: () => () => {},
    markRenderDirty() {}, markShadowsDirty() {}, rebuildGroupedBvh() {}, refitRaycastSubtrees() {}, buildMeshBvhsAsync() {},
    holdRendering: () => () => {},
  } as unknown as RVViewer;
  const doc = scratchAssetDocument(viewer, 'Guard'); doc.suspendAutosave();
  setActiveAssetContext({ viewer, doc });
  ensureEditorCommandsRegistered(commandRegistry);
  commandRegistry.attachViewer(viewer);
  await commandRegistry.preload(['editor.createEmpty', 'editor.clone', 'editor.rename', 'editor.reparent', 'editor.delete']);
  const tools = new McpCommandTools(() => viewer);
  const serialize = () => exportAssetGlb(root, doc.name, undefined, undefined, { registry, macros: null });
  const initial = new Uint8Array(await serialize());
  if (doc.base.kind !== 'document') throw new Error('Expected a scratch document file');
  const path = doc.base.path;
  const project = installFakeDocumentProject({ documents: [{ id: doc.base.documentId, name: doc.name, path }], files: { [path]: initial } });
  const inventory = () => {
    const result: Array<{ path: string; uuid: string; components: unknown }> = [];
    root.traverse(node => result.push({ path: NodeRegistry.computeNodePath(node), uuid: node.uuid,
      components: structuredClone(node.userData.realvirtual) }));
    return result;
  };
  const ctx = { viewer, doc, mode: 'editor', handle: null, selection: [] } as CommandContext;
  return { viewer, doc, root, own, source, target, placed, inner, embedded, socket, registry, project, path, initial, inventory, serialize, tools, ctx,
    execute: (command: string, args: unknown, origin: 'ui' | 'shortcut' | 'mcp') => commandRegistry.execute(command, args, { viewer, origin }),
    mcp: async (command: string, args: unknown) => JSON.parse(await tools.webExecute(command, JSON.stringify(args))) as Record<string, unknown>,
    dispose() { doc.dispose(); project.restore(); },
  };
}
type Rig = Awaited<ReturnType<typeof fixture>>;
let r: Rig;

describe.runIf(__RV_HAS_PRIVATE__)('plan-2646 §9.2 editor placement refusals (browser)', () => {
  beforeEach(async () => {
    await __clearDraftStoresForTests(); forgetSavedRevisions(); _resetButtonSimStateForTest();
    r = await fixture();
  });
  afterEach(() => {
    vi.restoreAllMocks(); macroRecorder._resetForTest(); macroJobs._resetForTest();
    setActiveAssetContext(null); commandRegistry.attachViewer(undefined); r?.dispose();
    forgetSavedRevisions(); _resetButtonSimStateForTest();
  });

  const cases = [
    { command: 'editor.createEmpty', args: { parentPath: 'Asset/Placed', name: 'New' }, anchor: 'Asset/Placed' },
    { command: 'editor.createEmpty', args: { parentPath: 'Asset/Placed/Inner', name: 'New' }, anchor: 'Asset/Placed/Inner' },
    { command: 'editor.clone', args: { path: 'Asset/Own/Source', parentPath: 'Asset/Placed', name: 'Copy' }, anchor: 'Asset/Placed' },
    { command: 'editor.clone', args: { path: 'Asset/Own/Source', parentPath: 'Asset/Placed/Inner', name: 'Copy' }, anchor: 'Asset/Placed/Inner' },
    // Omitted parent means the source's actual parent; source checking must also survive.
    { command: 'editor.clone', args: { path: 'Asset/Placed/Inner' }, anchor: 'Asset/Placed/Inner' },
  ];
  for (const { command, args, anchor } of cases) {
    it(`§9.2a ${command} ${JSON.stringify(args)} has UI/shortcut/MCP parity and changes no data`, async () => {
      expect(r.doc.dirty).toBe(false); expect(r.doc.document.opCount).toBe(0);
      const history = r.doc.document.captureHistory(), nodes = r.inventory();
      const apply = vi.spyOn(r.doc, 'applyOp');
      const enabled = commandRegistry.enabled(command, args, r.viewer);
      // Soft expectations let the baseline still reach the real dispatch/save assertions.
      expect.soft(enabled).toMatchObject({ kind: 'refused', details: { code: 'structural-in-reference', nodePath: anchor } });
      const reason = enabled === true ? undefined : enabled.reason;
      expect.soft(reason).toEqual(expect.any(String));
      for (const origin of ['ui', 'shortcut', 'mcp'] as const) {
        const result = await r.execute(command, args, origin);
        expect.soft(result).toMatchObject({ ok: false, kind: 'refused', reason,
          details: { code: 'structural-in-reference', nodePath: anchor } });
      }
      const wire = await r.mcp(command, args);
      expect.soft(wire).toMatchObject({ ok: false, status: 'failed', error: reason, kind: 'refused',
        details: { code: 'structural-in-reference', nodePath: anchor } });
      expect.soft(apply).not.toHaveBeenCalled();
      expect.soft(r.doc.document.captureHistory()).toEqual(history);
      expect.soft(r.doc.document.opCount).toBe(0); expect.soft(r.inventory()).toEqual(nodes);
      expect.soft(r.doc.dirty).toBe(false);
      // A clean explicit Save may return no-op. Serialize independently too, so
      // an unrecorded live mutation cannot hide behind that no-op.
      expect.soft(await saveDocument(r.viewer, r.doc)).toMatchObject({ kind: 'no-op' });
      expect.soft(r.project.files.get(r.path)).toEqual(r.initial);
      expect.soft(new Uint8Array(await r.serialize())).toEqual(r.initial);
    });
  }

  it.each(['create', 'clone'] as const)('§9.2a allows %s in owned and embedded content with one undo step', async action => {
    for (const parentPath of [undefined, 'Asset/Own', 'Asset/Embedded', '']) {
      const command = action === 'create' ? 'editor.createEmpty' : 'editor.clone';
      const args = { parentPath, name: 'Allowed', ...(action === 'clone' ? { path: 'Asset/Own/Source' } : {}) };
      expect(commandRegistry.enabled(command, args, r.viewer)).toBe(true);
      const count = r.doc.document.opCount;
      const result = await r.execute(command, args, 'ui'); expect(result.ok).toBe(true);
      expect(r.doc.document.opCount).toBe(count + 1);
      const actualParent = parentPath === undefined && action === 'clone' ? 'Asset/Own' : parentPath || 'Asset';
      const path = `${actualParent}/Allowed`;
      expect(r.registry.getNode(path)).toBeTruthy();
      await r.doc.undo(); expect(r.registry.getNode(path)).toBeFalsy();
      await r.doc.redo(); expect(r.registry.getNode(path)).toBeTruthy();
      await r.doc.undo();
    }
  });

  it('§9.2a preserves socket, missing-parent, missing-source and subtree-cycle refusals', async () => {
    for (const [command, args, reason] of [
      ['editor.createEmpty', { parentPath: 'Asset/Socket' }, /socket/i],
      ['editor.createEmpty', { parentPath: 'Asset/Missing' }, /not found/i],
      ['editor.clone', { path: 'Asset/Missing' }, /not found/i],
      ['editor.clone', { path: 'Asset/Own', parentPath: 'Asset/Own/Source' }, /copied subtree/i],
    ] as const) {
      const enabled = commandRegistry.enabled(command, args, r.viewer);
      expect(enabled).not.toBe(true);
      if (enabled !== true) {
        expect(enabled.reason).toMatch(reason);
        expect(await r.execute(command, args, 'mcp')).toMatchObject({ ok: false, reason: enabled.reason });
      }
    }
    expect(r.doc.document.opCount).toBe(0);
  });

  /** Change ownership after enabled, at the actual document call. No error is
   * fabricated: applyOp must produce it and the Private clone catch must preserve it. */
  function raceClone() {
    const clone = r.doc.cloneNode.bind(r.doc), apply = r.doc.applyOp.bind(r.doc);
    const observed = { error: undefined as unknown, beforeBytes: undefined as Uint8Array | undefined,
      beforeNodes: undefined as ReturnType<Rig['inventory']> | undefined };
    vi.spyOn(r.doc, 'applyOp').mockImplementation(async (...args) => {
      try { return await apply(...args); } catch (error) { observed.error = error; throw error; }
    });
    vi.spyOn(r.doc, 'cloneNode').mockImplementation(async (...args) => {
      // The source remains owned; only the chosen destination becomes placed.
      setAssetReference(r.target, { assetId: 'synthetic-now-placed' });
      observed.beforeBytes = new Uint8Array(await r.serialize());
      observed.beforeNodes = r.inventory();
      return clone(...args);
    });
    return observed;
  }

  it('§9.2b the real Private clone catch rethrows the exact document guard error', async () => {
    const impl = await commandRegistry.get('editor.clone')!.impl() as CommandImpl;
    const args = { path: 'Asset/Own/Source', parentPath: 'Asset/Target', name: 'Copy' };
    expect(impl.enabled(r.ctx, args)).toBe(true);
    const history = r.doc.document.captureHistory(), observed = raceClone();
    const error = await Promise.resolve().then(() => impl.run(r.ctx, args)).then(() => undefined, (e: unknown) => e);
    expect.soft(error).toMatchObject({ name: 'ReferenceGuardError', code: 'structural-in-reference' });
    expect.soft(error).toBe(observed.error);
    expect.soft(error).toHaveProperty('nodePath', 'Asset/Target');
    expect.soft(r.doc.document.captureHistory()).toEqual(history);
    expect.soft(r.registry.getNode('Asset/Target/Copy')).toBeFalsy();
    expect.soft(r.inventory()).toEqual(observed.beforeNodes);
    expect.soft(new Uint8Array(await r.serialize())).toEqual(observed.beforeBytes);
  });

  it.each(['registry', 'mcp'] as const)('§9.2b a successful preflight followed by a run refusal keeps details through %s', async transport => {
    const args = { path: 'Asset/Own/Source', parentPath: 'Asset/Target', name: 'Copy' };
    expect(commandRegistry.enabled('editor.clone', args, r.viewer)).toBe(true);
    const history = r.doc.document.captureHistory(), observed = raceClone();
    const result = transport === 'registry' ? await r.execute('editor.clone', args, 'ui') : await r.mcp('editor.clone', args);
    expect.soft(observed.error).toMatchObject({ name: 'ReferenceGuardError', code: 'structural-in-reference', nodePath: 'Asset/Target' });
    expect.soft(result).toMatchObject({ ok: false, kind: 'refused', details: { code: 'structural-in-reference', nodePath: 'Asset/Target' } });
    const message = (observed.error as Error | undefined)?.message;
    expect.soft(result).toHaveProperty(transport === 'registry' ? 'reason' : 'error', message);
    expect.soft(r.doc.document.captureHistory()).toEqual(history);
    expect.soft(r.registry.getNode('Asset/Target/Copy')).toBeFalsy();
    expect.soft(r.inventory()).toEqual(observed.beforeNodes);
    expect.soft(new Uint8Array(await r.serialize())).toEqual(observed.beforeBytes);
  });

  it('§9.1 a composite refuses before its first legal mutation', async () => {
    const create = OP_FIXTURES.createNode;
    if (create.kind !== 'createNode') throw new Error('Expected a createNode fixture');
    const history = r.doc.document.captureHistory(), nodes = r.inventory();
    const forward = vi.spyOn(r.doc.document.executor, 'applyForward');
    const result = await r.doc.applyOp({ ...assetOpHeader(), kind: 'composite', label: 'Atomic create', ops: [
      { ...structuredClone(create), ...assetOpHeader(), nodePath: 'Asset/Own/Legal' },
      { ...structuredClone(create), ...assetOpHeader(), nodePath: 'Asset/Placed/Planned/Child' },
    ] }).then(() => undefined, (error: unknown) => error);
    expect.soft(result).toMatchObject({ name: 'ReferenceGuardError', code: 'structural-in-reference', nodePath: 'Asset/Placed' });
    expect.soft(forward).not.toHaveBeenCalled();
    expect.soft(r.doc.document.captureHistory()).toEqual(history); expect.soft(r.inventory()).toEqual(nodes);
    expect.soft(new Uint8Array(await r.serialize())).toEqual(r.initial);
  });

  /** Reads the saved file the way a reload does: the GLB's JSON chunk. */
  function savedNodes(bytes: Uint8Array | undefined): Array<{ name: string; extras?: { realvirtual?: Record<string, unknown> }; children?: number[] }> {
    if (!bytes) throw new Error('nothing saved');
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const length = view.getUint32(12, true);
    return JSON.parse(new TextDecoder().decode(bytes.subarray(20, 20 + length))).nodes;
  }

  it('Regression (Thomas 10.12.2026): renaming the placement ROOT is host content and survives save + reload', async () => {
    const id = r.placed.userData.realvirtual?.NodeId;
    expect(commandRegistry.enabled('editor.rename', { path: 'Asset/Placed', name: 'B' }, r.viewer)).toBe(true);
    const result = await r.execute('editor.rename', { path: 'Asset/Placed', name: 'B' }, 'mcp');
    expect(result).toMatchObject({ ok: true });
    expect(r.placed.name).toBe('B');
    expect(await saveDocument(r.viewer, r.doc)).not.toMatchObject({ kind: 'no-op' });
    const nodes = savedNodes(r.project.files.get(r.path));
    const b = nodes.find(n => n.name === 'B');
    expect(b, 'the renamed placement root is written under its new name').toBeTruthy();
    expect(nodes.some(n => n.name === 'Placed')).toBe(false);
    // Still the same placement: reference and identity unchanged, content not inlined.
    expect(b!.extras?.realvirtual?.AssetReference).toMatchObject({ assetId: 'synthetic-part' });
    expect(b!.extras?.realvirtual?.NodeId).toBe(id);
    expect(nodes.some(n => n.name === 'Inner')).toBe(false);
  });

  it('Placement root: reparent and delete of the placement ROOT are accepted, below it and INTO it stay refused', async () => {
    expect(commandRegistry.enabled('editor.reparent', { paths: 'Asset/Placed', newParentPath: 'Asset/Own' }, r.viewer)).toBe(true);
    expect(await r.execute('editor.reparent', { paths: 'Asset/Placed', newParentPath: 'Asset/Own' }, 'mcp')).toMatchObject({ ok: true });
    expect(r.placed.parent).toBe(r.own);
    await r.doc.undo();
    expect(r.placed.parent).toBe(r.root);

    const into = await r.execute('editor.reparent', { paths: 'Asset/Own/Source', newParentPath: 'Asset/Placed' }, 'mcp');
    expect(into).toMatchObject({ ok: false });
    expect(r.source.parent).toBe(r.own);
    const below = await r.execute('editor.rename', { path: 'Asset/Placed/Inner', name: 'X' }, 'mcp');
    expect(below).toMatchObject({ ok: false });
    expect(r.inner.name).toBe('Inner');

    expect(await r.execute('editor.delete', { paths: 'Asset/Placed', force: true }, 'mcp')).toMatchObject({ ok: true });
    // Deleted for real: out of the registry and out of the model (the executor keeps it for undo).
    expect(r.registry.getNode('Asset/Placed')).toBeFalsy();
    let inModel = false; r.root.traverse(n => { if (n === r.placed) inModel = true; });
    expect(inModel).toBe(false);
  });
});
