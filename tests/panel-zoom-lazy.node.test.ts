// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * "Lazy stays lazy": the zoom body (drag maths, viewport cap, reset) must only
 * be reached through `import()`, never through a static import, or it would
 * join the eager startup graph again.
 */

import { readdirSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const SRC = resolve(dirname(fileURLToPath(import.meta.url)), '../src');

function sources(dir: string, out: string[] = []): string[] {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = resolve(dir, e.name);
    if (e.isDirectory()) sources(p, out);
    else if (/\.(ts|tsx)$/.test(e.name)) out.push(p);
  }
  return out;
}

describe('panel-zoom-body stays lazy', () => {
  it('is imported statically by no source file, only through import()', () => {
    const offenders = sources(SRC).filter((f) => {
      if (f.endsWith('panel-zoom-body.ts')) return false;
      const text = readFileSync(f, 'utf8');
      return /(?:^|\n)\s*(?:import|export)\b[^;]*from\s*['"][^'"]*panel-zoom-body['"]/.test(text)
        && !/(?:^|\n)\s*import\s+type\b[^;]*panel-zoom-body/.test(text);
    });
    expect(offenders).toEqual([]);
  });

  it('FloatingPanel loads it with import()', () => {
    const text = readFileSync(resolve(SRC, 'core/hmi/FloatingPanel.tsx'), 'utf8');
    expect(text).toMatch(/import\('\.\/panel-zoom-body'\)/);
  });
});
