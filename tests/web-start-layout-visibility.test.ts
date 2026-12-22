// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { expect, it } from 'vitest';
import { applyFixture } from './helpers/start-layout-apply-fixture';
import { applyWebStartLayout } from '../src/core/engine/rv-web-start-layout-apply';

it('restores captured isolation, group visibility and component filters in command order', async () => {
  const f = applyFixture({ GroupIsolation: 'Machine', Groups: [{ Group: 'Machine', Visible: true }], AutoFilters: [{ ComponentType: 'Drive', Hidden: true }] });
  const key = 'rv-group-isolation'; const previous = localStorage.getItem(key);
  try {
    localStorage.setItem(key, 'StaleGroup');
    await applyWebStartLayout({ viewer: f.applyContext, openId: 1 });
    expect(f.calls.filter(c => /group\.|autoFilter/.test(c.id))).toEqual([
      { id: 'group.isolate', args: { group: 'Machine' } },
      { id: 'group.setVisible', args: { name: 'Machine', visible: true } },
      { id: 'view.autoFilter', args: { componentType: 'Drive', hidden: true } },
    ]);
  } finally { previous === null ? localStorage.removeItem(key) : localStorage.setItem(key, previous); }
});

it('captures and reapplies isolation, a hidden group and an auto-filter with real registries and commands', async () => {
  const { Object3D } = await import('three');
  const { GroupRegistry } = await import('../src/core/engine/rv-group-registry');
  const { groupIsolate, groupSetVisible, viewAutoFilter } = await import('../src/core/hmi/session-overlay-commands');
  const { captureWebStartLayout } = await import('../src/core/engine/rv-web-start-layout-capture');
  const { AutoFilterRegistry } = await import('../src/core/engine/rv-auto-filter-registry');
  const { NodeRegistry } = await import('../src/core/engine/rv-node-registry');
  await import('../src/core/engine/rv-drive');
  const groups = new GroupRegistry();
  const cover = new Object3D(); const machine = new Object3D();
  groups.register('Cover', cover); groups.register('Machine', machine);
  const drive = new Object3D();
  const nodes = new NodeRegistry();
  nodes.registerNode('Drive', drive); nodes.register('Drive', 'Drive', { node: drive });
  const autoFilters = new AutoFilterRegistry(); autoFilters.build(nodes);
  expect(autoFilters.get('Drive')).toBeTruthy();
  groups.isolate('Machine'); groups.setVisible('Cover', false);
  autoFilters.setVisible('Drive', false);
  const f = applyFixture({ Mode: 'keep' });
  const viewer = { currentModelRoot: f.root, groups, autoFilters, markRenderDirty() {}, markShadowsDirty() {} } as unknown as import('../src/core/rv-viewer').RVViewer;
  const snapshot = () => [cover.visible, machine.visible, cover.layers.mask, machine.layers.mask, drive.visible, groups.isolatedGroupName, autoFilters.get('Drive')?.visible];
  const prior = localStorage.getItem('rv-group-visibility');
  try {
    const config = await captureWebStartLayout({ viewer, context: { viewer } as import('../src/core/hmi/rv-command-registry').CommandContext, parts: ['groups', 'autoFilters'] });
    const captured = snapshot();
    f.root.userData.realvirtual.WebStartLayout = config;
    groups.showAll(); groups.setVisible('Cover', true); groups.isolate('Cover'); autoFilters.showAll();
    localStorage.setItem('rv-group-visibility', JSON.stringify({ isolatedGroup: 'Cover', hiddenAutoFilters: ['Drive'] }));
    const { CommandRegistry } = await import('../src/core/hmi/rv-command-registry');
    const commands = new CommandRegistry();
    for (const [id, impl] of [['group.isolate', groupIsolate], ['group.setVisible', groupSetVisible], ['view.autoFilter', viewAutoFilter]] as const) {
      commands.register({ id, label: id, readOnly: false, scope: 'none', available: true, unavailableReason: '', argsSchema: {}, impl: async () => impl as import('../src/core/hmi/rv-command-registry').CommandImpl<any, unknown> });
    }
    f.context.executeLayoutCommand = (id, args, signal) => commands.execute(id, args, { viewer, origin: 'ui', signal });
    const report = await applyWebStartLayout({ viewer: f.applyContext, openId: 1 });
    expect(report.skipped).toEqual([]); expect(snapshot()).toEqual(captured);
    const persisted = JSON.parse(localStorage.getItem('rv-group-visibility')!);
    expect(persisted.isolatedGroup).toBe('Machine');
    expect(persisted.hiddenGroups).toContain('Cover');
    expect(persisted.hiddenAutoFilters).toContain('Drive');
  } finally { groups.showAll(); prior === null ? localStorage.removeItem('rv-group-visibility') : localStorage.setItem('rv-group-visibility', prior); }
});
