// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { expect, it } from 'vitest';
import { applyFixture } from './helpers/start-layout-apply-fixture';
import { applyWebStartLayout } from '../src/core/engine/rv-web-start-layout-apply';
import { useDesktopViewport } from './helpers/compact-viewport';
useDesktopViewport();

it('model commands override stored preferences again on the next open', async () => {
  const keys = ['rv-panel-geo:problems', 'rv-camera-start:Cell', 'rv-last-mode', 'rv-overlay-visibility', 'rv-group-isolation'];
  const previous = keys.map(k => localStorage.getItem(k));
  try {
    keys.forEach(k => localStorage.setItem(k, JSON.stringify({ stale: true })));
    const f = applyFixture({ UseCamera: true, Panels: [{ Kind: 'problems', Open: true, X: 20, Y: 30 }], Overlays: [{ Category: 'signals', Visible: false }] });
    await applyWebStartLayout({ viewer: f.applyContext, openId: 1 });
    expect(f.state['ui.panel'].pos).toEqual([20, 30]);
    expect(f.state['view.overlay']).toEqual({ category: 'signals', visible: false });
    await f.context.executeLayoutCommand('workspace.setMode', { mode: 'hmi' });
    expect(f.state['workspace.setMode'].mode).toBe('hmi');
    await Promise.resolve(); expect(f.state['workspace.setMode'].mode).toBe('hmi');
    f.context.documentOpenId = 2;
    await applyWebStartLayout({ viewer: f.applyContext, openId: 2 });
    expect(f.state['workspace.setMode'].mode).toBe('commissioning');
  } finally { keys.forEach((k, i) => previous[i] === null ? localStorage.removeItem(k) : localStorage.setItem(k, previous[i]!)); }
});
