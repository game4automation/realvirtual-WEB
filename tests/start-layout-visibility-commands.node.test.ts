// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { expect, it, vi } from 'vitest';
import { groupIsolate, viewAutoFilter, viewOverlay } from '../src/core/hmi/session-overlay-commands';
import { isOverlayVisible } from '../src/core/overlay-visibility-store';
import type { CommandContext } from '../src/core/hmi/rv-command-registry';

it('overlay category writes through the shared store and rejects unknown categories', () => {
  const ctx = { viewer: { markRenderDirty: vi.fn() } } as unknown as CommandContext;
  const prior = isOverlayVisible('signals');
  try {
    viewOverlay.run(ctx, { category: 'signals', visible: !prior });
    expect(isOverlayVisible('signals')).toBe(!prior);
    expect(() => viewOverlay.run(ctx, { category: 'invalid', visible: false })).toThrow(/Valid values:.*signals/);
  } finally { viewOverlay.run(ctx, { category: 'signals', visible: prior }); }
});

it('auto-filter commands preserve group isolation while setting visibility', () => {
  const filter = { type: 'Drive', visible: true };
  const calls: string[] = [];
  const viewer = {
    groups: { isIsolateActive: true, showAll: () => calls.push('groups.clear') },
    autoFilters: { isIsolateActive: true, showAll: () => calls.push('filters.clear'),
      get: (t: string) => t === 'Drive' ? filter : undefined, getAll: () => [filter],
      setVisible: (_t: string, visible: boolean) => { filter.visible = visible; calls.push('set'); } },
    markShadowsDirty: vi.fn(), markRenderDirty: vi.fn(),
  };
  const ctx = { viewer } as unknown as CommandContext;
  expect(() => viewAutoFilter.run(ctx, { componentType: 'Unknown', hidden: true })).toThrow(/Valid values: Drive/);
  expect(calls).toEqual([]);
  viewAutoFilter.run(ctx, { componentType: 'Drive', hidden: true });
  expect(calls).toEqual(['filters.clear', 'set']);
  expect(filter.visible).toBe(false);
});

it('group isolation is idempotent and accepts an empty group to clear', () => {
  let isolated = false;
  const viewer = {
    groups: { get: (s: string) => s === 'Machine' ? {} : undefined,
      getGroupNames: () => ['Machine'], getAll: () => [],
      get isIsolateActive() { return isolated; },
      isolate: () => { isolated = true; }, showAll: () => { isolated = false; } },
    markShadowsDirty: vi.fn(), markRenderDirty: vi.fn(),
  };
  const ctx = { viewer } as unknown as CommandContext;
  expect(() => groupIsolate.run(ctx, { group: 'Unknown' })).toThrow(/Valid values:.*Machine/);
  groupIsolate.run(ctx, { group: 'Machine' });
  groupIsolate.run(ctx, { group: 'Machine' });
  expect(isolated).toBe(true);
  groupIsolate.run(ctx, { group: '' });
  expect(isolated).toBe(false);
});
