// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { NodeRegistry } from './rv-node-registry';
import type { RvConnection } from './rv-connection-registry';
import { parseNodeAddress } from './rv-node-id';

/** Op-log endpoints are addresses; legacy ops still carry registry paths. */
export function isConnectionAddress(value: unknown): value is string {
  return typeof value === 'string' && /^(?:[^/#]+\/)*[^/#]*#[^/#]+$/.test(value);
}

/** Only the live registry uses paths. An unresolved address stays unresolved. */
export function connectionForRuntime(connection: RvConnection, registry: NodeRegistry | null): RvConnection {
  const endpoint = (value: string): string => {
    if (!isConnectionAddress(value) || !registry) return value;
    const { nodeId, occurrence } = parseNodeAddress(value);
    const node = registry.getNodeByAddress(nodeId, occurrence);
    return (node && registry.getPathForNode(node)) || value;
  };
  return { ...connection, source: endpoint(connection.source), target: endpoint(connection.target) };
}
