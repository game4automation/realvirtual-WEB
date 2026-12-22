// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import { applyAdoptDelta, type AdoptOp } from './rv-asset-identity';
import { readDocuments } from './rv-project-documents';
import type { RvProject } from './rv-project-types';

export type DigestStatOp = Extract<AdoptOp, { op: 'stat' }> & {
  /** Digest batches may only complete the snapshot that was hashed. */
  expectedStat: { sizeBytes: number; mtimeMs?: number };
};

export function applyDigestBatch(project: RvProject, ops: readonly DigestStatOp[]) {
  const rows = new Map((readDocuments(project) ?? []).map(row => [row.id, row]));
  return applyAdoptDelta(project, ops.filter(op => {
    const row = rows.get(op.id);
    return row?.sizeBytes === op.expectedStat.sizeBytes && row.mtimeMs === op.expectedStat.mtimeMs;
  }));
}
