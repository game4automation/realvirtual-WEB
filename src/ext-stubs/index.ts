// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * ext-stubs/index.ts — the typed no-op stub behind `@rv-ext` (plan-2329).
 *
 * When no customer extension folder exists (`extensions/index.ts`, see
 * `scripts/lib/rv-extensions-root.mjs`), Vite and TypeScript resolve `@rv-ext` here.
 * It has the exact shape a real extension entry must have — `plugins`, an array of plugin
 * factories — and registers nothing. Type imports only: this file carries no code into
 * any chunk beyond the empty array.
 */

import type { RVExtensionPluginFactory } from '../core/rv-extension-loader';

/** No customer extension: no plugin factories. */
export const plugins: readonly RVExtensionPluginFactory[] = [];
