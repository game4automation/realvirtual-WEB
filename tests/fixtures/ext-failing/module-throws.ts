// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * Example customer extension whose module evaluation throws (plan-2329 test fixture).
 * The loader must turn this into ONE Problems entry and register nothing from it.
 */

import type { RVExtensionPluginFactory } from '@rv/core/rv-extension-loader';

function failAtImport(): void {
  throw new Error('example extension: module evaluation failed');
}
failAtImport();

export const plugins: readonly RVExtensionPluginFactory[] = [
  () => ({ id: 'never-registered' }),
];
