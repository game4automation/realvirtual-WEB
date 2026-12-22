// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/** Shared control-slot index for drives and on-demand robot motion readers. */
import type { Object3D } from 'three';
import type { EventEmitter } from '../rv-events';
import type { ViewerEvents } from '../rv-viewer-events';
import { NodeRegistry } from './rv-node-registry';
import { forEachSlotClaim, getSlotWriteRole, slotAuthorityRevision, type SlotId } from './rv-slot-authority';

export type ControlInputAuthority = 'local' | 'live' | 'forced';
export const controlSlotAuthorityWork = { claimIndexes: 0, nodePaths: 0 };
let claimRevision = -1;
let nodePaths = new WeakMap<Object3D, string>();
const driveControls = new Map<string, ControlInputAuthority>();
export function invalidateControlSlotPaths(): void { nodePaths = new WeakMap(); }
export function bindControlSlotPathEvents(events: Pick<EventEmitter<ViewerEvents>, 'on'>): () => void {
  return events.on('editor-structure-changed', invalidateControlSlotPaths);
}
const controls = new Map<string, Map<string, ControlInputAuthority>>();
const allControls = new Map<string, ControlInputAuthority>();

function indexClaim(claims: { readonly forced: boolean; readonly bound: boolean }, id: SlotId): void {
  if (!claims.bound && !claims.forced) return;
  if (getSlotWriteRole(id) === 'feedback') return;
  const [, path, type] = id.split('\u0000');
  const authority = claims.forced ? 'forced' : 'live';
  let types = controls.get(path);
  if (!types) { types = new Map(); controls.set(path, types); }
  if (types.get(type) !== 'forced') types.set(type, authority);
  if (/^Drive(?:_|$)/.test(type) && driveControls.get(path) !== 'forced') driveControls.set(path, authority);
  if (allControls.get(path) !== 'forced') allControls.set(path, authority);
}

/** Includes direct claims without a channel index; feedback never commands motion. */
export function controlSlotAuthorityAt(path: string, componentType?: string): ControlInputAuthority {
  const revision = slotAuthorityRevision();
  if (claimRevision !== revision) {
    controls.clear(); allControls.clear(); driveControls.clear(); invalidateControlSlotPaths(); forEachSlotClaim(indexClaim);
    claimRevision = revision; controlSlotAuthorityWork.claimIndexes++;
  }
  return (componentType ? controls.get(path)?.get(componentType) : allControls.get(path)) ?? 'local';
}

/** Only Drive and Drive_* command slots own this actuator, never co-located sensors. */
export function driveControlSlotAuthority(node: Object3D): ControlInputAuthority {
  controlSlotAuthorityAt(''); // Refresh once per claim revision, before the empty-index fast path.
  if (driveControls.size === 0) return 'local';
  const path = slotPathOf(node);
  return driveControls.get(path) ?? 'local';
}

/** One derived node-path cache for drive and robot control-slot readers. */
export function slotPathOf(node: Object3D): string {
  let path = nodePaths.get(node);
  if (path === undefined) {
    path = NodeRegistry.computeNodePath(node);
    nodePaths.set(node, path); controlSlotAuthorityWork.nodePaths++;
  }
  return path;
}
