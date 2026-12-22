// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

//! A real sourcemap annotation: a comment that STARTS a line — `//# sourceMappingURL=` (JS) or
//! `/*# sourceMappingURL=` (CSS), `@` as the legacy marker. Anchored to the line start because
//! browsers only honour the annotation in that form, and because the TypeScript compiler bundled
//! into Monaco's `ts.worker-*.js` contains the string mid-line as code (its emitter writes
//! `` `//# sourceMappingURL=${url}` ``) — an unanchored match refused every hosted deploy.
const SOURCEMAP_ANNOTATION = /^[ \t]*(?:\/\/|\/\*)[#@][ \t]*sourceMappingURL[ \t]*=/m;
// Inline data maps can also follow minified code on the same line, as CONNECT checks.
const INLINE_DATA_MAP = /sourceMappingURL\s*=\s*data:/i;

//! TypeScript that rides along as a JS STRING: a Vite `?raw` import of a project plugin emits the
//! whole file as one JSON-escaped literal ("...\nexport function registerModelPlugins...\n..."),
//! which none of the checks below sees. The guard blocks deploys and a bundle legitimately carries
//! other code as strings (Monaco's lib.d.ts, the TypeScript worker, script templates), so it looks
//! for what only a MODULE has, not for what only a plugin has: a module statement at the START OF A
//! LINE inside a string (an escaped newline, optional indentation, then `import … from "…"` or an
//! `export` of a function / class / const / let / var / default / `{…}` / `*`), with further escaped
//! newlines around it. That covers a three-line plugin, a helper without the register pair, an
//! indented or destructured export and `export { x as registerModelPlugins }`. Declaration files
//! (`export declare`, `export interface|type|namespace|enum|abstract`, `import type`) do not match.
const LINE_START = /\\n(?: |\\t)*/.source;
const EXPORT_STATEMENT = /export\s+(?:default\b|(?:async\s+)?(?:function\b|class\b|const\b|let\b|var\b)|\{|\*)/.source;
const IMPORT_STATEMENT = /import(?:\s+(?!type\s)(?:[^"'`\n]{0,300}?\sfrom\s*)?)?\s*\\?["']/.source;
const MODULE_STATEMENT = new RegExp(LINE_START + '(?:' + EXPORT_STATEMENT + '|' + IMPORT_STATEMENT + ')', 'g');
const ESCAPED_NEWLINE = '\\n';
const MIN_ESCAPED_NEWLINES_AROUND = 2;
const WINDOW = 1500;

/** Is a module's source (TypeScript, JSX or JavaScript) embedded in this JS text as a string literal? */
export function hasEmbeddedTypeScriptSource(text) {
  if (!text.includes(ESCAPED_NEWLINE)) return false;
  for (const match of text.matchAll(MODULE_STATEMENT)) {
    const around = text.slice(Math.max(0, match.index - WINDOW), match.index + WINDOW);
    if (around.split(ESCAPED_NEWLINE).length - 1 >= MIN_ESCAPED_NEWLINES_AROUND) return true;
  }
  return false;
}

//! Refuses to publish a build output that carries source code: any `.map` (a sourcemap next
//! to a commercial chunk IS the private TypeScript), any `.js`/`.css`/`.html` carrying an
//! inline or external sourcemap annotation (`SOURCEMAP_ANNOTATION`), or any `.ts`/`.tsx` that
//! a copied `public/` folder dragged along.
//!
//! Three independent layers already point the same way — `sourcemap: false` in vite.config.ts,
//! the `delete env.RV_SOURCEMAP` in the demo build env, and the `.map` skip in
//! collectLocalFiles — and that is the reason this one exists: it is the only one that FAILS
//! instead of silently doing the right thing, so a regression in any of the three is loud.
export function assertNoPublishableSource(distDir) {
  const offenders = [];
  const walk = (dir, prefix) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(join(dir, entry.name), rel);
      else {
        let forbidden = /\.(?:map|ts|tsx|mts|cts)$/i.test(entry.name);
        if (!forbidden && /\.(?:js|mjs|cjs|css|html)$/i.test(entry.name)) {
          const text = readFileSync(join(dir, entry.name), 'utf8');
          forbidden = SOURCEMAP_ANNOTATION.test(text) || INLINE_DATA_MAP.test(text)
            || (/\.(?:js|mjs|cjs)$/i.test(entry.name) && hasEmbeddedTypeScriptSource(text));
        }
        if (forbidden) offenders.push(rel);
      }
    }
  };
  walk(distDir, '');
  if (offenders.length) {
    const error = new Error(
      `Refusing to deploy: ${offenders.length} source artifact(s) in ${distDir} — `
      + `${offenders.slice(0, 10).join(', ')}${offenders.length > 10 ? ', …' : ''}. `
      + 'A .map next to a commercial chunk is the private source code itself. '
      + 'Rebuild without RV_SOURCEMAP=1 (a .js listed here may instead embed a project plugin as a string).',
    );
    error.code = 'PUBLISHABLE_SOURCE_REJECTED';
    throw error;
  }
}
