// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
// Regression: the public demo showed `Start layout skipped "group.isolate": Unknown command: group.isolate`
// because the group/view commands were registered only by the MCP bridge plugin, and an empty
// GroupIsolation (which clears a stale isolation) failed as an unknown command.
import { afterEach, expect, it } from 'vitest';
import { applyFixture } from './helpers/start-layout-apply-fixture';
import { applyWebStartLayout, ensureStartLayoutCommandsRegistered } from '../src/core/engine/rv-web-start-layout-apply';
import { commandRegistry } from '../src/core/hmi/rv-command-registry';
import { clearStartLayoutProblems, getProblems } from '../src/core/hmi/problems-store';

afterEach(clearStartLayoutProblems);

it('an empty GroupIsolation runs through the real registry without a skip or a problem entry', async () => {
  const f = applyFixture({ GroupIsolation: '' });
  let cleared = false;
  const groups = { get: () => undefined, getGroupNames: () => [], getAll: () => [],
    get isIsolateActive() { return true; }, showAll() { cleared = true; }, isolate() {} };
  const viewer = { groups, autoFilters: null, markShadowsDirty() {}, markRenderDirty() {} } as never;
  const ctx = f.applyContext as unknown as { executeLayoutCommand: unknown };
  // group.isolate goes through the global registry, which only the start layout itself populated.
  ctx.executeLayoutCommand = (id: string, args: unknown) => (id === 'group.isolate'
    ? commandRegistry.execute(id, args, { viewer, origin: 'ui' })
    : Promise.resolve({ ok: true, value: id === 'workspace.setMode' ? { mode: 'commissioning' } : {} }));
  const report = await applyWebStartLayout({ viewer: f.applyContext, openId: 1 });
  expect(report.skipped).toEqual([]);
  expect(report.applied).toContain('group.isolate');
  expect(cleared).toBe(true); // an isolation restored from a previous session is lifted
  expect(getProblems().some(p => p.code === 'start-layout-skipped')).toBe(false);
});

it('registers every non-sim command the start layout dispatches without the MCP bridge plugin', () => {
  // This file never imports mcp-bridge-plugin; the start layout module registers its own commands.
  ensureStartLayoutCommandsRegistered();
  for (const id of ['workspace.setMode', 'ui.panel', 'ui.panel.open', 'ui.panel.close', 'camera.setPose',
    'group.isolate', 'group.setVisible', 'view.autoFilter', 'view.overlay', 'view.renderMode']) {
    expect(commandRegistry.get(id), id).toBeDefined();
  }
});

it('a layout applied through the real registry resolves group.isolate without the MCP bridge', async () => {
  const f = applyFixture({ GroupIsolation: 'Machine' });
  const ctx = f.applyContext as unknown as { executeLayoutCommand: unknown };
  ctx.executeLayoutCommand = (id: string, args: unknown) => (id === 'group.isolate'
    ? commandRegistry.execute(id, args, { viewer: {} as never, origin: 'ui' })
    : Promise.resolve({ ok: true, value: id === 'workspace.setMode' ? { mode: 'commissioning' } : {} }));
  const report = await applyWebStartLayout({ viewer: f.applyContext, openId: 1 });
  const isolate = report.skipped.find(s => s.what === 'group.isolate');
  // Without a group registry the command refuses with its own rule; it is never an unknown command.
  expect(isolate?.reason ?? '').not.toMatch(/Unknown command/);
});
