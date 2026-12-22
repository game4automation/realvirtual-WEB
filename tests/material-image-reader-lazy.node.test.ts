// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2480 (b) — the read-back of embedded images (`rv-material-image.ts`) is an editor
 * capability and stays out of the startup graph. Source scan: the only static importers
 * are the lazy registrars named in `setEmbeddedImageReader` (the MCP editor tools, loaded
 * through `import()`; the asset-editor feature body in Private, loaded on demand; and the
 * document-image materials module, itself reached only lazily), and the eager
 * `rv-asset-material.ts` only holds the injection point.
 */

import { readdirSync, readFileSync, existsSync } from 'node:fs';
import { dirname, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { staticSpecifiers, resolveSpec, norm } from './helpers/static-import-graph';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const PRIVATE = resolve(ROOT, '../realvirtual-WebViewer-Private~');
const READER = norm(resolve(ROOT, 'src/core/editor/rv-material-image.ts'));

function sources(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const p = resolve(dir, entry.name);
    if (entry.isDirectory()) { if (entry.name !== 'node_modules') sources(p, out); }
    else if (/\.(ts|tsx)$/.test(entry.name) && !entry.name.endsWith('.d.ts')) out.push(p);
  }
  return out;
}

describe('image read-back stays lazy (plan-2480 b)', () => {
  it('only lazy registrars import rv-material-image statically', () => {
    const roots = [resolve(ROOT, 'src'), ...(existsSync(resolve(PRIVATE, 'src')) ? [resolve(PRIVATE, 'src')] : [])];
    const importers: string[] = [];
    for (const file of roots.flatMap((r) => sources(r))) {
      const text = readFileSync(file, 'utf8');
      if (!text.includes('rv-material-image')) continue;
      if (staticSpecifiers(text).some((s) => norm(resolveSpec(file, s) ?? '') === READER)) {
        importers.push(norm(relative(resolve(ROOT, '..'), file)));
      }
    }
    const allowed = ['realvirtual-WebViewer~/src/plugins/mcp-bridge/rv-mcp-editor-tools.ts'];
    if (existsSync(resolve(PRIVATE, 'src'))) {
      allowed.push('realvirtual-WebViewer-Private~/src/features/asset-editor.body.ts');
      // Itself reached only lazily (the Materials window's "Document images" section and the
      // command resolver). listDocumentImageMaterials registers the reader before it reads images
      // back, because the query can run without the asset-editor body loaded. The eager-source-graph
      // and demo-entry-chunk pins prove the startup graph is unchanged.
      allowed.push('realvirtual-WebViewer-Private~/src/plugins/asset-editor/materials/document-image-materials.ts');
    }
    expect(importers.sort()).toEqual(allowed.sort());
  });

  it('the eager material module holds only the injection point', () => {
    const text = readFileSync(resolve(ROOT, 'src/core/editor/rv-asset-material.ts'), 'utf8');
    expect(text).not.toMatch(/from '\.\/rv-material-image'/);
    expect(text).toContain('export function setEmbeddedImageReader(');
    expect(text).not.toContain('toDataURL');
  });
});
