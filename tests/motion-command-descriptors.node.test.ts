// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { afterEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import type { RVViewer } from '../src/core/rv-viewer';
import { commandRegistry, CommandRegistry, type CommandImpl } from '../src/core/hmi/rv-command-registry';
import { createMotionCommandDescriptors, ensureMotionCommandsRegistered } from '../src/core/hmi/motion-command-descriptors';
import { registerMotionTargetImpl } from '../src/core/hmi/motion-target-command-impl';
import { registerMotionPathCheckImpl } from '../src/core/hmi/motion-path-check-command-impl';
import { McpCommandTools } from '../src/plugins/mcp-bridge/rv-mcp-command-tools';

const cleanups: (() => void)[] = [];
afterEach(() => { cleanups.splice(0).forEach(off => off()); commandRegistry.attachViewer(undefined); });
function host(declared: boolean, ensure = vi.fn(async () => {})): RVViewer {
  return { modes: { activeMode: 'hmi' }, features: { isDeclared: () => declared, ensure },
    selectionManager: { getSnapshot: () => ({ selectedPaths: [] }) } } as unknown as RVViewer;
}
function tools(viewer: RVViewer) {
  for (const descriptor of createMotionCommandDescriptors()) cleanups.push(commandRegistry.register(descriptor));
  return new McpCommandTools(() => viewer);
}
describe('motion.group.targets public command', () => {
  it('registers idempotently and is read-only, including both MCP bootstrap paths', () => {
    const registry = new CommandRegistry();
    ensureMotionCommandsRegistered(registry); ensureMotionCommandsRegistered(registry);
    expect(registry.list().map(d => d.id).sort()).toEqual(['motion.connectFollower', 'motion.group.checkTargets', 'motion.group.targets', 'motion.path.check', 'motion.target.set']);
    expect(registry.get('motion.group.targets')).toMatchObject({ readOnly: true, scope: 'none', argsSchema: {} });
    const bootstrap = readFileSync(new URL('../src/plugins/mcp-bridge/rv-mcp-command-bootstrap.ts', import.meta.url), 'utf8');
    expect(bootstrap.match(/ensureMotionCommandsRegistered\(\);/g)).toHaveLength(2);
    const seam = readFileSync(new URL('../src/core/hmi/motion-target-command-impl.ts', import.meta.url), 'utf8');
    expect(seam).not.toMatch(/@rv-private|realvirtual-WebViewer-Private|import\(/);
  });
  it('returns unavailable through web_query without ensuring an undeclared feature', async () => {
    const ensure = vi.fn(async () => {}), viewer = host(false, ensure);
    const run = vi.fn();
    cleanups.push(registerMotionTargetImpl(viewer, { enabled: () => true, run }));
    expect(JSON.parse(await tools(viewer).webQuery('motion.group.targets'))).toMatchObject({ ok: false, kind: 'disabled', error: expect.stringContaining('unavailable') });
    expect(ensure).not.toHaveBeenCalled(); expect(run).not.toHaveBeenCalled();
  });
  it('awaits ensure and uses the implementation registered by activation', async () => {
    const value = { enabled: false, hint: 'disabled' };
    const impl: CommandImpl = { enabled: () => true, run: vi.fn(() => value) };
    const ensure = vi.fn(async () => { cleanups.push(registerMotionTargetImpl(viewer, impl)); });
    const viewer = host(true, ensure);
    expect(JSON.parse(await tools(viewer).webQuery('motion.group.targets'))).toMatchObject({ ok: true, value });
    expect(ensure).toHaveBeenCalledWith('plc', 'command:motion.group.targets');
    expect(impl.run).toHaveBeenCalledTimes(1);
  });
  it('uses the loaded implementation and keeps viewers isolated', async () => {
    const viewer = host(true), value = { enabled: true, groups: [] };
    cleanups.push(registerMotionTargetImpl(viewer, { enabled: () => true, run: () => value }));
    const query = tools(viewer);
    expect(JSON.parse(await query.webQuery('motion.group.targets'))).toMatchObject({ ok: true, value });
    const other = new McpCommandTools(() => host(true));
    expect(JSON.parse(await other.webQuery('motion.group.targets'))).toMatchObject({ ok: false, error: expect.stringContaining('unavailable') });
  });
});

describe('motion.path.check public command', () => {
  const args = JSON.stringify({ groupPath: 'Motion', moves: [{ type: 'ptp', pose: [0, 0, 0, 0, 0, 0] }] });
  it('is a read query with the phase-1 argument schema', () => {
    const d = createMotionCommandDescriptors().find(d => d.id === 'motion.path.check');
    expect(d).toMatchObject({ readOnly: true, toolClass: 'read', scope: 'none', argsSchema: {
      groupPath: 'string', startAxes: 'number[]', moves: 'object[]', sampleDeg: 'number', sampleMm: 'number', maxSamples: 'number' } });
  });
  it('returns unavailable through web_query without loading PLC in community', async () => {
    const ensure = vi.fn(async () => {}), viewer = host(false, ensure), run = vi.fn();
    cleanups.push(registerMotionPathCheckImpl(viewer, { enabled: () => true, run }));
    expect(JSON.parse(await tools(viewer).webQuery('motion.path.check', args))).toMatchObject({ ok: false,
      kind: 'disabled', error: expect.stringContaining('unavailable') });
    expect(ensure).not.toHaveBeenCalled(); expect(run).not.toHaveBeenCalled();
  });
  it('awaits PLC activation, passes arguments and isolates viewers', async () => {
    const run = vi.fn(() => ({ status: 'complete', collisionFree: true }));
    const ensure = vi.fn(async () => { cleanups.push(registerMotionPathCheckImpl(viewer, { enabled: () => true, run })); });
    const viewer = host(true, ensure);
    expect(JSON.parse(await tools(viewer).webQuery('motion.path.check', args))).toMatchObject({ ok: true, value: { status: 'complete' } });
    expect(ensure).toHaveBeenCalledWith('plc', 'command:motion.path.check');
    expect(run.mock.calls.length).toBe(1);
    const other = new McpCommandTools(() => host(true));
    expect(JSON.parse(await other.webQuery('motion.path.check', args))).toMatchObject({ ok: false, error: expect.stringContaining('unavailable') });
  });
});
