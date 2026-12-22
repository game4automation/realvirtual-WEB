// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { Object3D } from 'three';
import { parseNodeAddress } from './rv-node-id';
import type { NodeRegistry } from './rv-node-registry';

/** Typed input only. Runtime keys such as __mu#3 have no document identity.
 * A missing address must never reach the path guessing stages. */
export function resolveNodeInput(
  registry: Pick<NodeRegistry, 'getNodeExact' | 'getNodeByAddress' | 'findNodeForUser'>,
  input: string,
): Object3D | null {
  const exact = registry.getNodeExact(input);
  if (exact) return exact;
  if (input.includes('#')) {
    const { nodeId, occurrence } = parseNodeAddress(input);
    return registry.getNodeByAddress(nodeId, occurrence);
  }
  return registry.findNodeForUser(input)?.node ?? null;
}
