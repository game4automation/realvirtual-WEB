// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { Object3D } from 'three';
import { isAssetSocket } from './rv-asset-socket';
import { NodeRegistry } from './rv-node-registry';
import { reportProblem } from '../hmi/problems-store';

/** Once on the decoded document, before prepare/bake/grafting. No facts survive it. */
export function reportNonLeafSockets(root: Object3D): void {
  root.traverse(node => {
    if (!isAssetSocket(node)) return;
    const offender = node.children.length ? `child "${node.children[0].name}"`
      : (node as Object3D & { isMesh?: boolean }).isMesh ? 'own mesh' : null;
    if (!offender) return;
    const path = NodeRegistry.computeNodePath(node);
    reportProblem({ id: `socket-not-empty:${node.uuid}`, severity: 'error', code: 'socket-not-empty',
      title: 'Socket is not empty', nodePath: path,
      detail: `Socket "${path}" must be a leaf (no children, no mesh); found ${offender}. `
        + 'These authored children are treated as tool content and are lost on save, so they must be moved out of the socket.',
    });
  });
}
