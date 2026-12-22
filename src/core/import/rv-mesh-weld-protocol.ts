// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/** Wire protocol between rv-mesh-weld-client and rv-mesh-weld-worker (plan-783). */

import type { ClosedWeldStats } from './rv-glb-closed-weld';

export interface WeldWorkerRequest {
  id: number;
  /** A COPY of the caller's bytes (transferred). */
  glb: ArrayBuffer;
}

export type WeldWorkerResponse =
  | { id: number; type: 'beat' }
  | { id: number; type: 'done'; ok: true; glb: ArrayBuffer; stats: ClosedWeldStats }
  | {
    id: number;
    type: 'done';
    ok: false;
    reason: string;
    /** The kernel trapped: latch WASM off for the session. */
    trap?: boolean;
    /** ABI/algorithm mismatch: latch off. */
    abi?: boolean;
    /** Lossless weld done in the worker (kernel unavailable). */
    fallbackGlb?: ArrayBuffer;
  };
