// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { afterEach, expect, it, vi } from 'vitest';
import { CommandRegistry, type CommandImpl } from '../src/core/hmi/rv-command-registry';
import { createMotionCommandDescriptors } from '../src/core/hmi/motion-command-descriptors';
import { registerMotionTargetSetImpl, type MotionTargetSetArgs } from '../src/core/hmi/motion-target-command-impl';
import type { RVViewer } from '../src/core/rv-viewer';
const off: (() => void)[] = [];
afterEach(() => { off.splice(0).forEach(fn => fn()); vi.unstubAllGlobals(); });
function host(declared: boolean, activate: () => void = () => {}) {
  const ensure = vi.fn(async () => activate());
  const viewer = { modes: { activeMode: 'hmi' }, selectionManager: { getSnapshot: () => ({ selectedPaths: [] }) },
    features: { isDeclared: () => declared, ensure } } as unknown as RVViewer;
  const registry = new CommandRegistry(); for (const descriptor of createMotionCommandDescriptors()) registry.register(descriptor);
  return { viewer, registry, ensure };
}
it('keeps discovery and refuses a closed gate for UI, MCP and loaded macro dispatch', async () => {
  vi.stubGlobal('__RV_RELEASED_GATES__', []);
  const h = host(true);
  expect(h.registry.list().some(d => d.id === 'motion.target.set')).toBe(true);
  for (const origin of ['ui', 'mcp', 'shortcut'] as const) {
    expect(await h.registry.execute('motion.target.set', { target: '#p' }, { viewer: h.viewer, origin })).toMatchObject({ ok: false, kind: 'unavailable' });
  }
  expect(await h.registry.execute('motion.target.set', { target: '#p' }, { viewer: h.viewer, origin: 'ui', nativeCodeSource: 'loaded-macro' })).toMatchObject({ ok: false, kind: 'unavailable' });
  expect(h.ensure).not.toHaveBeenCalled();
});
it('answers unavailable in Community without loading a private feature', async () => {
  vi.stubGlobal('__RV_RELEASED_GATES__', ['robot.pointGizmo']);
  const h = host(false);
  expect(await h.registry.execute('motion.target.set', { target: '#p' }, { viewer: h.viewer, origin: 'mcp' })).toMatchObject({ ok: false, kind: 'unavailable' });
  expect(h.ensure).not.toHaveBeenCalled();
});
it('cold dispatch activates PLC and delegates resolution and execution to its implementation', async () => {
  vi.stubGlobal('__RV_RELEASED_GATES__', ['robot.pointGizmo']);
  const run = vi.fn((_ctx: import('../src/core/hmi/rv-command-registry').CommandContext, _args: MotionTargetSetArgs) => ({ updated: true }));
  const impl: CommandImpl<MotionTargetSetArgs, unknown> = { enabled: () => true, resolveArgs: (_ctx, a) => ({ ...a, configuration: 'Auto' }), run };
  const h = host(true, () => { off.push(registerMotionTargetSetImpl(h.viewer, impl)); });
  const prepared = await h.registry.prepare('motion.target.set', h.registry.captureContext(h.viewer), { target: '#p' }, h.viewer);
  expect(prepared).toMatchObject({ ok: true, args: { target: '#p', configuration: 'Auto' } });
  if (!prepared.ok) throw new Error(prepared.reason);
  expect(await h.registry.execute('motion.target.set', prepared.args, { viewer: h.viewer, origin: 'mcp' })).toMatchObject({ ok: true, value: { updated: true } });
  expect(h.ensure).toHaveBeenCalledWith('plc', 'command:motion.target.set');
  expect(run.mock.calls[0][1]).toMatchObject({ target: '#p', configuration: 'Auto' });
  expect(h.registry.get('motion.target.set')).toMatchObject({ macro: true, readOnly: false, toolClass: 'edit' });
});
