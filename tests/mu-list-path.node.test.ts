// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { describe, expect, it } from 'vitest';
import { BoxGeometry, Mesh, MeshBasicMaterial, Object3D, Scene } from 'three';
import { muList, resolveMUCommandNode } from '../src/core/engine/rv-mu-list-command';
import { loadMu } from '../src/core/engine/rv-mu-load';
import { MuReconciler } from '../src/core/engine/rv-mu-reconciler';
import { setNodeId } from '../src/core/engine/rv-node-id';
import { NodeRegistry } from '../src/core/engine/rv-node-registry';
import { RVSource } from '../src/core/engine/rv-source';
import { RVTransportManager } from '../src/core/engine/rv-transport-manager';
import type { CommandContext } from '../src/core/hmi/rv-command-registry';
import type { RVViewer } from '../src/core/rv-viewer';
import { McpSceneTools } from '../src/plugins/mcp-bridge/rv-mcp-scene-tools';

function line() {
  const scene = new Scene();
  const registry = new NodeRegistry();
  const tm = new RVTransportManager();
  tm.scene = scene;
  const viewer = { scene, registry, transportManager: tm } as unknown as RVViewer;
  const ctx = { viewer } as CommandContext;
  const source = new RVSource(new Object3D());
  source.node.name = 'Source';
  scene.add(source.node);
  registry.registerNode('Source', source.node);
  source.spawnParent = scene;
  const template = new Mesh(new BoxGeometry(0.1, 0.1, 0.1), new MeshBasicMaterial());
  template.name = 'Pallet';
  // Source markers need a browser canvas. Keep the real clone and transport lifecycle.
  Object.assign(source, { _buildMarker: () => {} });
  source.setTemplate(template);
  source.useInstancing = false;
  tm.sources.push(source);
  const pallet = tm.spawnFromSource(source);
  if (!pallet || pallet.isInstanced) throw new Error('Expected a cloned pallet');
  const reconciler = new MuReconciler({ viewer, getMUs: () => tm.mus });
  reconciler.reconcile();
  const tools = new McpSceneTools(() => viewer);
  const tree = async (root: string) => JSON.parse(await tools.webNodeTree(root, 3));
  const list = async (path?: string) => await muList.run(ctx, { path }) as {
    mus: { id: number; path: string }[]; total: number;
  };
  return { ctx, registry, tm, source, pallet, reconciler, list, tree };
}

describe('spawned MU paths (LOP #1012)', () => {
  it('resolves the path reported by mu.list back to the same clone', async () => {
    const { ctx, list, pallet } = line();
    const [{ path }] = (await list()).mus;
    expect(path).toMatch(/^__mu#\d+$/);
    expect(await list(path)).toMatchObject({ total: 1, mus: [{ id: pallet.id, path, address: null }] });
    expect(resolveMUCommandNode(ctx, path)).toBe(pallet.node);
  });

  it('opens the spawned subtree and never guesses a missing key from a suffix', async () => {
    const { ctx, registry, list, pallet, tree } = line();
    const child = new Object3D();
    child.name = 'Deck';
    pallet.node.add(child);
    const [{ path }] = (await list()).mus;
    const subtree = await tree(path);
    expect(subtree).toMatchObject({ path, name: pallet.node.name });
    expect(subtree.children).toContainEqual(expect.objectContaining({ name: 'Deck' }));

    registry.registerNode('Line/__mu#999', new Object3D());
    expect(resolveMUCommandNode(ctx, '__mu#999')).toBeNull();
    expect(await tree('__mu#999')).toMatchObject({ error: expect.stringContaining('Node not found') });
  });

  it('resolves a document address by occurrence and id when there is no exact key', async () => {
    const { ctx, registry, source, tree } = line();
    setNodeId(source.node, 'source-id');
    registry.registerNodeId(source.node, 'line');
    expect(resolveMUCommandNode(ctx, 'line#source-id')).toBe(source.node);
    expect(await tree('line#source-id')).toMatchObject({ path: 'Source' });
    expect(resolveMUCommandNode(ctx, 'other#source-id')).toBeNull();
  });

  it('lists a dormant pack with its carrier and the direct load ids', async () => {
    const { tm, source, pallet, reconciler, list } = line();
    const pack = tm.spawnFromSource(source);
    if (!pack || pack.isInstanced) throw new Error('Expected a cloned pack');
    pack.node.name = 'Pack';
    expect(loadMu(pack, pallet, tm)).toBe(true);
    reconciler.reconcile();
    const { mus, total } = await list();
    expect(total).toBe(2);
    expect(mus).toMatchObject([
      { id: pallet.id, carrier: null, loads: [pack.id] },
      { id: pack.id, carrier: { id: pallet.id, path: mus[0].path }, loads: [] },
    ]);
    expect(await list(mus[1].path)).toMatchObject({ total: 1, mus: [{ id: pack.id }] });
    expect(tm.hasMU(pack)).toBe(false);
  });
});
