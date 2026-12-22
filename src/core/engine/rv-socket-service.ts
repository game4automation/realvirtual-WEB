// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { Object3D } from 'three';
import { getAssetOverrides, getAssetReference } from '../engine/rv-asset-reference';
import { recordRootOf } from '../engine/rv-placement-instancer';
import { isAssetSocket, socketCounterSnap, socketCounterSnapRefusal } from '../engine/rv-asset-socket';
import { relativeAddress } from '../engine/rv-reference-writer';
import { parseNodeAddress } from '../engine/rv-node-id';
import { bindEditTarget, getActiveEditTarget } from '../hmi/rv-edit-target';
import { CommandError, type CommandContext } from '../hmi/rv-command-registry';
import { getSceneStore } from '../hmi/scene/scene-store-singleton';
import { entryOriginOf, originInScope, OPEN_PROJECT_PROVIDER_ID } from '../library/library-origin';
import { listLibrarySources } from '../library/library-source-registry';
import { documentIdForWrite } from '../library/rv-placement-source';
import { getProjectStore } from '../project/project-store';
import type { LibraryCatalogEntry } from '../library/library-types';
import type { BakedAsset } from './rv-bake-chunk';
import type { EditTarget } from '../hmi/rv-edit-target';
import { originFields } from '../library/library-origin';
import { assertRigidPlacementFrame } from './rv-rigid-frame';
import { clearSnapFrameRefusal, reportSnapFrameRefusal } from './rv-rigid-frame-problems';

export function socketWriteRefusal(ctx: CommandContext): string | null {
  return socketDocumentRefusal(ctx, false);
}

/** A selector may open before the editor restores a running test. The actual
 * write always goes through socketWriteRefusal with all locks in force. */
export function socketOfferRefusal(ctx: Pick<CommandContext, 'viewer'>, socket: Object3D) {
  return socketDocumentRefusal(ctx, true) ?? socketContentRefusal(socket);
}

export function socketContentRefusal(socket: Object3D): string | null {
  const ref = getAssetReference(socket);
  if (ref?.embedded) return 'An embedded socket tool cannot be replaced';
  if (ref?.enabled === false) return 'Enable the socket before replacing its tool';
  return null;
}

function socketDocumentRefusal(ctx: Pick<CommandContext, 'viewer'>, allowTestRunLock: boolean): string | null {
  const target = getActiveEditTarget();
  if (!target.available || target.persistsTo === 'asset' || target.persistsTo === 'variant') return 'No editable document is available';
  // plan-2824: the editor's own document is held by a test run or a replace (only a save may still write).
  const lock = target.assetDocument?.lockOwner;
  if (getSceneStore()?.acceptsOps === false || (lock && lock.kind !== 'save' && !(allowTestRunLock && lock.kind === 'test-run')))
    return 'The document is locked for editing';
  if (getSceneStore()?.isTransient?.() || ctx.viewer.currentModelScope) return 'Socket edits require an owned project document; the current source is foreign or read-only';
  if (getProjectStore().getBackend()?.writable === false) return 'The project source is read-only';
  return null;
}

/** The owning file's project decides whether a tool reference needs qualifiers. */
export function socketToolReference(ctx: CommandContext, socket: Object3D, entry: LibraryCatalogEntry) {
  const openSource = listLibrarySources().find(({ providerId, source }) =>
    providerId === OPEN_PROJECT_PROVIDER_ID && source.listEntries().includes(entry));
  const selected = entryOriginOf(entry);
  if (!openSource && (!selected.providerId || !selected.sourceId)) {
    throw new CommandError('The tool must be registered in a project so its socket reference can be qualified', undefined, 'disabled');
  }
  const scope = ctx.viewer.placements.referenceScopeOf(socket);
  const origin = originInScope(entry, scope, {
    openProjectId: openSource?.source.id ?? getProjectStore().getProject()?.id,
  });
  const assetId = entry.documentId ?? documentIdForWrite(origin.assetId);
  if (!assetId || assetId.startsWith('project:')) throw new CommandError('The tool must have a registered document id', undefined, 'disabled');
  return { assetId, ...(origin.providerId && origin.sourceId ? { providerId: origin.providerId, sourceId: origin.sourceId } : {}) };
}

export function socketOverrideTarget(ctx: CommandContext, socket: Object3D) {
  const registry = ctx.viewer.registry;
  const outer = recordRootOf(socket);
  const absolute = registry?.getAddressForNode(socket);
  const occurrence = outer && registry?.contentOccurrenceOf(outer);
  const address = absolute && occurrence ? relativeAddress(occurrence, absolute) : null;
  const nodePath = outer && registry?.getPathForNode(outer);
  if (!outer || !address || !nodePath) throw new CommandError('The socket must belong to an indexed placement', undefined, 'disabled');
  return { outer, address, absolute: absolute!, nodePath };
}

/** Shared loading path, independent of the planner's activation. */
export function loadSocketEntry(ctx: CommandContext, entry: LibraryCatalogEntry): Promise<BakedAsset> {
  return ctx.viewer.placements.resolveBaked({ catalogId: entry.id,
    glbUrl: entry.glbUrl ?? '', ...originFields(entryOriginOf(entry)) });
}

function socketPatch(prev: NonNullable<ReturnType<typeof getAssetOverrides>>['byAddress'], address: string,
  value: Record<string, unknown>, clear: boolean) {
  const patch = prev[address];
  return { ...prev, [address]: { ...patch, AssetReference: value,
    ...(clear ? { AssetSocket: { ...patch?.AssetSocket, ActiveTcp: null } } : {}) } };
}

/** Check admission before a replace removes live content. */
export function admitSocketValue(ctx: CommandContext, socket: Object3D, value: Record<string, unknown>, target: EditTarget, clearActiveTcp = false): void {
  const absolute = ctx.viewer.registry?.getAddressForNode(socket);
  if (!absolute) throw new CommandError('The socket must be indexed', undefined, 'disabled');
  // The nested placement root IS the socket: no seating transform is applied.
  // Check its complete world frame before attach writes or replace removes
  // content. Clearing a socket must remain possible even on a scaled carrier.
  if (value.assetId) {
    socket.updateWorldMatrix(true, false);
    const frame = assertRigidPlacementFrame(socket.matrixWorld);
    if (!frame.ok) {
      const part = String(value.assetId);
      throw new CommandError(reportSnapFrameRefusal(part, socket, frame),
        { code: 'snap-target-scaled', part, snap: socket.name, scale: frame.scale }, 'refused');
    }
    clearSnapFrameRefusal(socket);
  }
  let admitted;
  if (!parseNodeAddress(absolute).occurrence) {
    if (!target.setSocketReferenceAsync) throw new CommandError('The edit target cannot write a socket reference atomically', undefined, 'disabled');
    admitted = target.trySetField?.(ctx.viewer.registry!.getPathForNode(socket)!, 'AssetReference', 'assetId', value.assetId);
  } else {
    const { outer, address, nodePath } = socketOverrideTarget(ctx, socket);
    const prev = getAssetOverrides(outer)?.byAddress ?? {};
    admitted = target.trySetField?.(nodePath, 'AssetOverrides', 'byAddress', socketPatch(prev, address, value, clearActiveTcp));
  }
  if (admitted && !admitted.ok) throw new CommandError(admitted.reason, undefined, 'disabled');
}

/** `onRecorded` (plan-2596): called in the queue slot once the document RECORDED the socket op; a dropped write never calls it. */
export async function writeSocketValue(ctx: CommandContext, socket: Object3D, value: Record<string, unknown>, label: string,
  captured?: EditTarget, onRecorded?: () => void, clearActiveTcp = false) {
  const refusal = socketWriteRefusal(ctx);
  if (refusal) throw new CommandError(refusal, undefined, 'disabled');
  const target = captured ?? bindEditTarget(getActiveEditTarget());
  admitSocketValue(ctx, socket, value, target, clearActiveTcp);
  const registry = ctx.viewer.registry;
  const absolute = registry?.getAddressForNode(socket);
  const parsed = absolute ? parseNodeAddress(absolute) : null;
  if (!absolute || !parsed) throw new CommandError('The socket must be indexed', undefined, 'disabled');
  // An occupied own-document socket is itself a placement root at runtime.
  // Its address, rather than that runtime stamp, determines ownership.
  if (!parsed.occurrence) {
    const nodePath = registry!.getPathForNode(socket)!;
    if (!target.setSocketReferenceAsync) throw new CommandError('The edit target cannot write a socket reference atomically', undefined, 'disabled');
    const admitted = target.trySetField?.(nodePath, 'AssetReference', 'assetId', value.assetId);
    if (admitted && !admitted.ok) throw new CommandError(admitted.reason, undefined, 'disabled');
    await target.withTransaction(label, async () => {
      if (ctx.isCurrent?.() === false) throw new CommandError('The document changed before the socket edit', undefined, 'stale');
      const selection = socket.userData.realvirtual?.AssetSocket?.ActiveTcp;
      if (clearActiveTcp && selection != null) {
        if (!target.setFieldAsync) throw new CommandError('This document cannot clear ActiveTcp atomically', undefined, 'disabled');
        await target.setFieldAsync(nodePath, 'AssetSocket', 'ActiveTcp', null, selection);
      }
      await target.setSocketReferenceAsync!(nodePath, value, socket.userData.realvirtual?.AssetReference, onRecorded ? { onRecorded } : undefined);
    });
  } else {
    const { outer, address, nodePath } = socketOverrideTarget(ctx, socket);
    const prev = getAssetOverrides(outer)?.byAddress ?? {};
    const next = socketPatch(prev, address, value, clearActiveTcp);
    const admitted = target.trySetField?.(nodePath, 'AssetOverrides', 'byAddress', next);
    if (admitted && !admitted.ok) throw new CommandError(admitted.reason, undefined, 'disabled');
    await target.withTransaction(label, async () => {
      if (ctx.isCurrent?.() === false) throw new CommandError('The document changed before the socket edit', undefined, 'stale');
      if (target.setFieldAsync) await target.setFieldAsync(nodePath, 'AssetOverrides', 'byAddress', next, prev,
        { socketReference: { value, prev: socket.userData.realvirtual?.AssetReference }, ...(onRecorded ? { onRecorded } : {}) });
      else await target.setField(nodePath, 'AssetOverrides', 'byAddress', next, prev);
    });
  }
  return { socketAddress: absolute, assetId: value.assetId ?? null, ...value };
}

export async function attachSocketTool(ctx: CommandContext, socket: Object3D, entry: LibraryCatalogEntry, ownSnapName?: string | null) {
  const document = getActiveEditTarget().documentKey;
  const baked = await loadSocketEntry(ctx, entry);
  if (ctx.isCurrent?.() === false || getActiveEditTarget().documentKey !== document || !socket.parent) {
    throw new CommandError('The document changed while the tool was loading', undefined, 'stale');
  }
  if (getAssetReference(socket)) throw new CommandError('The socket is already occupied; detach its tool first', undefined, 'disabled');
  const counter = socketCounterSnap(socket, baked.template, ownSnapName);
  if (!counter) throw new CommandError(`"${entry.id}" has no counter-snap matching the socket's Accepts`, undefined, 'disabled');
  const refusal = socketCounterSnapRefusal(counter);
  if (refusal) throw new CommandError(refusal, undefined, 'disabled');
  const value = socketToolReference(ctx, socket, entry);
  const result = await writeSocketValue(ctx, socket, value, `Attach ${entry.name}`);
  return { ...result, ownSnapName: counter.node.name, matchingCounterSnaps: counter.matches };
}

/** Absolute `<occurrence>#<socket-id>` (doc-node-paths §0.2). Address-only
 * replay never falls back to a name if the address is gone or belongs elsewhere. */
export function socketAtAddress(ctx: CommandContext, address: string, targetRoot: Object3D): Object3D | null {
  const { nodeId, occurrence } = parseNodeAddress(address);
  const node = ctx.viewer.registry?.getNodeByAddress(nodeId, occurrence);
  return node && isAssetSocket(node) && recordRootOf(node) === targetRoot ? node : null;
}
