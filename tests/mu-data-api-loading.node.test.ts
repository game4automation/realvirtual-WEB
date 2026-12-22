// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { eagerGraphPaths, REPO_ROOT } from './helpers/static-import-graph';
import { CommandRegistry } from '../src/core/hmi/rv-command-registry';
import { ensureMUDataCommandsRegistered } from '../src/plugins/mcp-bridge/rv-mcp-mu-data-tools';
import { commandClassOf } from '../src/plugins/mcp-bridge/rv-mcp-tool-class';
import { renderCommandClassAllowlist } from '../src/plugins/mcp-bridge/rv-mcp-command-class-render';

describe('MU data API loading boundaries (plan-2396)', () => {
  it('renders the find command as read in the generated allowlist', () => {
    const registry = new CommandRegistry(); ensureMUDataCommandsRegistered(registry);
    const classes = new Map(registry.list().map(d => [d.id, commandClassOf(d)]));
    expect(renderCommandClassAllowlist(classes, 'edit')).toContain('["mu.data.find"] = "read"');
  });

  it('keeps facade and command implementations out of startup and command discovery', () => {
    for (const entry of ['src/main.ts', 'src/core/rv-plugin-context.ts', 'src/plugins/mcp-bridge/rv-mcp-mu-data-tools.ts']) {
      const graph = eagerGraphPaths(resolve(REPO_ROOT, entry));
      for (const leaf of ['mu-data-facade.ts', 'rv-mcp-mu-data-impl.ts', 'rv-mu-data-doc-store.ts', 'mu-data.body.ts']) {
        expect(graph.some(file => file.endsWith('/' + leaf)), `${entry} imports ${leaf}`).toBe(false);
      }
    }
    const body = eagerGraphPaths(resolve(REPO_ROOT, 'src/features/mu-data.body.ts'));
    expect(body.some(file => file.endsWith('/mu-data-facade.ts'))).toBe(true);
  });
});
