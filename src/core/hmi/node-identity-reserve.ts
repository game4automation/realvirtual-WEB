// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import type { Object3D } from 'three';
import type { NodeRegistry } from '../engine/rv-node-registry';
import { newNodeId } from '../engine/rv-node-id';
import { CommandError } from './rv-command-registry';

export interface NodeCreationIdentity {
  nodeId: string;
  /** Domain commands may supply their replay refusal code. */
  occupiedCode?: string;
}

/** A reservation is a value, never an index entry or an edit (node-identity 5/7/12). */
export function reserveNodeId(
  registry: NodeRegistry,
  documentRoot: Object3D | null,
  supplied?: string,
  occupiedCode = 'node-identity-taken',
): string {
  const nodeId = supplied === undefined ? newNodeId() : supplied;
  if (typeof nodeId !== 'string' || !nodeId || /[/#\u0000]/.test(nodeId)) {
    throw new CommandError('Invalid nodeId', undefined, 'invalid-args');
  }
  const occurrence = documentRoot ? registry.docOccurrenceOf(documentRoot) : null;
  if (occurrence === null) throw new CommandError('The document identity is unavailable', undefined, 'unavailable');
  if (registry.getNodeByAddress(nodeId, occurrence)) {
    throw new CommandError(`${occupiedCode}: NodeId '${nodeId}' is already present in this document`,
      { code: occupiedCode, nodeId }, 'refused');
  }
  return nodeId;
}
