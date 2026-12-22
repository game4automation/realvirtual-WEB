// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { Object3D } from 'three';
import { CommandError, type CommandContext, type CommandImpl } from '../../core/hmi/rv-command-registry';
import { getAssetReference } from '../../core/engine/rv-asset-reference';
import { isAssetSocket } from '../../core/engine/rv-asset-socket';
import { entryOriginOf, resolveDocumentRef } from '../../core/library/library-origin';
import { flowsCompatible, oppositeDirection } from '../../core/connect/snap-name-parser';
import { freeSnapsOf, pickSnap } from '../../core/connect/rv-snap-query';
import type { SnapPoint, SnapPointRegistry } from '../../core/engine/rv-snap-point-registry';
import type { LayoutPlannerPlugin } from './index';
import type { LibraryCatalogEntry } from './rv-layout-store';
import { asOneStep, noCatalogEntry, noPlacement, plannerOf, PLANNER_UNAVAILABLE, resolvePlaceEntry, type DetachArgs, type SnapAttachArgs } from './planner-commands';
import { attachSocketTool, socketAtAddress, socketOverrideTarget, socketToolReference, socketWriteRefusal, writeSocketValue } from './planner-sockets';

function commandSnap(ctx: CommandContext, root: Object3D, a: DetachArgs, detach = false):
  { socket: Object3D } | { snap: SnapPoint } | { error: string; available?: string[] } {
  if (a.socketAddress) {
    const socket = socketAtAddress(ctx, a.socketAddress, root);
    return socket ? { socket } : { error: `Socket address "${a.socketAddress}" is not in the target placement` };
  }
  if (detach) {
    const sockets: Object3D[] = [];
    root.traverse(node => { if (isAssetSocket(node) && getAssetReference(node)) sockets.push(node); });
    const found = a.targetSnapName ? sockets.filter(node => node.name === a.targetSnapName) : sockets;
    if (found.length !== 1) return { error: 'Pass a socketAddress or an unambiguous occupied targetSnapName', available: sockets.map(node => node.name) };
    return { socket: found[0] };
  }
  const picked = pickSnap(freeSnapsOf(ctx, root), a.targetSnapName);
  return 'snap' in picked && isAssetSocket(picked.snap.object3D) ? { socket: picked.snap.object3D } : picked;
}

function attachEntry(planner: LayoutPlannerPlugin, a: SnapAttachArgs): LibraryCatalogEntry | undefined {
  if (a.providerId || a.sourceId) {
    if (!a.providerId || !a.sourceId) return undefined;
    const r = resolveDocumentRef({ catalogId: a.catalogId, providerId: a.providerId, sourceId: a.sourceId }, null);
    return 'hit' in r && r.hit.registered.source.hidden !== true ? r.hit.entry : undefined;
  }
  return resolvePlaceEntry(planner, String(a.catalogId ?? ''), a.libraryProjectId);
}

/** Addressed snaps use only the node index, including main-model and duplicate-name snaps. */
function attachSnap(ctx: CommandContext, planner: LayoutPlannerPlugin, a: SnapAttachArgs): ReturnType<typeof commandSnap> {
  if (a.targetAddress != null) {
    if (typeof a.targetAddress !== 'string' || !a.targetAddress.includes('#')) return { error: 'targetAddress must be a node-identity address' };
    const resolved = ctx.viewer.registry?.readStoredRef(null, { address: a.targetAddress });
    const node = resolved?.status === 'resolved' ? resolved.node : null;
    const reg = ctx.viewer.getPlugin<{ id: string; getRegistry(): SnapPointRegistry }>('snap-point')?.getRegistry();
    const snap = node && reg?.getAll().find(sp => sp.object3D === node);
    if (!snap || !node?.parent) return { error: `Snap address "${a.targetAddress}" not found` };
    if (a.targetId) {
      const root = planner.getPlacedRootById(a.targetId);
      let ancestor: Object3D | null = node;
      while (ancestor && ancestor !== root) ancestor = ancestor.parent;
      if (!root || ancestor !== root) return { error: 'targetAddress is not in the target placement' };
    }
    if (snap.occupied || (isAssetSocket(node) && getAssetReference(node))) return { error: 'The target snap is already occupied' };
    return isAssetSocket(node) ? { socket: node } : { snap };
  }
  const root = a.targetId ? planner.getPlacedRootById(a.targetId) : null;
  return root ? commandSnap(ctx, root, { ...a, targetId: a.targetId! }) : { error: noPlacement(a.targetId ?? '') };
}

export const snapAttach: CommandImpl<SnapAttachArgs, Record<string, unknown>> = {
  recordedArgs: (stored, value) => ({ ...stored, ...(typeof value.ownSnapName === 'string' ? { ownSnapName: value.ownSnapName } : {}) }),
  resolveArgs: (ctx, a) => {
    const planner = plannerOf(ctx);
    if (!planner) throw new CommandError(PLANNER_UNAVAILABLE);
    const picked = attachSnap(ctx, planner, a);
    if ('error' in picked) throw new CommandError(picked.error);
    const entry = attachEntry(planner, a);
    if (!entry) throw new CommandError(noCatalogEntry(a.catalogId));
    const selectedOrigin = entryOriginOf(entry);
    // Replay must retain the selected source even when the stored socket value
    // is unqualified because tool and robot belong to the same library.
    const origin = selectedOrigin.providerId || !('socket' in picked)
      ? selectedOrigin : socketToolReference(ctx, picked.socket, entry);
    return { targetId: a.targetId ?? null, targetAddress: a.targetAddress ?? null, ownSnapName: a.ownSnapName ?? null, catalogId: entry.documentId ?? origin.assetId,
      targetSnapName: 'socket' in picked ? picked.socket.name : picked.snap.object3D.name,
      socketAddress: 'socket' in picked ? socketOverrideTarget(ctx, picked.socket).absolute : null,
      providerId: origin.providerId ?? null, sourceId: origin.sourceId ?? null,
      libraryProjectId: null, flow: String(a.flow ?? '').trim().toLowerCase() };
  },
  enabled: (ctx, a) => {
    const planner = plannerOf(ctx);
    if (!planner) return { reason: PLANNER_UNAVAILABLE };
    if (a?.ownSnapName != null && (typeof a.ownSnapName !== 'string' || !a.ownSnapName.trim())) return { reason: 'ownSnapName must name a snap', kind: 'invalid-args' };
    const picked = attachSnap(ctx, planner, a);
    if ('error' in picked) return { reason: picked.error, ...(picked.available ? { details: { available: picked.available } } : {}) };
    if ('socket' in picked) {
      const refusal = socketWriteRefusal(ctx);
      if (refusal) return { reason: refusal };
      if (getAssetReference(picked.socket)) return { reason: 'The socket is already occupied; detach its tool first' };
    }
    const wantFlow = String(a.flow ?? '').trim().toLowerCase();
    if (wantFlow && wantFlow !== 'in' && wantFlow !== 'out') return { reason: 'flow must be "in" or "out"' };
    // plan-655 F4: the same resolution as layout.place — catalog entries AND
    // project parts (`project:<path>` or the documentId).
    if (!attachEntry(planner, a)) return { reason: noCatalogEntry(String(a.catalogId ?? '')) };
    return true;
  },
  run: async (ctx, a) => {
    const planner = plannerOf(ctx) as LayoutPlannerPlugin;
    const picked = attachSnap(ctx, planner, a);
    if ('error' in picked) throw new CommandError(picked.error, { available: picked.available });
    const entry = attachEntry(planner, a) as LibraryCatalogEntry;
    if ('socket' in picked) return attachSocketTool(ctx, planner, picked.socket, entry, a.ownSnapName);
    const target = picked.snap;
    const wantFlow = String(a.flow ?? '').trim().toLowerCase();
    // The asset snap index is heavy — loaded on first attach, never eagerly.
    const { findCompatibleLibraryAssets, ensureEntryIndex } = await import('../snap-point/library-snap-index');
    const matches = await findCompatibleLibraryAssets([entry], target.typeId, oppositeDirection(target.dir), target.flow);
    // Compared with the RESOLVED entry: a documentId argument names the same
    // entry under its `project:<path>` id (SOL R1-1).
    const chosen = matches.find((m) => m.entry.id === entry.id);
    if (!chosen) {
      throw new CommandError(`"${a.catalogId}" has no snap compatible with typeId=${target.typeId}, flow=${target.flow ?? 'bidi'}`);
    }
    // The natural match favours the same-axis-opposite snap, which on a bidi
    // target (turntable side) always yields an OUTGOING conveyor. `flow` picks
    // the new part's own snap by ITS flow instead: feeding in = its output.
    let ownSnapName = a.ownSnapName ?? chosen.ownSnapName;
    let ownFlow: string | undefined;
    {
      let idx: Awaited<ReturnType<typeof ensureEntryIndex>> | null = null;
      try { idx = await ensureEntryIndex(entry); } catch { /* index unavailable — keep the natural match */ }
      if (idx) {
        const fits = idx.snaps.filter((sn) => sn.typeId === target.typeId && flowsCompatible(target.flow, sn.flow));
        if (a.ownSnapName != null) {
          const explicit = fits.find(sn => sn.nodeName === a.ownSnapName);
          const need = wantFlow === 'in' ? 'out' : 'in';
          if (!explicit || (wantFlow && explicit.flow !== need && (explicit.flow ?? 'bidi') !== 'bidi')) {
            throw new CommandError(`Own snap "${a.ownSnapName}" is missing or incompatible`);
          }
        } else if (wantFlow) {
          const need = wantFlow === 'in' ? 'out' : 'in';
          const own = fits.find((sn) => sn.flow === need) ?? fits.find((sn) => (sn.flow ?? 'bidi') === 'bidi');
          if (!own) {
            throw new CommandError(
              `"${a.catalogId}" cannot attach with flow=${wantFlow} onto ${target.object3D.name} (flow=${target.flow ?? 'bidi'})`,
              { ownSnaps: fits.map((sn) => ({ snapName: sn.nodeName, flow: sn.flow ?? 'bidi' })) },
            );
          }
          ownSnapName = own.nodeName;
        }
        ownFlow = idx.snaps.find((sn) => sn.nodeName === ownSnapName)?.flow ?? 'bidi';
      } else if (a.ownSnapName != null) {
        throw new CommandError('Cannot validate ownSnapName: the asset snap index is unavailable');
      }
    }
    if (ctx.isCurrent?.() === false) throw new CommandError('The active document changed', undefined, 'stale');
    const stillFree = attachSnap(ctx, planner, a);
    if ('error' in stillFree) throw new CommandError(stillFree.error);
    const newId = await asOneStep(`Attach ${entry.name}`, () => planner.placeAtSnap(entry, target, ownSnapName));
    if (!newId) throw new CommandError('Placement rejected (snap occupied, non-uniform scale, or own-snap not found)');
    return {
      id: newId,
      catalogId: entry.id,
      attachedTo: { placementId: a.targetId, snapName: target.object3D.name, typeId: target.typeId },
      ownSnapName,
      // What the NEW part does relative to the target.
      ...(ownFlow ? { flow: ownFlow === 'out' ? 'in' : ownFlow === 'in' ? 'out' : 'bidi' } : {}),
    };
  },
};

export const detach: CommandImpl<DetachArgs, Record<string, unknown>> = {
  resolveArgs: (ctx, a) => {
    const root = plannerOf(ctx)?.getPlacedRootById(a.targetId);
    if (!root) throw new CommandError(noPlacement(a.targetId));
    const picked = commandSnap(ctx, root, a, true);
    if (!('socket' in picked)) throw new CommandError('error' in picked ? picked.error : 'Target is not a socket');
    return { targetId: a.targetId, targetSnapName: picked.socket.name, socketAddress: socketOverrideTarget(ctx, picked.socket).absolute };
  },
  enabled: (ctx, a) => {
    if (!plannerOf(ctx)) return { reason: PLANNER_UNAVAILABLE };
    const refusal = socketWriteRefusal(ctx);
    if (refusal) return { reason: refusal };
    const root = plannerOf(ctx)?.getPlacedRootById(String(a?.targetId ?? ''));
    if (!root) return { reason: noPlacement(String(a?.targetId ?? '')) };
    const picked = commandSnap(ctx, root, a, true);
    if (!('socket' in picked)) return { reason: 'error' in picked ? picked.error : 'Target is not a socket' };
    return getAssetReference(picked.socket) ? true : { reason: 'The socket is already empty' };
  },
  run: async (ctx, a) => {
    const root = plannerOf(ctx)!.getPlacedRootById(a.targetId)!;
    const picked = commandSnap(ctx, root, a, true);
    if (!('socket' in picked)) throw new CommandError('Target is not a socket');
    return writeSocketValue(ctx, picked.socket, {}, 'Detach tool');
  },
};

