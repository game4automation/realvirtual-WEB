// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { resolve } from 'node:path';
import { expect, it } from 'vitest';
import { eagerGraphPaths, REPO_ROOT } from './helpers/static-import-graph';

it('keeps the shared Constant parser and its inspector behind the feature body', () => {
  for (const entry of ['src/main.ts', 'src/core/rv-viewer.ts', 'src/embed/index.ts']) {
    const graph = eagerGraphPaths(resolve(REPO_ROOT, entry));
    for (const file of ['rv-mu-data-writer.ts', 'rv-mu-data-field-renderers.tsx']) {
      expect(graph.some(path => path.endsWith('/' + file)), `${entry}: ${file}`).toBe(false);
    }
  }
});
