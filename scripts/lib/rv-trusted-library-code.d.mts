// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import type { TrimmedLibrary } from '../../src/core/project/rv-library-trim-core.mjs';
export const BUILD_TRUSTED_CODE_FILE: string;
export const HOSTED_LIBRARY_PROJECT_ID: 'prj_realvirtual_hosted_library';
export function collectTrustedLibraryCode(library: TrimmedLibrary, keys: Set<string>, options?: {
  git?: (args: string[], cwd: string) => { status: number | null; stdout: string };
}): void;
export function writeBuildTrustedCode(coreRoot: string, keys: Iterable<string>): void;
export function createTrustedLibraryCodeStaging(coreRoot: string, initialKeys?: Iterable<string>): {
  keys: Set<string>;
  write(): void;
};
