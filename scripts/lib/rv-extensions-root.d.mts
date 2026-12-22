// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

//! Types for scripts/lib/rv-extensions-root.mjs (plan-2329). Sibling declaration file,
//! the established answer in this repo for a .mjs imported from a .ts test.

export declare const EXTENSION_ENTRY_FILES: readonly string[];

export declare const EXTENSIONS_DIR_ENV: 'RV_EXTENSIONS_DIR';

export interface ExtensionsRoot {
  /** The extension folder, or null when none is present (stub). */
  root: string | null;
  /** The entry file inside {@link root}, or null for the stub. */
  entry: string | null;
  /** Which rule produced the result. */
  source: 'env' | 'customer-layout' | 'checkout' | 'stub';
  /** `<viteRoot>/src/ext-stubs`. */
  stubDir: string;
  /** What the `@rv-ext` alias points at: {@link root}, or {@link stubDir}. */
  aliasTarget: string;
  /** Default candidate folders that exist but have no entry file. */
  ignored: string[];
}

export declare function resolveExtensionsRoot(options: {
  viteRoot: string;
  env?: Record<string, string | undefined>;
  exists?: (path: string) => boolean;
}): ExtensionsRoot;

export declare function isInsideExtensions(file: string | null | undefined, root: string | null | undefined): boolean;
