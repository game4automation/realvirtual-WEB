// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, describe, expect, it, vi } from 'vitest';
import { Mesh, Object3D, Scene } from 'three';
import { NodeRegistry } from '../src/core/engine/rv-node-registry';
import { assetOpHeader } from '../src/core/editor/rv-asset-ops';
import type { RvAssetOp } from '../src/core/ops/rv-unified-ops';
import type { RVViewer } from '../src/core/rv-viewer';
import { createRuntimeNode } from '../src/core/engine/rv-scene-loader';
import { makeAddNodeOp } from '../src/core/hmi/scene/rv-scene-node-ops';
import { editorImportCadImpl, editorImportGlbImpl } from '../src/plugins/mcp-bridge/rv-mcp-editor-tools';
import { CommandRegistry } from '../src/core/hmi/rv-command-registry';
import { runCommandStep } from '../src/plugins/mcp-bridge/rv-mcp-command-tools';
import { makeArenaViewerStub } from './helpers/editor-arena-fixture';
import { scratchAssetDocument } from './helpers/scratch-asset-document';

let doc: ReturnType<typeof scratchAssetDocument> | undefined;
afterEach(() => { doc?.dispose(); doc = undefined; vi.restoreAllMocks(); });
const transform = () => ({ position: [0, 0, 0] as [number, number, number],
  quaternion: [0, 0, 0, 1] as [number, number, number, number], scale: [1, 1, 1] as [number, number, number] });
function setup() {
  const scene = new Scene(), root = new Object3D(), socket = new Object3D(), source = new Object3D();
  root.name = 'Asset'; socket.name = 'Socket'; source.name = 'Source';
  socket.userData.realvirtual = { AssetSocket: {} }; root.add(socket, source); scene.add(root);
  const registry = new NodeRegistry();
  for (const node of [root, socket, source]) registry.registerNode(NodeRegistry.computeNodePath(node), node);
  const viewer = makeArenaViewerStub({ scene, currentModelRoot: root, registry, drives: [],
    rebuildGroupedBvh() {}, refitRaycastSubtrees() {}, rebuildIKPaths() {}, getPlugin() {} }) as unknown as RVViewer;
  doc = scratchAssetDocument(viewer);
  return { viewer, registry, root, socket, source, doc };
}

describe('public document socket leaf enforcement', () => {
  it('refuses create, clone, import and reparent without a mutation or history step', async () => {
    const f = setup();
    const ops: RvAssetOp[] = [
      { ...assetOpHeader(), kind: 'createNode', nodePath: 'Asset/Socket/Child', transform: transform() },
      { ...assetOpHeader(), kind: 'cloneNode', sourcePath: 'Asset/Source', nodePath: 'Asset/Socket/Copy' },
      { ...assetOpHeader(), kind: 'importCad', rootPath: 'Asset/Socket/CAD', transform: transform(), cadlink: {} as never },
      { ...assetOpHeader(), kind: 'reparentNode', nodePath: 'Asset/Source', newParentPath: 'Asset/Socket',
        prevParentPath: 'Asset', prevIndex: 1, transform: transform(), prevTransform: transform() },
    ];
    for (const op of ops) {
      await expect(f.doc.applyOp(op)).rejects.toThrow(/Asset\/Socket/);
      expect(f.root.children).toEqual([f.socket, f.source]); expect(f.socket.children).toEqual([]);
      expect(f.doc.ops).toEqual([]); expect(f.doc.document.canUndo()).toBe(false);
    }
  });

  it.each(['child', 'mesh'] as const)('refuses a new declaration on a node with a %s', async kind => {
    const f = setup(), occupied = kind === 'mesh' ? new Mesh() : f.source;
    if (kind === 'mesh') { occupied.name = 'Occupied'; f.root.add(occupied); f.registry.registerNode('Asset/Occupied', occupied); }
    else { const child = new Object3D(); child.name = 'FirstChild'; occupied.add(child); }
    const path = f.registry.getPathForNode(occupied)!;
    await expect(f.doc.setField(path, 'AssetSocket', 'Flip', true, undefined)).rejects.toThrow(/FirstChild|own mesh/);
    expect(() => f.doc.addComponent(path, 'AssetSocket', {})).toThrow(/FirstChild|own mesh/);
    expect(occupied.userData.realvirtual?.AssetSocket).toBeUndefined(); expect(f.doc.ops).toEqual([]);
    expect(f.doc.document.canUndo()).toBe(false);
  });

  it('edits existing Accepts and Flip on a filled socket, undoing and redoing both fields', async () => {
    const f = setup(), tool = new Object3D(); f.socket.add(tool);
    f.socket.userData.realvirtual.AssetSocket = { Accepts: ['robotflange'], Flip: false };
    await f.doc.setField('Asset/Socket', 'AssetSocket', 'Accepts', ['robottcp'], ['robotflange']);
    await f.doc.setField('Asset/Socket', 'AssetSocket', 'Flip', true, false);
    expect(f.doc.ops).toHaveLength(2);
    await f.doc.undo(); await f.doc.undo();
    expect(f.socket.userData.realvirtual.AssetSocket).toEqual({ Accepts: ['robotflange'], Flip: false });
    await f.doc.redo(); await f.doc.redo();
    expect(f.socket.userData.realvirtual.AssetSocket).toEqual({ Accepts: ['robottcp'], Flip: true });
    expect(f.socket.children).toEqual([tool]);
  });

  it('preflights cloned descendant sockets before any step of a mixed composite', async () => {
    const f = setup(), nested = new Object3D(); nested.name = 'Nested';
    nested.userData.realvirtual = { AssetSocket: {} }; f.source.add(nested);
    f.registry.registerNode('Asset/Source/Nested', nested);
    f.root.userData.realvirtual = { SceneSettings: { fixedTimeStepHz: 60 } };
    await expect(f.doc.applyOp({ ...assetOpHeader(), kind: 'composite', label: 'Mixed composite', ops: [
      { ...assetOpHeader(), kind: 'setSceneSetting', field: 'fixedTimeStepHz', value: 250, prev: 60 },
      { ...assetOpHeader(), kind: 'cloneNode', sourcePath: 'Asset/Source', nodePath: 'Asset/Copy' },
      { ...assetOpHeader(), kind: 'createNode', nodePath: 'Asset/Copy/Nested/Child', transform: transform() },
    ] })).rejects.toThrow(/Asset\/Copy\/Nested/);
    expect(f.registry.getNode('Asset/Copy')).toBeNull(); expect(f.doc.ops).toEqual([]);
    expect(f.root.userData.realvirtual.SceneSettings.fixedTimeStepHz).toBe(60);
  });

  it('scene node planning and direct runtime creation refuse the named socket', () => {
    const f = setup(), spec = { parentPath: 'Asset/Socket', name: 'Path', ...transform(), components: {} };
    expect(() => makeAddNodeOp(f.registry, spec)).toThrow(/Asset\/Socket/);
    expect(() => createRuntimeNode({ registry: f.registry } as never, spec)).toThrow(/Asset\/Socket/);
    expect(f.socket.children).toEqual([]); expect(f.doc.ops).toEqual([]);
  });

  it.each([['editor.importGlb', editorImportGlbImpl], ['editor.importCad', editorImportCadImpl]] as const)(
    '%s refuses through UI and the MCP dispatcher before file access', async (id, impl) => {
      const f = setup(); f.root.userData.realvirtual = { AssetSocket: {} };
      const commands = new CommandRegistry();
      commands.register({ id, label: id, readOnly: false, scope: 'none', available: true,
        unavailableReason: 'Unavailable', argsSchema: { relPath: 'string' }, impl: async () => impl });
      const args = { relPath: 'missing.step' };
      const ui = await commands.execute(id, args, { viewer: f.viewer, origin: 'ui' });
      expect(ui).toMatchObject({ ok: false, kind: 'disabled', reason: expect.stringContaining('AssetSocket "Asset"') });
      const mcp = await runCommandStep({ command: id, args, viewer: f.viewer, registry: commands, doc: f.doc.document });
      expect(mcp.result).toMatchObject({ ok: false, kind: 'disabled', reason: !ui.ok ? ui.reason : '' });
      expect(f.doc.ops).toEqual([]); expect(f.doc.document.canUndo()).toBe(false);
    },
  );
});
