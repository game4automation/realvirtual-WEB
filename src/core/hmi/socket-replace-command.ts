// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { isReleased } from '../rv-release-gate';
import type { Object3D } from 'three';
import { CommandError, type CommandContext, type CommandImpl } from './rv-command-registry';
import { bindEditTarget, getActiveEditTarget } from './rv-edit-target';
import { getAssetReference } from '../engine/rv-asset-reference';
import { isAssetSocket, socketCounterSnap, socketCounterSnapRefusal } from '../engine/rv-asset-socket';
import { snapTypeOf, toolRootOf } from '../engine/rv-placement-sockets';
import { parseNodeAddress } from '../engine/rv-node-id';
import { admitSocketValue, loadSocketEntry, socketOverrideTarget, socketToolReference, socketContentRefusal, socketWriteRefusal, writeSocketValue } from '../engine/rv-socket-service';
import { swapRebinders, type SwapContext } from '../engine/rv-swap-rebinder-registry';
import { LIBRARY_PROJECTS_PROVIDER_ID, resolveDocumentRef } from '../library/library-origin';
import { getLibrarySource } from '../library/library-source-registry';
import type { LibraryCatalogEntry } from '../library/library-types';
import { clearProblem, reportProblem } from './problems-store';

export interface DefaultTcpArgs { path: string; value: boolean }

// fix-2 #7: Default is unique per tool (toolRootOf), so a document holding two tools keeps
// the other tool's Default. The tool rule is shared with the provider (fix-3 #6).

function defaultChanges(ctx: CommandContext, args: DefaultTcpArgs) {
  const target = getActiveEditTarget();
  if (!target.available || target.persistsTo === 'none' || target.persistsTo === 'variant') return 'Open an editable tool document.';
  if (target.persistsTo !== 'asset') {
    const refusal = socketWriteRefusal(ctx);
    if (refusal) return refusal;
  }
  const registry = ctx.viewer.registry;
  const selected = registry?.getNode(args.path);
  const marker = selected?.userData.realvirtual?.ToolTcp;
  if (!registry || !selected || !marker || typeof args.value !== 'boolean') return 'Select a ToolTcp and a boolean default value.';
  if (registry.docOccurrenceOf(selected)) return 'Edit the default in the tool document.';
  const changes: { path: string; previous: unknown; value: boolean }[] = [];
  if (args.value) {
    if (snapTypeOf(selected) !== 'robottcp') return 'A default TCP must be on a robottcp snap.';
    const tool = toolRootOf(registry, selected);
    registry.forEachNode((path, node) => {
      if (node !== selected && node.userData.realvirtual?.ToolTcp?.Default === true
        && registry.docOccurrenceOf(node) === registry.docOccurrenceOf(selected) && toolRootOf(registry, node) === tool)
        changes.push({ path, previous: true, value: false });
    });
  }
  if (marker.Default !== args.value) changes.push({ path: args.path, previous: marker.Default, value: args.value });
  return changes;
}

export const setDefaultTcp: CommandImpl<DefaultTcpArgs, Record<string, unknown>> = {
  resolveArgs: (_ctx, args) => ({ path: args.path, value: args.value }),
  enabled: (ctx, args) => {
    const changes = defaultChanges(ctx, args);
    return typeof changes === 'string' ? { reason: changes } : true;
  },
  run: async (ctx, args) => {
    const target = bindEditTarget(getActiveEditTarget());
    const document = target.documentKey;
    await target.withTransaction('Set default tool TCP', async () => {
      const changes = defaultChanges(ctx, args);
      if (typeof changes === 'string') throw new CommandError(changes, undefined, 'disabled');
      for (const change of changes) {
        if (ctx.isCurrent?.() === false || document !== getActiveEditTarget().documentKey)
          throw new CommandError('The tool document changed.', undefined, 'stale');
        if (target.setFieldAsync) await target.setFieldAsync(change.path, 'ToolTcp', 'Default', change.value, change.previous);
        else await target.setField(change.path, 'ToolTcp', 'Default', change.value, change.previous);
      }
    });
    return { ok: true };
  },
};

export interface SocketReplaceArgs {
  clearActiveTcp?: boolean;
  socketAddress: string;
  catalogId: string;
  providerId?: string | null;
  sourceId?: string | null;
  libraryProjectId?: string | null;
}

function socketOf(ctx: CommandContext, address: string): Object3D | null {
  if (!address?.includes('#')) return null;
  const parsed = parseNodeAddress(address);
  const node = ctx.viewer.registry?.getNodeByAddress(parsed.nodeId, parsed.occurrence);
  return node && isAssetSocket(node) ? node : null;
}

export function entryOf(args: Pick<SocketReplaceArgs, 'catalogId' | 'providerId' | 'sourceId' | 'libraryProjectId'>): { entry: LibraryCatalogEntry; providerId: string; sourceId: string } | null {
  if (args.providerId || args.sourceId || args.libraryProjectId) {
    const providerId = args.providerId ?? (args.libraryProjectId ? LIBRARY_PROJECTS_PROVIDER_ID : null);
    const sourceId = args.sourceId ?? args.libraryProjectId;
    if (!providerId || !sourceId) return null;
    const source = getLibrarySource(providerId, sourceId);
    if (!source?.loaded || source.hidden === true) return null;
    const entry = source.getEntry(args.catalogId);
    return entry ? { entry, providerId, sourceId } : null;
  }
  const resolved = resolveDocumentRef({ catalogId: args.catalogId }, null);
  if (!('hit' in resolved) || resolved.hit.registered.source.hidden === true) return null;
  return { entry: resolved.hit.entry, providerId: resolved.hit.registered.providerId, sourceId: resolved.hit.registered.source.id };
}

// Independent swaps in one document must not become nested transactions.
const pending = new WeakMap<object, Promise<unknown>>();

export const socketReplace: CommandImpl<SocketReplaceArgs, Record<string, unknown>> = {
  resolveArgs: (_ctx, args) => {
    const selected = entryOf(args);
    if (!selected) throw new CommandError(`No placeable catalog entry "${args.catalogId}"`, undefined, 'disabled');
    return { socketAddress: args.socketAddress, catalogId: selected.entry.documentId ?? selected.entry.id,
      providerId: selected.providerId, sourceId: selected.sourceId, libraryProjectId: null,
      ...(args.clearActiveTcp === undefined ? {} : { clearActiveTcp: args.clearActiveTcp }) };
  },
  enabled: (ctx, args) => {
    const refusal = socketWriteRefusal(ctx);
    if (refusal) return { reason: refusal };
    if (args?.clearActiveTcp !== undefined && (!isReleased('robot.namedTcps') || typeof args.clearActiveTcp !== 'boolean'))
      return { reason: 'clearActiveTcp requires named TCPs and a boolean value.' };
    const socket = socketOf(ctx, args?.socketAddress);
    if (!socket) return { reason: 'The socketAddress must name an indexed AssetSocket' };
    const blocked = socketContentRefusal(socket);
    if (blocked) return { reason: blocked };
    return entryOf(args) ? true : { reason: `No placeable catalog entry "${args.catalogId}"` };
  },
  run: async (ctx, args) => {
    const target = bindEditTarget(getActiveEditTarget());
    const document = target.documentKey;
    const key = document ?? target;
    const run = async () => {
      const current = () => {
        if (ctx.isCurrent?.() === false || document !== getActiveEditTarget().documentKey) {
          throw new CommandError('The document changed before the socket replacement', undefined, 'stale');
        }
        const refusal = socketWriteRefusal(ctx);
        if (refusal) throw new CommandError(refusal, undefined, 'disabled');
      };
      current();
      const socket = socketOf(ctx, args.socketAddress);
      const selected = entryOf(args);
      if (!socket || !selected) throw new CommandError('The socket or catalog entry is no longer available', undefined, 'disabled');
      const blocked = socketContentRefusal(socket);
      if (blocked) throw new CommandError(blocked, undefined, 'disabled');
      const oldRef = getAssetReference(socket);
      const old = oldRef ? { ...structuredClone(oldRef) } : null;
      const before = JSON.stringify(old);
      const problemId = `socket-replace-load-failed:${args.socketAddress}`;
      let baked;
      try { baked = await loadSocketEntry(ctx, selected.entry); }
      catch (error) {
        reportProblem({ id: problemId, code: 'socket-replace-load-failed', severity: 'error',
          title: 'Socket replacement could not load the tool', detail: String(error),
          nodePath: ctx.viewer.registry?.getPathForNode(socket) ?? undefined });
        throw error;
      }
      current();
      const counter = socketCounterSnap(socket, baked.template);
      const refusal = !counter ? `"${selected.entry.id}" has no counter-snap matching the socket's Accepts` : socketCounterSnapRefusal(counter);
      if (refusal) throw new CommandError(refusal, undefined, 'disabled');
      const value = socketToolReference(ctx, socket, selected.entry);
      admitSocketValue(ctx, socket, value, target);
      const rebinders = swapRebinders();
      const swap: SwapContext = { command: ctx, target, socket, socketAddress: args.socketAddress,
        old: { reference: old, template: ctx.viewer.placements.instanceOf(socket)?.baked.template ?? null },
        next: { reference: value, template: baked.template, baked } };
      for (const rebinder of rebinders) {
        const reason = await rebinder.preflight(swap.old, swap.next, swap);
        if (reason) throw new CommandError(reason, undefined, 'disabled');
        current();
      }
      const own = !parseNodeAddress(args.socketAddress).occurrence;
      const outer = own ? null : socketOverrideTarget(ctx, socket).outer;
      let result: Record<string, unknown> = {};
      let removed = false;
      const publish = () => {
        clearProblem(problemId);
        for (const id of swap.clearProblems ?? []) clearProblem(id);
        for (const problem of swap.problems ?? []) reportProblem(problem);
        ctx.viewer.emit('socket-swap-completed', { socketAddress: args.socketAddress, oldRef: old, newRef: value });
      };
      // plan-2596 (A2): the publication belongs to THIS transaction's commit. Registered inside it,
      // never after the resolve, where the next admitted transaction is someone else's whose abort
      // would drop it. A top-level commit is published after the swap flag cleared, as before.
      let committed = false, resolved = false;
      try {
        await ctx.viewer.placements.runSocketSwapTransaction(() => target.withTransaction(`Replace ${selected.entry.name}`, async () => {
          current();
          if (JSON.stringify(getAssetReference(socket)) !== before) throw new CommandError('The socket changed during preflight', undefined, 'stale');
          const clear = args.clearActiveTcp === true;
          if (clear && !isReleased('robot.namedTcps')) throw new CommandError('Named TCPs are unavailable', undefined, 'disabled');
          admitSocketValue(ctx, socket, value, target, clear);
          removed = true;
          ctx.viewer.placements.removeSocketContent(socket);
          await ctx.viewer.placements.prepareSocketSwap(outer ? [outer, socket] : [socket], async () => {
            for (const rebinder of rebinders) { await rebinder.prepare(swap); current(); }
          });
          let recorded = false;
          result = await writeSocketValue(ctx, socket, value, `Replace ${selected.entry.name}`, target, () => { recorded = true; }, clear);
          // plan-2596 (P1 fix 1, commands-mcp 3): only a swap the document RECORDED is one. A write it
          // dropped (a load or replace took it meanwhile) is refused here; the catch below puts the
          // removed content back, and nothing is published.
          if (!recorded) {
            throw new CommandError('The document did not record the socket replacement (it is being loaded or replaced); nothing was changed',
              undefined, 'stale');
          }
          current();
          for (const rebinder of rebinders) { await rebinder.apply(swap); current(); }
          target.afterTransactionCommit?.(() => { if (resolved) publish(); else committed = true; });
        }));
      } catch (error) {
        // A prepare may fail before the socket op exists. Restore that runtime too.
        if (removed && !ctx.viewer.placements.isSocketContentCurrent(socket)
          && ctx.isCurrent?.() !== false && document === getActiveEditTarget().documentKey) {
          if (outer) await ctx.viewer.placements.reconcile(outer);
          else await ctx.viewer.placements.reconcileSocket(socket);
        }
        throw error;
      }
      resolved = true;
      if (committed || !target.afterTransactionCommit) publish();
      return { ...result, ...swap.result };
    };
    const job = (pending.get(key) ?? Promise.resolve()).catch(() => undefined).then(run);
    pending.set(key, job);
    try { return await job; }
    finally { if (pending.get(key) === job) pending.delete(key); }
  },
};
