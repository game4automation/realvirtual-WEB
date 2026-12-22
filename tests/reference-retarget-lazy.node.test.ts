// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { eagerGraphPaths, REPO_ROOT } from './helpers/static-import-graph';

describe('retarget startup boundary', () => {
  it('keeps the descriptor, query and inventory out of the static startup graph', () => {
    const graph = eagerGraphPaths(resolve(REPO_ROOT, 'src/main.ts'));
    for (const file of ['rv-retarget-inventory.ts', 'reference-retarget-query.ts', 'reference-retarget-panel.ts', 'reference-retarget-command-descriptors.ts']) {
      expect(graph.some(path => path.endsWith('/' + file)), file).toBe(false);
    }
  });
  it('registers the lazy descriptor in both cold MCP discovery and dispatch', () => {
    const source = readFileSync(resolve(REPO_ROOT, 'src/plugins/mcp-bridge/rv-mcp-command-bootstrap.ts'), 'utf8');
    expect(source.match(/ensureReferenceRetargetCommandsRegistered\(\);/g)).toHaveLength(2);
  });
});
