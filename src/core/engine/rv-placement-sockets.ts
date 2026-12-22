// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/** Live socket reconciliation, shared with on-demand tool readers. */
import type { Object3D } from 'three';
import type { PlacementInstance } from './rv-bake-registry';
import { assetReferenceIdentityKey, getAssetReference, getAssetOverrides, RV_ASSET_REFERENCE_KEY } from './rv-asset-reference';
import { fieldReferenceContext, setFieldReferenceContext } from './rv-reference-context';
import { isReleased } from '../rv-release-gate';
import { childOccurrence } from './rv-node-id';
import { identityIdOf } from './rv-decode-identity';
import { isMissingReferencePlaceholder } from './rv-missing-reference-placeholder';
import type { PlacementInstancer, MaterializeSpec, DeferredPlacementHooks, DeferredPlacementEntry } from './rv-placement-instancer';
import { walkSocketNodes } from './rv-placement-reference-scan';
import { clearPlacementPlaceholders } from './rv-missing-reference-placeholder';
import { RV_ORIG_NAME_KEY } from './rv-authored-keys';
import { parseSnapName } from '../connect/snap-name-parser';
import type { PlacementLoad } from './rv-placement-load';

/** Owner and value shape of an AssetSocket.ActiveTcp write (node-identity 14). Which TCPs a
 *  tool offers is derived in one place, the provider (`availableTcps`); the picker takes its
 *  candidates from there (fix-2 #8). Shared by the write rule and the op-level guard (fix-3 #6). */
export function activeTcpShapeRefusal(value: unknown, context?: { registry: { docOccurrenceOf(node: Object3D): string | null }; node: Object3D },
  suppliesTool = false): string | undefined {
  if (!context) return 'tool-tcp-context-unavailable: The socket document is unavailable.';
  const { node, registry } = context;
  const { owner } = socketToolOwnership(node, registry.docOccurrenceOf(node));
  if (owner && !suppliesTool) return 'tool-tcp-selection-foreign: Edit ActiveTcp in the document supplying the tool (' + owner + ').';
  if (value == null) return;
  const ref = value as { address?: unknown; type?: unknown; componentType?: unknown };
  if (ref.type !== 'ComponentReference' || ref.componentType !== 'ToolTcp' || typeof ref.address !== 'string'
      || !/^[^#]*#[^/#]+$/.test(ref.address)) return 'ActiveTcp requires a ToolTcp component address.';
}

/** Snap type of a node; a loader-deduplicated label keeps its authored type. */
export function snapTypeOf(node: Object3D): string | undefined {
  const original = node.userData[RV_ORIG_NAME_KEY];
  return parseSnapName(typeof original === 'string' ? original : node.name)?.typeId;
}

/** The one tool rule (plan-2807 fix-2 #7, fix-3 #6): a tool is the subtree whose mount face
 *  (a robotflange snap) is a direct child, within the node's document occurrence. Without
 *  one, the whole document is the tool (null). Default is unique per tool: layout.setDefaultTcp
 *  and the provider's tool-tcp-multiple-default both use this. */
export function toolRootOf(registry: { docOccurrenceOf(node: Object3D): string | null }, node: Object3D): Object3D | null {
  const occurrence = registry.docOccurrenceOf(node);
  for (let parent = node.parent; parent && registry.docOccurrenceOf(parent) === occurrence; parent = parent.parent)
    if (parent.children.some(child => snapTypeOf(child) === 'robotflange')) return parent;
  return null;
}

/** The identity field is patched with its storing occurrence, even when two
 * occurrences use the same asset id. An enabled-only patch never takes ownership. */
export function socketToolOwnership(node: Object3D, documentOccurrence: string | null) {
  const local = documentOccurrence ?? '';
  const ref = getAssetReference(node);
  const identity = ref?.assetId ? 'assetId' : 'path';
  const owner = fieldReferenceContext(node, 'AssetReference', identity)?.occurrence ?? local;
  const selectionOwner = fieldReferenceContext(node, 'AssetSocket', 'ActiveTcp')?.occurrence ?? local;
  return { owner, selectionOwner, foreign: node.userData.realvirtual?.AssetSocket?.ActiveTcp != null && owner !== selectionOwner };
}

/** Reference identity for attach/detach reconciliation. Switch edits use their awaited command. */
export function runtimePlacementReferenceKey(node: Object3D): string {
  // An enabled-only edit is refused by generic writers and op executors with
  // placement-enabled-command-required; placement.setEnabled owns its transaction.
  return assetReferenceIdentityKey(node.userData.realvirtual?.AssetReference);
}

interface SocketReconcileContext {
  placements: PlacementInstancer;
  materializations: WeakMap<PlacementInstance, { spec: MaterializeSpec; hooks?: DeferredPlacementHooks }>;
  socketReferences: WeakMap<Object3D, string>;
  deferredEntries: Map<Object3D, DeferredPlacementEntry>;
  unresolved: Map<string, { entry: DeferredPlacementEntry }>;
  applyOverrides(instance: PlacementInstance, spec: MaterializeSpec): void;
  queueNested(instance: PlacementInstance, spec: MaterializeSpec, hooks: DeferredPlacementHooks | undefined, nodes: Object3D[]): void;
  clearUnresolved(): void;
  /** Release counts and parametric reservations through the occurrence owner. */
  load: PlacementLoad;
  onReresolve?: (entry: DeferredPlacementEntry) => void;
  unmaterialize?: (entry: DeferredPlacementEntry) => void;
}

/** Socket removal invalidates recipes and queued requests, including disabled tools. */
function discard(ctx: SocketReconcileContext, entry: DeferredPlacementEntry): void {
  for (const [node, child] of ctx.deferredEntries) {
    if (child.occurrence !== entry.occurrence && !child.occurrence.startsWith(entry.occurrence + '/')) continue;
    ctx.load.uncount(child); ctx.deferredEntries.delete(node); ctx.load._data.delete(node);
    ctx.load.runtime?.discard(node);
  }
}

export async function reconcileSockets(referenceNode: Object3D, ctx: SocketReconcileContext): Promise<Object3D[]> {
  const instances = ctx.placements.bakeRegistry.instanceRootsUnder(referenceNode).reverse()
    .map((root) => ctx.placements.instanceOf(root)!);
  // Snapshot BEFORE routing any updated outer overrides into deeper instances.
  const scans = instances.flatMap((instance) => {
    const context = ctx.materializations.get(instance);
    if (!context) return [];
    const sockets = walkSocketNodes(instance.baked.template).flatMap((template) => {
      const node = instance.nodeOf.get(template);
      return node ? [{ template, node, before: ctx.socketReferences.get(node) ?? runtimePlacementReferenceKey(node) }] : [];
    });
    return [{ instance, context, sockets }];
  });
  // Recompute from authored values + LIVE outer extras, using the same precedence
  // and routing as initial materialisation. Reset only reference values, no TRS.
  for (const { sockets } of scans) for (const { template, node } of sockets) {
    const rv = node.userData.realvirtual ??= {};
    const authored = template.userData?.realvirtual?.[RV_ASSET_REFERENCE_KEY];
    if (isReleased('robot.namedTcps')) {
      // Restore both sides of the relation before replaying live layers. An
      // identical asset id can still have changed its storing occurrence.
      for (const field of Object.keys(rv[RV_ASSET_REFERENCE_KEY] ?? {})) {
        setFieldReferenceContext(node, RV_ASSET_REFERENCE_KEY, field);
      }
      const socket = rv.AssetSocket;
      if (socket && typeof socket === 'object' && !Array.isArray(socket)) {
        setFieldReferenceContext(node, 'AssetSocket', 'ActiveTcp');
        const selection = template.userData?.realvirtual?.AssetSocket?.ActiveTcp;
        if (selection === undefined) delete socket.ActiveTcp;
        else socket.ActiveTcp = structuredClone(selection);
      }
    }
    if (authored === undefined) delete rv[RV_ASSET_REFERENCE_KEY];
    else rv[RV_ASSET_REFERENCE_KEY] = JSON.parse(JSON.stringify(authored));
  }
  const apply = (): void => {
    for (const { instance, context } of scans) {
      if (instance.released) continue;
      const entry = ctx.deferredEntries.get(instance.root);
      const overrides = getAssetOverrides(instance.root)
        ?? (entry ? context.hooks?.overridesOf?.(entry) : undefined) ?? null;
      ctx.applyOverrides(instance, { ...context.spec, overrides });
    }
  };
  apply();
  const changed = scans.map((scan) => ({ ...scan, nodes: scan.sockets
    .filter(({ node, before }) => before !== runtimePlacementReferenceKey(node))
    .map(({ node }) => node) }));
  for (const { instance, nodes } of changed) {
    if (instance.released) continue;
    for (const node of nodes) {
      const segment = identityIdOf(node);
      if (!segment) continue;
      const context = ctx.materializations.get(instance)!;
      const occurrence = childOccurrence(context.spec.occurrence ?? context.spec.id, segment);
      const previous = ctx.deferredEntries.get(node);
      const entry: DeferredPlacementEntry = previous ?? {
        node, id: occurrence, occurrence, label: node.name, ref: { catalogId: '' },
      };
      // Remove the old subtree from the load's budget, including failed entries.
      // Repeated attach/detach must not eventually consume the placement cap.
      // A disabled tool is remembered for switching but is not deferred or live.
      // Invalidate its recipe as well before discovering any replacement.
      discard(ctx, entry);
      for (const [root, oldEntry] of ctx.deferredEntries) {
        let under = false;
        for (let cur: Object3D | null = root; cur; cur = cur.parent) if (cur === node) { under = true; break; }
        if (!under) continue;
        discard(ctx, oldEntry);
        ctx.deferredEntries.delete(root);
      }
      for (const [id, unresolved] of ctx.unresolved) {
        if (id === occurrence || id.startsWith(occurrence + '/')) {
          ctx.onReresolve?.(unresolved.entry);
          ctx.unresolved.delete(id);
        }
      }
      if (ctx.unresolved.size === 0) ctx.clearUnresolved();
      if (previous || ctx.placements.instanceOf(node) || node.children.some(isMissingReferencePlaceholder)) {
        ctx.unmaterialize?.(entry);
      }
      // Standalone instancers have no host runtime; host teardown may already
      // have released these instances through the very same method.
      ctx.placements.release(node);
      clearPlacementPlaceholders(node);
      // An empty socket belongs solely to its containing asset again. A stale
      // nested-root stamp would still classify it as a reference/signal scope.
      delete node.userData._layoutNestedOf;
      delete node.userData._layoutNestedId;
      delete node.userData._rvPlacementPending;
      // A failed prepare must still rediscover the restored old value on rollback.
      ctx.socketReferences.set(node, '');
      ctx.onReresolve?.(entry);
    }
  }
  // Release drops routed entries into removed occurrences. Derive them again
  // from surviving owners before any replacement is queued.
  apply();
  for (const { instance, context, nodes } of changed) {
    if (!instance.released && nodes.length > 0) ctx.queueNested(instance, context.spec, context.hooks, nodes);
  }
  return changed.flatMap(scan => scan.nodes);
}
