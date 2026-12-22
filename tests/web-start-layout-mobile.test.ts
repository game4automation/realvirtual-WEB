// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { describe, expect, it } from 'vitest';
import { applyWebStartLayout } from '../src/core/engine/rv-web-start-layout-apply';
import { applyFixture } from './helpers/start-layout-apply-fixture';
import { forceCompactViewport as forceCompact } from './helpers/compact-viewport';

// Compact viewport = the media query useMobileLayout / FloatingPanel use (width < 900).

const CONFIG = {
  Panels: [
    { Kind: 'problems', Open: true, X: 0, Y: 0, W: 300, H: 200 },
    { Kind: 'problems', Open: false, X: 0, Y: 0, W: 0, H: 0 },
  ],
  UseCamera: true, CameraPosition: { x: 1000, y: 2000, z: 3000 }, CameraTarget: { x: 0, y: 0, z: 0 }, SimState: 'play',
};

describe('start layout on a compact viewport (phones)', () => {
  it('opens no windows but still applies camera, simulation and close entries', async () => {
    const restore = forceCompact(true);
    try {
      const f = applyFixture(CONFIG);
      const report = await applyWebStartLayout({ viewer: f.applyContext, openId: 1 });
      const ids = f.calls.map(c => c.id);
      expect(ids).not.toContain('ui.panel.open');
      expect(ids).toEqual(['workspace.setMode', 'ui.panel', 'ui.panel.close', 'camera.setPose', 'group.isolate', 'sim.playPause']);
      // Reported, but not a Problems entry / toast: the skip is intended.
      expect(report.skipped).toEqual([{ what: 'Panels[0] (problems)', reason: 'mobile' }]);
    } finally { restore(); }
  });

  it('keeps the desktop behaviour on a wide viewport', async () => {
    const restore = forceCompact(false);
    try {
      const f = applyFixture(CONFIG);
      const report = await applyWebStartLayout({ viewer: f.applyContext, openId: 1 });
      expect(f.calls.map(c => c.id)).toEqual(['workspace.setMode', 'ui.panel', 'ui.panel.open', 'ui.panel', 'ui.panel.close',
        'camera.setPose', 'group.isolate', 'sim.playPause']);
      expect(report.skipped).toEqual([]);
    } finally { restore(); }
  });
});
