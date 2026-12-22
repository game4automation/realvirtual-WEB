// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * `document.exportBaked` — write the BAKED scene graph (what the renderer draws:
 * chunk meshes, partition objects, surviving component nodes, materialised
 * placements) as a GLB into the open project's `exports/` folder.
 *
 * This is a diagnostic / hand-off export, NOT a document save: the file is the
 * post-bake geometry, not the authored tree, so it is never written over a
 * document and must not be re-opened as one expecting the authored hierarchy.
 *
 * The live tree is never touched: live engine objects in userData are parked
 * (`detachLiveUserData`), the tree is cloned (geometry/material shared, not
 * copied), runtime helpers are pruned and internal `_`-prefixed userData keys
 * are stripped from the CLONE only.
 *
 * The prune is {@link pruneForBakedExport}, NOT the document save's
 * `pruneRuntimeHelpers`: that one also drops every baked chunk mesh
 * (`_rvBakeChunk` — for a document save the chunks are rebuilt on load), and
 * under the destructive bake the chunks ARE the geometry, so a baked export
 * through it wrote an empty file (only axis / group nodes, 0 meshes).
 *
 * Reached through `web_execute("document.exportBaked", {name?})`. CONNECT
 * classifies an unlisted command id as `edit`, so no gateway rebuild is needed.
 */

import { needsTermsForAction, requireTermsForAction, TERMS_REFUSAL } from '../hmi/usage-gate';
import { CommandError } from '../hmi/rv-command-registry';
import type { Mesh, Object3D } from 'three';
import {
  commandRegistry, type CommandImpl, type CommandRegistry,
} from '../hmi/rv-command-registry';

interface ExportBakedArgs { name?: string }

export const EXPORT_BAKED_COMMAND = 'document.exportBaked';

/** A caller-supplied name reduced to a safe stem. */
function bakedStem(name: string): string {
  return name.trim()
    .replace(/\.(baked\.)?glb$/i, '')
    .replace(/[^A-Za-z0-9_-]+/g, '_')
    .replace(/^_+|_+$/g, '');
}

/**
 * Drops the runtime helpers from the export clone (with their subtrees), but
 * KEEPS the baked chunk meshes: in a baked export they are the content.
 * `isRuntimeHelper` is `isRuntimeHelperNode` (rv-runtime-helper-node.ts), passed
 * in so this startup-loaded module keeps its dependencies lazy. Exported for the test.
 */
export function pruneForBakedExport(root: Object3D, isRuntimeHelper: (node: Object3D) => boolean): void {
  const junk: Object3D[] = [];
  root.traverse((node) => {
    if (node === root) return;
    if ((node.userData as Record<string, unknown>)['_rvBakeChunk'] !== undefined) return;
    if (isRuntimeHelper(node)) junk.push(node);
  });
  for (const node of junk) node.removeFromParent();
}

function stripInternalUserData(root: Object3D): void {
  root.traverse((node) => {
    const ud = node.userData as Record<string, unknown>;
    for (const key of Object.keys(ud)) if (key.startsWith('_')) delete ud[key];
  });
}

function treeStats(root: Object3D): { nodes: number; meshes: number; triangles: number } {
  let nodes = 0; let meshes = 0; let triangles = 0;
  root.traverse((node) => {
    nodes++;
    const mesh = node as Mesh;
    if (!mesh.isMesh || !mesh.geometry) return;
    meshes++;
    const g = mesh.geometry;
    const count = g.index ? g.index.count : (g.getAttribute('position')?.count ?? 0);
    triangles += Math.floor(count / 3);
  });
  return { nodes, meshes, triangles };
}

const impl: CommandImpl<ExportBakedArgs> = {
  enabled: (ctx) => (ctx.viewer.currentModelRoot ? true : { reason: 'No model is loaded.' }),
  run: async (ctx, args) => {
    if (needsTermsForAction() && !await requireTermsForAction('Export model')) throw new CommandError(TERMS_REFUSAL, undefined, 'disabled');
    const root = ctx.viewer.currentModelRoot;
    if (!root) return { error: 'No model is loaded.' };

    const [{ requireSharedModelExportAllowed }, { sceneOnlineLibraryCopyRefusal }] = await Promise.all([
      import('../share/rv-share-store'),
      import('../library/scene-library-copy-policy'),
    ]);
    requireSharedModelExportAllowed();
    const refusal = sceneOnlineLibraryCopyRefusal(root);
    if (refusal) return { error: refusal };

    const [{ detachLiveUserData }, { isRuntimeHelperNode }, { objectToGlb }, { getProjectStore }] = await Promise.all([
      import('../editor/rv-asset-glb-export'),
      import('../editor/rv-runtime-helper-node'),
      import('../import/rv-import-object'),
      import('../project/project-store'),
    ]);

    const backend = getProjectStore().getBackend();
    if (!backend?.writable) return { error: 'The open project is not writable — nothing was exported.' };

    const restore = detachLiveUserData(root);
    let clone: Object3D;
    try {
      clone = root.clone(true);
    } finally {
      restore();
    }
    pruneForBakedExport(clone, isRuntimeHelperNode);
    stripInternalUserData(clone);
    clone.updateMatrixWorld(true);

    const stats = treeStats(clone);
    const t0 = performance.now();
    const bytes = await objectToGlb(clone);
    const ms = Math.round(performance.now() - t0);

    const stem = bakedStem(args.name ?? '') || bakedStem(root.name || 'model') || 'model';
    const relPath = `exports/${stem}.baked.glb`;
    await backend.writeDocument(relPath, new Uint8Array(bytes), { expectedRevision: 'any' });
    return { path: relPath, sizeBytes: bytes.byteLength, exportMs: ms, ...stats };
  },
};

const registered = new WeakSet<CommandRegistry>();

export function ensureExportBakedCommandRegistered(registry: CommandRegistry = commandRegistry): void {
  if (registered.has(registry)) return;
  registered.add(registry);
  registry.register({
    id: EXPORT_BAKED_COMMAND, label: 'Export baked GLB', scope: 'none', readOnly: false,
    toolClass: 'file', available: true, unavailableReason: 'Baked export unavailable',
    argsSchema: { name: 'string' }, eagerImpl: impl, impl: async () => impl,
  });
}
