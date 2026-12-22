// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { Object3D } from 'three';

interface Content { token: object | null; revision: number; staged: boolean; depth: number }
const content = new WeakMap<Object3D, Content>();
// Registration and removal alternate, so an odd revision is registered.

/** Reads never allocate state or inspect the scene. */
export function socketContentRoot(node: Object3D): Object3D | null {
  return ((content.get(node)?.revision ?? 0) % 2 === 1) ? node : null;
}
export function socketContentRevision(node: Object3D): number { return content.get(node)?.revision ?? 0; }

/** A materialised instance is pending until its host registers the occurrence. */
export function stageSocketContent(node: Object3D, token: object): void {
  if (!node.userData.realvirtual?.AssetSocket) return;
  const previous = content.get(node);
  if (previous?.token === token) return;
  retireSocketContent(node);
  content.set(node, { token, revision: previous?.revision ?? 0, staged: false, depth: 0 });
}
export function commitSocketContent(node: Object3D): void {
  const s = content.get(node);
  if (!s?.token || s.revision % 2 === 1) return;
  s.staged = true;
  if (s.depth) return;
  s.revision++;
}
/** Unregister and release overlap; a stale instance cannot retire its replacement. */
export function retireSocketContent(node: Object3D, token?: object): void {
  const s = content.get(node);
  if (!s || (token && s.token !== token)) return;
  if (s.revision % 2 === 1) { s.revision++; }
  if (token) s.token = null;
  s.staged = false;
}
/** Publish once, only after the outermost host registration succeeds. */
export function withSocketRegistration<T>(node: Object3D, register: () => T): T {
  const s = content.get(node);
  if (!s || s.revision % 2 === 1) return register();
  s.depth++;
  let result: T;
  try { result = register(); }
  catch (error) {
    s.depth--; s.staged = false;
    throw error;
  }
  if (--s.depth === 0 && s.staged && content.get(node) === s) commitSocketContent(node);
  return result;
}
