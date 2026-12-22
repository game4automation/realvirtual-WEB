// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { eagerGraphPaths, REPO_ROOT, norm } from './helpers/static-import-graph';
import { STARTUP_GRAPH_TIMEOUT_MS } from './helpers/startup-graph-timeout';
import { readMainBootSources } from './helpers/main-boot-sources';
import { VIEWER_SOURCE_FILES } from './helpers/viewer-source-files';
import { CommandRegistry } from '../src/core/hmi/rv-command-registry';
import { ensureMeshExportCommandsRegistered } from '../src/core/hmi/commands/mesh-export-commands';

describe('mesh export open descriptor and lazy boundary (9.5, 9.18)', () => {
  it('keeps implementation, dialog, writers and descriptor out of all startup graphs', () => {
    for (const entry of [...Object.keys(readMainBootSources().files), ...VIEWER_SOURCE_FILES, 'src/embed/index.ts']) {
      const graph = eagerGraphPaths(resolve(REPO_ROOT, entry));
      expect(graph.filter(path => /\/(?:mesh-export[^/]*|MeshExportDialog)\.(?:ts|tsx)$/.test(path)), entry).toEqual([]);
    }
    const graph = eagerGraphPaths(resolve(REPO_ROOT, 'src/core/hmi/commands/mesh-export-commands.ts'));
    expect(graph).not.toContain(norm(resolve(REPO_ROOT, 'src/core/hmi/commands/mesh-export-dispatch.ts')));
    expect(graph.some(path => path.includes('realvirtual-WebViewer-Private'))).toBe(false);
  }, STARTUP_GRAPH_TIMEOUT_MS);
  it('is discoverable without activation and answers structured unavailable in Community', async () => {
    const registry = new CommandRegistry(); ensureMeshExportCommandsRegistered(registry); ensureMeshExportCommandsRegistered(registry);
    expect(registry.list().filter(d => d.id === 'export.mesh')).toHaveLength(1);
    expect(registry.get('export.mesh')?.argsSchema).toMatchObject({ format: 'string', decimate: 'object', target: 'string' });
    const ensure = vi.fn();
    const viewer = { features: { isDeclared: () => false, ensure }, selectionManager: { getSnapshot: () => ({ selectedPaths: [] }) } };
    const result = await registry.execute('export.mesh', { format: 'stl' }, { viewer: viewer as never, origin: 'mcp' });
    expect(result).toMatchObject({ ok: false, kind: 'unavailable' }); expect(ensure).not.toHaveBeenCalled();
  });
});
