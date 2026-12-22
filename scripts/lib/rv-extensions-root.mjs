// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * rv-extensions-root.mjs — where the customer extension folder lives (plan-2329).
 *
 * ONE resolver for every consumer of the `@rv-ext` seam: the Vite alias, the bare-import
 * resolver for files inside the folder, `server.fs.allow`, the HMR full-reload rule and the
 * static import graph of the guard tests. A second copy is how one of them goes stale.
 *
 * Order (first hit wins):
 *  1. `RV_EXTENSIONS_DIR` — an explicit override. Resolved against the Vite root. It must
 *     contain `index.ts` / `index.tsx`; an override that does not is an ERROR, never a silent
 *     fall back to the stub (an explicit setting that resolves to nothing must say so).
 *  2. `<viteRoot>/../extensions` — the customer workspace layout: `realvirtual-web/` (Vite root),
 *     `realvirtual-web-pro/`, `projects/` and `extensions/` are siblings.
 *  3. `<viteRoot>/extensions` — a plain checkout of the public repository.
 *  4. none — `@rv-ext` resolves to the typed stub `src/ext-stubs/` (no extension).
 *
 * A default candidate folder WITHOUT an entry file is skipped and listed in `ignored`, so the
 * caller can warn; it is not an extension.
 */

import { existsSync } from 'node:fs';
import { resolve } from 'node:path';

/** Entry file names probed inside an extension folder, in this order. */
export const EXTENSION_ENTRY_FILES = Object.freeze(['index.ts', 'index.tsx']);

/** Environment variable that overrides the extension folder. */
export const EXTENSIONS_DIR_ENV = 'RV_EXTENSIONS_DIR';

function entryOf(dir, exists) {
  for (const name of EXTENSION_ENTRY_FILES) {
    const file = resolve(dir, name);
    if (exists(file)) return file;
  }
  return null;
}

/**
 * Resolve the extension folder for one Vite root.
 *
 * @param {{ viteRoot: string, env?: Record<string, string | undefined>, exists?: (p: string) => boolean }} options
 * @returns {{ root: string | null, entry: string | null, source: 'env' | 'customer-layout' | 'checkout' | 'stub',
 *             stubDir: string, aliasTarget: string, ignored: string[] }}
 */
export function resolveExtensionsRoot({ viteRoot, env = process.env, exists = existsSync }) {
  const stubDir = resolve(viteRoot, 'src', 'ext-stubs');
  const override = env[EXTENSIONS_DIR_ENV];
  if (typeof override === 'string' && override.trim() !== '') {
    const root = resolve(viteRoot, override.trim());
    const entry = entryOf(root, exists);
    if (!entry) {
      throw new Error(`${EXTENSIONS_DIR_ENV}=${override} has no ${EXTENSION_ENTRY_FILES.join(' / ')} `
        + `(resolved to ${root}); unset it or point it at an extension folder`);
    }
    return { root, entry, source: 'env', stubDir, aliasTarget: root, ignored: [] };
  }
  const ignored = [];
  const candidates = [
    ['customer-layout', resolve(viteRoot, '..', 'extensions')],
    ['checkout', resolve(viteRoot, 'extensions')],
  ];
  for (const [source, root] of candidates) {
    if (!exists(root)) continue;
    const entry = entryOf(root, exists);
    if (!entry) { ignored.push(root); continue; }
    return { root, entry, source, stubDir, aliasTarget: root, ignored };
  }
  return { root: null, entry: null, source: 'stub', stubDir, aliasTarget: stubDir, ignored };
}

/** True when `file` lies inside `root` (both absolute; separators and case of the drive normalised). */
export function isInsideExtensions(file, root) {
  if (!root || !file) return false;
  const norm = (p) => p.replace(/\\/g, '/').replace(/^([a-z]):/, (_m, d) => `${d.toUpperCase()}:`);
  const f = norm(file);
  const r = norm(root).replace(/\/$/, '');
  return f === r || f.startsWith(`${r}/`);
}
