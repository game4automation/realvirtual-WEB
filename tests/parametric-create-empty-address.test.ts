// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2429 Phase 0.1 (F1) — a node created by `editor.createEmpty` must be addressable at
 * once: the command result carries its `#id` address, so `editor.parametricDraft {address}`
 * works on it without a save + reopen in between.
 *
 * Measured state before the fix (2026-11-16):
 *  - document level (`AssetDocument.createEmptyNode`): the node IS indexed (executor
 *    `rv-asset-executors.ts` `registerSubtreeIds`), `getAddressForNode` answers. GREEN.
 *  - command level (`editor.createEmpty` impl, Private `editor-commands.ts` ~L675-687): the
 *    result is `{ path, created }` — NO `address`. RED until Phase 1 adds it.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { loadOpIdentityFixture, type OpIdentityFixture } from './helpers/op-identity-fixture';
import { Group, Scene } from 'three';
import { objectToGlb } from '../src/core/import/rv-import-object';
import { loadGLB } from '../src/core/engine/rv-scene-loader';
import { scratchAssetDocument } from './helpers/scratch-asset-document';
import type { RVViewer } from '../src/core/rv-viewer';
import type { CommandContext, CommandImpl } from '../src/core/hmi/rv-command-registry';

declare const __RV_HAS_PRIVATE__: boolean;

describe('plan-2429 0.1 — createEmpty returns an address', () => {
  let fx: OpIdentityFixture | null = null;
  afterEach(() => { fx?.doc.dispose(); fx = null; });

  it('document level: a fresh empty node is indexed and its address resolves back', async () => {
    fx = await loadOpIdentityFixture();
    const path = await fx.doc.createEmptyNode(null, 'Family');
    await fx.doc.whenIdle();
    const node = fx.registry.getNode(path)!;
    expect(node).toBeTruthy();
    const address = fx.registry.getAddressForNode(node);
    expect(address, 'executor must register the new node').toMatch(/#/);
    const split = address!.lastIndexOf('#');
    expect(fx.registry.getNodeByAddress(address!.slice(split + 1), address!.slice(0, split))).toBe(node);
  });

  it('EMPTY document (UI route "leeres Dokument"): the first node created in a document without content is indexed too', async () => {
    const root = new Group();
    root.name = 'Untitled';
    const scene = new Scene();
    const result = await loadGLB('empty-2429.glb', scene, { data: await objectToGlb(root), preserveHierarchy: true });
    const viewer = {
      scene, registry: result.registry, signalStore: null, transportManager: null,
      get currentModelRoot() { return result.root; },
      drives: [], markRenderDirty() {}, markShadowsDirty() {}, emit() {}, on() { return () => {}; },
      rebuildGroupedBvh() {}, refitRaycastSubtrees() {}, rebuildIKPaths() {}, getPlugin: () => undefined,
      instancePickIndex: undefined, buildMeshBvhsAsync() {}, selectionManager: { select() {} },
    } as unknown as RVViewer;
    const doc = scratchAssetDocument(viewer);
    const path = await doc.createEmptyNode(null, 'Family');
    await doc.whenIdle();
    const node = result.registry.getNode(path)!;
    expect(node, 'node exists in the live tree').toBeTruthy();
    expect(result.registry.getAddressForNode(node), 'address of the first node in an empty document').toMatch(/#/);
    doc.dispose();
  });

  const hasPrivate = typeof __RV_HAS_PRIVATE__ !== 'undefined' && __RV_HAS_PRIVATE__;
  it.skipIf(!hasPrivate)('command level: the editor.createEmpty result carries the address of the new node', async () => {
    fx = await loadOpIdentityFixture();
    const mod = await import('@rv-private/plugins/asset-editor/editor-commands');
    const impl = mod.impls['editor.createEmpty'] as CommandImpl<{ name: string }, { path: string; created: string[]; address: string }>;
    const ctx = { viewer: fx.viewer, doc: fx.doc, selection: [] as string[] } as unknown as CommandContext;
    expect(impl.enabled(ctx, { name: 'Family' })).toBe(true);
    const result = await impl.run(ctx, { name: 'Family' });
    await fx.doc.whenIdle();
    const node = fx.registry.getNode(result.path)!;
    const expected = fx.registry.getAddressForNode(node);
    expect(expected).toMatch(/#/);
    expect(result.address, 'createEmpty result must carry `address` (plan-2429 F1)').toBe(expected);
  });

  it.skipIf(!hasPrivate)('the address stays the same through undo + redo of the createNode op', async () => {
    fx = await loadOpIdentityFixture();
    const mod = await import('@rv-private/plugins/asset-editor/editor-commands');
    const impl = mod.impls['editor.createEmpty'] as CommandImpl<{ name: string }, { path: string; address: string }>;
    const ctx = { viewer: fx.viewer, doc: fx.doc, selection: [] as string[] } as unknown as CommandContext;
    const result = await impl.run(ctx, { name: 'Family' });
    await fx.doc.whenIdle();
    expect(result.address).toMatch(/#/);
    await fx.doc.undo();
    await fx.doc.redo();
    const node = fx.registry.getNode(result.path)!;
    expect(fx.registry.getAddressForNode(node)).toBe(result.address);
  });
});
