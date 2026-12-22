// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { Euler, Quaternion } from 'three';
import type { Object3D } from 'three';
import { CommandError, type CommandContext, type CommandEnabled, type CommandImpl } from '../hmi/rv-command-registry';
import { entryOf } from '../hmi/socket-replace-command';
import { ERR_DOCUMENT_CHANGED, ERR_NOT_EDITOR, sameDocument } from './rv-editor-guard-core';
import { guardReferenceOp } from '../ops/rv-reference-guard';
import { outermostReference } from '../engine/rv-reference-scope';
import { NodeRegistry } from '../engine/rv-node-registry';
import { siblingNames, uniqueName } from '../engine/rv-node-naming';
import { isReleased } from '../rv-release-gate';
import { socketParentRefusal } from './rv-socket-leaf-guard';
import { assetOpHeader, type PlaceReferenceOp } from './rv-asset-ops';
import type { AssetDocument } from './rv-asset-document';

// Name allocation and its asynchronous op must finish before the next placement.
const pending = new WeakMap<AssetDocument, Promise<unknown>>();

/** Pose is parent-local, in mm/degrees; all fallbacks become explicit macro args. */
export interface PlaceAssetArgs {
  catalogId: string;
  providerId?: string | null;
  sourceId?: string | null;
  libraryProjectId?: string | null;
  parentPath?: string;
  name?: string;
  positionMm?: number[];
  rotationDeg?: number[];
}
export interface PlaceAssetResult {
  path: string;
  address: string | null;
  assetId: string;
  providerId: string;
  sourceId: string;
}

const vec3 = (v: unknown): v is [number, number, number] =>
  Array.isArray(v) && v.length === 3 && v.every(x => typeof x === 'number' && Number.isFinite(x));
const parentOf = (ctx: CommandContext, path?: string): Object3D | null =>
  path ? ctx.viewer.registry?.getNodeExact(path) ?? null : ctx.viewer.currentModelRoot;
const childPath = (ctx: CommandContext, a: PlaceAssetArgs): string => {
  const parent = parentOf(ctx, a.parentPath);
  const path = parent ? ctx.viewer.registry?.getPathForNode(parent) ?? NodeRegistry.computeNodePath(parent) : a.parentPath;
  return path ? `${path}/${a.name}` : String(a.name ?? '');
};

function creationRefusal(ctx: CommandContext, a: PlaceAssetArgs): CommandEnabled {
  if (!isReleased('editor.placeAsset')) return { reason: 'Library placement in the editor is not released in this build' };
  if (ctx.mode !== 'editor' || ctx.viewer.modes?.activeMode !== 'editor' || !ctx.doc) return { reason: ERR_NOT_EDITOR };
  if (ctx.doc.lockOwner) return { reason: 'The editor document is locked' };
  const selected = a?.catalogId ? entryOf(a) : null;
  if (!selected) return { reason: `No placeable catalog entry "${a?.catalogId ?? ''}"` };
  if (selected.entry.splatUrl) return { reason: 'Splat entries cannot be placed in the asset editor' };
  if (selected.entry.pathBlock) return { reason: 'Procedural path entries cannot be placed as asset references' };
  if (a.parentPath !== undefined && typeof a.parentPath !== 'string') return { reason: 'parentPath must be a node path' };
  const parentPath = a.parentPath?.trim() ?? ctx.selection[0] ?? '';
  const parent = parentOf(ctx, parentPath);
  if (!parent) return { reason: `Parent "${a.parentPath}" not found` };
  const socket = socketParentRefusal(parent, parentPath || parent.name);
  if (socket) return { reason: socket };
  if (a.name !== undefined && (typeof a.name !== 'string' || a.name.includes('/'))) return { reason: 'A node name must not contain "/"' };
  if (a.positionMm !== undefined && !vec3(a.positionMm)) return { reason: 'positionMm must contain three finite numbers (mm)' };
  if (a.rotationDeg !== undefined && !vec3(a.rotationDeg)) return { reason: 'rotationDeg must contain three finite numbers (degrees)' };
  const op: PlaceReferenceOp = { id: 'preflight', ts: 0, schemaV: 1, kind: 'placeReference', nodePath: childPath(ctx, { ...a, parentPath, name: a.name || 'Asset' }),
    transform: { position: [0, 0, 0], quaternion: [0, 0, 0, 1], scale: [1, 1, 1] }, reference: { assetId: a.catalogId } };
  const verdict = guardReferenceOp(op, path => {
    const node = parentOf(ctx, path);
    return node ? { node, reference: outermostReference(node, ctx.viewer.currentModelRoot) } : null;
  });
  return verdict.ok ? true : { reason: verdict.message };
}

export const placeAssetImpl: CommandImpl<PlaceAssetArgs, PlaceAssetResult> = {
  visible: () => isReleased('editor.placeAsset'),
  enabled: creationRefusal,
  resolveArgs(ctx, a) {
    const selected = a?.catalogId ? entryOf(a) : null;
    if (!selected) throw new CommandError(`No placeable catalog entry "${a?.catalogId ?? ''}"`, undefined, 'disabled');
    const parentPath = a.parentPath?.trim() ?? ctx.selection[0] ?? '';
    const parent = parentOf(ctx, parentPath);
    const name = typeof a.name === 'string' && a.name.trim() ? a.name.trim() : selected.entry.name;
    return { catalogId: selected.entry.documentId ?? selected.entry.id, providerId: selected.providerId, sourceId: selected.sourceId,
      libraryProjectId: null, parentPath, name: parent ? uniqueName(siblingNames(parent), name) : name,
      positionMm: a.positionMm ?? [0, 0, 0], rotationDeg: a.rotationDeg ?? [0, 0, 0] };
  },
  recordedArgs: (stored, value) => ({ ...stored, name: value.path.slice(value.path.lastIndexOf('/') + 1) }),
  async run(ctx, a) {
    // Registry execute takes raw UI/MCP arguments. Macro prepare also calls this
    // resolver, but ordinary dispatch must resolve the same defaults itself.
    a = placeAssetImpl.resolveArgs!(ctx, a);
    const current = () => {
      if (ctx.isCurrent?.() === false || (ctx.handle && !sameDocument(ctx.handle))) throw new CommandError(ERR_DOCUMENT_CHANGED, undefined, 'stale');
      const verdict = creationRefusal(ctx, a);
      if (verdict !== true) throw new CommandError(verdict.reason, verdict.details, 'disabled');
    };
    current();
    const doc = ctx.doc!;
    const run = async () => {
      // A previous queued dispatch may have occupied the resolved name.
      a = { ...a, name: uniqueName(siblingNames(parentOf(ctx, a.parentPath)), a.name!) };
      current();
      const parent = parentOf(ctx, a.parentPath)!;
      // Preflight through the same cache as loading and redo (documents-projects 9).
      await ctx.viewer.placements.resolveBaked({ catalogId: a.catalogId, providerId: a.providerId!, sourceId: a.sourceId! },
        { scope: ctx.viewer.placements.referenceScopeOf(parent) });
      // Loading may have occupied the name again; refresh it before the guard.
      a = { ...a, name: uniqueName(siblingNames(parentOf(ctx, a.parentPath)!), a.name!) };
      current();
      const path = childPath(ctx, a);
      const q = new Quaternion().setFromEuler(new Euler(...(a.rotationDeg!.map(x => x * Math.PI / 180) as [number, number, number])));
      await doc.applyOp({ ...assetOpHeader(), kind: 'placeReference', nodePath: path,
        transform: { position: a.positionMm!.map(x => x * 0.001) as [number, number, number],
          quaternion: q.toArray(), scale: [1, 1, 1] },
        reference: { assetId: a.catalogId, providerId: a.providerId!, sourceId: a.sourceId! } });
      const node = ctx.viewer.registry?.getNodeExact(path);
      if (!node) throw new CommandError('The document did not record the asset placement', undefined, 'stale');
      ctx.viewer.selectionManager.select(path);
      return { path, address: ctx.viewer.registry?.getAddressForNode(node) ?? null,
        assetId: a.catalogId, providerId: a.providerId!, sourceId: a.sourceId! };
    };
    const job = (pending.get(doc) ?? Promise.resolve()).catch(() => undefined).then(run);
    pending.set(doc, job);
    try { return await job; }
    finally { if (pending.get(doc) === job) pending.delete(doc); }
  },
};
