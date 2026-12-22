// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/** Record runtime dependencies and original licence files for a browser WASM build. */
export interface WasmDependency {
  name: string;
  version: string;
  license: string;
  copyright: string;
  source: string;
  licenseFiles: string[];
  licenseText?: 'canonical';
  licenseTextReason?: string;
}

export function writeWasmDeps(options: {
  manifestPath: string;
  target: string;
  features?: string;
  noDefaultFeatures?: boolean;
  wasm: string;
}): WasmDependency[];
