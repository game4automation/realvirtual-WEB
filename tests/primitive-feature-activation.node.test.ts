// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { describe, expect, it } from 'vitest';
import { dirname, resolve } from 'node:path';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { eagerGraphPaths, staticSpecifiers } from './helpers/static-import-graph';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

describe('Primitive startup boundary', () => {
  it('keeps the component and feature body outside the eager startup graph', () => {
    for (const entry of ['src/main.ts', 'src/core/rv-viewer.ts']) {
      // The tiny replay provider is deliberately eager; the component and all
      // geometry implementation stay lazy in both tiers.
      expect(eagerGraphPaths(resolve(ROOT, entry)).filter(p => /\/(?:rv-primitive(?:-geometry|-field-renderer)?|rv-geometry-factory|primitive\.body)\.tsx?$/.test(p))).toEqual([]);
    }
    const stub = readFileSync(resolve(ROOT, 'src/features/primitive.register.ts'), 'utf8');
    expect(staticSpecifiers(stub)).toEqual([]);
    expect(stub).toContain("load: () => import('./primitive.body')");
  });
});
