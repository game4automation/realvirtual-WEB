// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import type { Object3D } from 'three';
import { isNativeOpeningClosed } from './rv-native-opening-lifecycle';
import { nativeLifecycleHooks } from './rv-native-lifecycle-hooks';

// Creation intent stays in memory and is scoped to the backend, never a file
// field. A byte-seeded create, copy or recovered history never records it.
const emptyCreations = new WeakMap<object, Set<string>>();
const pending = new Map<number, 'empty' | 'saved'>();
let complete: ((openId: number, intent: 'empty' | 'saved') => void) | undefined;

/** Bookkeeping stays synchronous even before the lazy grant store is loaded. */
export function registerNativeDocumentState(handler: NonNullable<typeof complete>): void {
  complete = handler;
  for (const [id, intent] of pending) if (!isNativeOpeningClosed(id)) handler(id, intent);
  pending.clear();
}
function finish(openId: number, intent: 'empty' | 'saved'): void {
  if (isNativeOpeningClosed(openId)) return;
  if (complete) complete(openId, intent);
  // Before the store exists there can be no granted edits to persist. A save
  // must not replace the pending creation intent of a new empty document.
  else if (intent === 'empty') pending.set(openId, intent);
}
export function rememberNewEmptyDocument(backend: object, documentId: string): void {
  let paths = emptyCreations.get(backend);
  if (!paths) emptyCreations.set(backend, paths = new Set());
  paths.add(documentId);
}
export function completeNewEmptyOpening(backend: object | null, documentId: string, root: Object3D | null, openId: number): void {
  if (!backend || !emptyCreations.get(backend)?.delete(documentId)) return;
  // An external replacement between creation and open must not inherit intent.
  if (!root || root.children.length || Object.keys(root.userData.realvirtual ?? {}).some(key => key !== 'NodeId')) return;
  finish(openId, 'empty');
}
export function completeNativeDocumentSave(openId: number): void { finish(openId, 'saved'); }
export function completeGeneratedEmptyOpening(openId: number): void { finish(openId, 'empty'); }
nativeLifecycleHooks.document = { completeNewEmptyOpening, completeGeneratedEmptyOpening, completeNativeDocumentSave };
