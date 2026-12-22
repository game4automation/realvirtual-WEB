// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { Document, Node } from '@gltf-transform/core';

/** Resolve file-local references by stored identity only (node-identity rules 4, 5). */
export function robotIkAddressPath(doc: Document): (reference: unknown) => string {
  const paths = new Map<string, string>();
  function visit(node: Node, parent: string): void {
    const path = parent ? `${parent}/${node.getName()}` : node.getName();
    const rv = node.getExtras().realvirtual as Record<string, unknown> | undefined;
    const id = rv?.NodeId;
    if (typeof id === 'string') {
      if (paths.has(`#${id}`)) throw new Error(`Ambiguous NodeId: ${id}`);
      paths.set(`#${id}`, path);
    }
    for (const child of node.listChildren()) visit(child, path);
  }
  for (const scene of doc.getRoot().listScenes()) {
    for (const root of scene.listChildren()) visit(root, '');
  }
  return (reference) => {
    const address = reference && typeof reference === 'object'
      ? (reference as Record<string, unknown>).address : undefined;
    const path = typeof address === 'string' ? paths.get(address) : undefined;
    if (path === undefined) throw new Error(`Unresolved RobotIK address: ${String(address)}`);
    return path;
  };
}
