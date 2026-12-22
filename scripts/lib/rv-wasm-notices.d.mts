// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { ThirdPartyComponent } from './rv-third-party-notices.mjs';

export interface WasmCrate { name: string; version: string; source: string }
export interface WasmNotices {
  registerAssetOrigin(fileName: string, sourcePath: string): void;
  recordModule(id: string, cleanModuleId: (id: string) => string | null): void;
  recordBundle(bundle: Record<string, {
    type: string; fileName?: string; source?: string | Uint8Array;
    modules?: Record<string, unknown>; originalFileNames?: string[];
  }>, options: { rootDir: string; cleanModuleId: (id: string) => string | null }): void;
  collect(options: {
    components: Array<Pick<ThirdPartyComponent, 'name' | 'version' | 'origin'>>;
    problems: string[];
    packageRootOf: (path: string) => string | null;
    firstPartyNames: Set<string>;
    manual: Array<Record<string, unknown>>;
    licenseTextsDir?: string;
  }): ThirdPartyComponent[];
  sourcePaths(): string[];
  validateRendered(text: string): string[];
}
export function createWasmNotices(): WasmNotices;
export function componentsFromWasmSidecar(path: string, options?: { licenseTextsDir?: string }): ThirdPartyComponent[];
export function validateWasmCrates(text: string, expected: WasmCrate[]): string[];
