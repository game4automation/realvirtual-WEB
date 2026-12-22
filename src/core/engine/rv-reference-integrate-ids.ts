// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * rv-reference-integrate-ids.ts — the FROZEN id derivation of an integrated reference
 * (plan-2492 § 2.3, node-identity rules 3 and 6).
 *
 * PURE: one import (`seedNodeId`, no imports itself, no DOM, no `three`). The rule
 * below must never change — every saved file that carries integrated content stores
 * ids made with it (like the seed rule of plan-769, vector-pinned in
 * `tests/reference-integrate-core.node.test.ts`).
 *
 * `rootId` is ALWAYS the id of the NEAREST integrated root (Gate round 2, rule 10):
 * when a part that already holds integrated content is integrated into `p`, its inner
 * root `b` gets `integratedNodeId(p, b)` and the content below it
 * `integratedNodeId(<that new inner root id>, x)` — never `integratedNodeId(p, <old derived id>)`.
 */
import { seedNodeId } from './rv-node-id-seed.mjs';

/** Id of the node `sourceNodeId` of a library part, integrated below the root `rootId`. Deterministic, pure. */
export function integratedNodeId(rootId: string, sourceNodeId: string): string {
  return seedNodeId(`\u0000integrate\u0000${rootId}\u0000${sourceNodeId}`);
}
