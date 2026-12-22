// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { resolve } from 'node:path';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { eagerGraphPaths, REPO_ROOT, staticSpecifiers } from './helpers/static-import-graph';

describe('robot ghost lazy boundary (tier-boundary 7)', () => {
  it('keeps solution flags, menu and preview controller in the lazy robot feature (plan-2664)', () => {
    const modules = ['/rv-ik-arm-flags.ts', '/robot-solution-menu.tsx', '/robot-solution-menu-runtime.ts', '/rv-robot-solution-preview.ts'];
    const feature = eagerGraphPaths(resolve(REPO_ROOT, 'src/features/robot-quick-program.body.ts'));
    for (const suffix of modules) expect(feature.some(path => path.endsWith(suffix)), suffix).toBe(true);
    for (const entry of ['src/main.ts', 'src/core/rv-viewer.ts', 'src/embed/index.ts', 'src/plugins/ik-target-edit-plugin.ts']) {
      const graph = eagerGraphPaths(resolve(REPO_ROOT, entry));
      for (const suffix of modules) expect(graph.some(path => path.endsWith(suffix)), `${entry}: ${suffix}`).toBe(false);
    }
  });
  it('keeps style tokens dependency-free and the ghost outside the eager point editor', () => {
    const style = resolve(REPO_ROOT, 'src/core/engine/rv-robot-ghost-style.ts');
    expect(staticSpecifiers(readFileSync(style, 'utf8'))).toEqual([]);
    const editor = eagerGraphPaths(resolve(REPO_ROOT, 'src/plugins/ik-target-edit-plugin.ts'));
    expect(editor.some(path => path.endsWith('/rv-robot-ghost.ts'))).toBe(false);
  });
  it('stays out of the viewer, app and embed startup graphs', () => {
    for (const entry of ['src/main.ts', 'src/core/rv-viewer.ts', 'src/embed/index.ts']) {
      const graph = eagerGraphPaths(resolve(REPO_ROOT, entry));
      expect(graph.some(path => path.endsWith('/rv-robot-ghost.ts')), entry).toBe(false);
    }
  });
  it('loads with the existing robot tools feature body, outside the eager point editor', () => {
    const feature = eagerGraphPaths(resolve(REPO_ROOT, 'src/features/robot-quick-program.body.ts'));
    expect(feature.some(path => path.endsWith('/rv-robot-ghost.ts'))).toBe(true);
    const editor = eagerGraphPaths(resolve(REPO_ROOT, 'src/plugins/ik-target-edit-plugin.ts'));
    expect(editor.some(path => path.endsWith('/rv-robot-ghost.ts'))).toBe(false);
  });
});
