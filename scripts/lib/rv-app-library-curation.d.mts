// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import type { TrimManifest } from '../../src/core/project/rv-library-trim-core.mjs';
import type { DemoProjectsPlan } from '../_demo-projects.mjs';
export const DELIVERED_LIBRARY_CATEGORIES: readonly string[];
export function deliveredAppLibraryManifest(coreRoot: string, opts?: { demo?: boolean }): TrimManifest | null;
export function demoAppLibraryFiles(manifest: TrimManifest | null): string[];
export function assertDemoAppLibrary(plan: DemoProjectsPlan, libraryDir: string, manifest?: TrimManifest | null): void;
export function copyLibraryIntoCore(coreRoot: string, coreOutput: string, opts?: { demo?: boolean }): void;
