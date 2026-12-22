// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { eagerGraphPaths, REPO_ROOT } from '../helpers/static-import-graph';

describe('component state vocabulary lazy imports', () => {
  const graph = eagerGraphPaths(resolve(REPO_ROOT, 'src/main.ts'));

  it('keeps colours and resolution outside startup', () => {
    expect(graph.some((path) => path.endsWith('/src/core/material-flow/rv-component-state.ts'))).toBe(false);
  });

  it('keeps names and free flags available at startup', () => {
    expect(graph.some((path) => path.endsWith('/src/core/material-flow/rv-state-names.ts'))).toBe(true);
  });
});
