// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { Object3D } from 'three';
import { isAssetSocket } from '../engine/rv-asset-socket';

export function socketLeafOffender(node: Object3D): string | null {
  return node.children.length ? `child "${node.children[0].name}"`
    : (node as Object3D & { isMesh?: boolean }).isMesh ? 'its own mesh' : null;
}
export function socketLeafReason(path: string, offender: string): string {
  return `Socket "${path}" must be a leaf (no children, no mesh); found ${offender}.`;
}
export function socketParentRefusal(node: Object3D | null | undefined, path: string): string | null {
  return node && isAssetSocket(node) ? `Cannot add a child under AssetSocket "${path}"; the socket node must be a leaf.` : null;
}

export function socketComponentRefusal(node: Object3D | null | undefined, path: string, type: string): string | null {
  const offender = node && /^AssetSocket(?:_\d+)?$/.test(type)
    ? isAssetSocket(node) ? null : socketLeafOffender(node) : null;
  return offender ? socketLeafReason(path, offender) : null;
}

/** Imports always target the document root; refuse before conversion/cache writes. */
export function assertSocketImportRoot(root: Object3D | null): void {
  const refusal = socketParentRefusal(root, root?.name ?? '');
  if (refusal) throw new Error(refusal);
}

/** UI enablement and dispatch use the same policy as the converged executor. */
export function socketEditorRefusal(
  resolve: (path: string) => Object3D | null, root: Object3D | null,
  args: { parentPath?: string | null; newParentPath?: string | null; path?: string | null; type?: string } = {},
  clone = false,
): string | null {
  if (args.type) return socketComponentRefusal(args.path ? resolve(args.path) : null, args.path ?? '', args.type);
  const path = args.newParentPath ?? args.parentPath;
  const parent = clone && path == null ? (args.path ? resolve(args.path)?.parent : null) : path?.trim() ? resolve(path.trim()) : root;
  return socketParentRefusal(parent, path?.trim() || parent?.name || '');
}
