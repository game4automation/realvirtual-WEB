// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

export const LFS_POINTER_PREFIX: string;
export function hasLfsFilter(repoRoot: string, path: string): boolean;
export function stageWebDist(workspaceRoot: string, build: { distDir: string }): { provenanceId: string };
export function assertWebDistGuards(workspaceRoot: string, options?: { lfsRepoRoot?: string }): void;
export function assertLfsPointer(repoRoot: string): void;
export function assertBuildProvenance(distDir: string, expected?: Record<string, any>): Record<string, any>;
