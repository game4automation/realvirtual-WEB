// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

export interface Baseline {
  limit: number;
  tolerance: number;
  takenAt: Record<string, unknown>;
  files: Record<string, number>;
}

export declare const LIMIT: 2000;
export declare const MAX_STALE_SHRINK: 200;
export declare function countLines(text: string): number;
export declare function listCandidateFiles(repoRoot: string): string[];
export declare function measure(repoRoot: string, limit?: number): Record<string, number>;
export declare function compare(baseline: Baseline, measured: Record<string, number>): string[];
