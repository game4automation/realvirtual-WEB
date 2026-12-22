// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * Type declarations for `_node-heap.mjs` so the Node test suite type-checks
 * without enabling `allowJs`. Keep in sync with the runtime exports.
 */

export function heapMbFromPackageJson(pkg: { scripts?: Record<string, string> }): number;

export function typecheckHeapMb(packageJsonUrl: URL | string): number;

export function nodeOptionsTokens(value: string): string[];

export function withHeapNodeOptions(existing: string | undefined, heapMb: number): string;
