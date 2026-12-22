// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { parseEdges } from '../scripts/lib/robotics-phase0-graph.mjs';
import { robotPathCommandDescriptors, robotPointCommandDescriptors } from '../src/core/hmi/robot-path-command-descriptors';
import { COMMAND_LOADING_REASON, CommandRegistry, type CommandContext } from '../src/core/hmi/rv-command-registry';
import { ikTargetSet, ikTargetReorder, ikTargetSolve, RobotPointCommandTools } from '../src/core/hmi/robot-point-command-tools';
import { createIkCommandDescriptors, McpRobotTools } from '../src/plugins/mcp-bridge/rv-mcp-robot-tools';
import type { RVViewer } from '../src/core/rv-viewer';

describe('plan-2562 point command loading and viewer-free resolution', () => {
  it('keeps MCP robot authoring out of the feature and shared point bodies, including dynamic and type edges', () => {
    for (const file of ['core/hmi/robot-point-command-tools.ts', 'core/hmi/robot-point-pose.ts',
      'core/hmi/robot-point-external.ts', 'core/hmi/robot-path-command-resolution.ts', 'features/robot-quick-program.body.ts']) {
      const source = readFileSync(new URL('../src/' + file, import.meta.url), 'utf8');
      const forbidden = file.startsWith('features/') ? /rv-mcp-robot/ : /plugins\/mcp-bridge|rv-mcp-robot/;
      expect(parseEdges(source).filter(edge => forbidden.test(edge.specifier)), file).toEqual([]);
    }
  });

  it('loads the same core point implementations from both catalogues without feature activation', async () => {
    const implementations = [ikTargetSet, ikTargetReorder, ikTargetSolve];
    const descriptors = robotPointCommandDescriptors();
    const mcpDescriptors = createIkCommandDescriptors();
    for (const [index, descriptor] of descriptors.entries()) {
      expect(await descriptor.impl(), descriptor.id).toBe(implementations[index]);
      const mcpDescriptor = mcpDescriptors.find(d => d.id === descriptor.id)!;
      expect(await mcpDescriptor.impl(), descriptor.id).toBe(implementations[index]);
      expect(mcpDescriptor.eagerImpl, descriptor.id).toBe(implementations[index]);
    }
  });

  it('resolves export arguments and defaults without a viewer or IK', async () => {
    const descriptor = createIkCommandDescriptors().find(d => d.id === 'ik.program.export')!;
    const impl = (await descriptor.impl())!;
    const context = {} as CommandContext;
    const args = { vendor: ' kuka-krl ', pathPath: ' Cell/Program1 ', source: ' fixture ',
      toolId: 3, baseId: 2, emitHomeAtStart: false, uFrame: 4, uTool: 5 };
    expect(await impl.resolveArgs!(context, args as never)).toEqual({
      ...args, vendor: 'kuka-krl', pathPath: 'Cell/Program1', source: 'fixture',
      axisBased: true, includeLinkedPaths: false, download: false,
    });
    expect(await impl.resolveArgs!(context, { vendor: 'fanuc-ls' } as never)).toEqual({
      vendor: 'fanuc-ls', pathPath: undefined, axisBased: true, includeLinkedPaths: false, download: false,
    });
  });

  it('refuses to record a point or path without a document identity', () => {
    const context = {} as CommandContext;
    expect(() => ikTargetSolve.resolveArgs!(context, { targetPath: ' Cell/Point1 ' })).toThrow('target-not-found');
    expect(() => ikTargetReorder.resolveArgs!(context, { fromIndex: 0, toIndex: 1, pathPath: ' Cell/Program1 ' })).toThrow('target-not-found');
    for (const tools of [new McpRobotTools(() => undefined, { registerCommands: false }), new RobotPointCommandTools(() => undefined)]) {
      expect(() => tools.resolveImplicitPath('Cell/Program1')).toThrow('target-not-found');
      expect(() => tools.resolveImplicitPath()).toThrow('target-not-found');
    }
  });

  it('preloads point commands on a fresh registry without a feature port or a cached null', async () => {
    const registry = new CommandRegistry();
    for (const descriptor of robotPathCommandDescriptors()) registry.register(descriptor);
    const viewer = { modes: { activeMode: 'viewer' } } as RVViewer;
    expect(registry.enabled('ik.target.set', {}, viewer)).toEqual({ reason: COMMAND_LOADING_REASON });
    await registry.preload(['ik.target.set', 'ik.target.reorder', 'ik.target.solve']);
    // Real command refusals prove that preload installed the implementations.
    expect(registry.enabled('ik.target.set', {}, viewer)).toEqual({ reason: 'targetPath is required' });
    expect(registry.enabled('ik.target.reorder', {}, viewer)).toEqual({ reason: 'fromIndex and toIndex are required (0-based)' });
    expect(registry.enabled('ik.target.solve', {}, viewer)).toEqual({ reason: 'targetPath is required' });
    await registry.preload(['ik.target.set']);
    expect(await registry.execute('ik.target.set', {}, { origin: 'mcp', viewer })).toMatchObject({
      ok: false, kind: 'disabled', reason: 'targetPath is required',
    });
  });
});
