// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { afterEach, expect, it } from 'vitest';
import { applyFixture } from './helpers/start-layout-apply-fixture';
import { applyWebStartLayout } from '../src/core/engine/rv-web-start-layout-apply';
import { panelOpeners } from '../src/core/hmi/panel-registry';
import { clearStartLayoutProblems, getProblems } from '../src/core/hmi/problems-store';
afterEach(clearStartLayoutProblems);
it('continues the Community layout when private panel openers are absent', async () => {
  expect(panelOpeners.has('plc-editor')).toBe(false);
  expect(panelOpeners.has('rv-live-forces')).toBe(false);
  const f = applyFixture({ Panels: ['plc-editor', 'rv-live-forces', 'problems'].map(Kind => ({ Kind, Open: true })), SimState: 'play' });
  const report = await applyWebStartLayout({ viewer: f.applyContext, openId: 1 });
  expect(report.skipped).toHaveLength(2);
  expect(getProblems().filter(p => p.code === 'start-layout-skipped')).toHaveLength(2);
  expect(f.calls.filter(c => c.id === 'ui.panel.open').map(c => c.args.panelId)).toEqual(['problems']);
  expect(f.calls.at(-1)?.id).toBe('sim.playPause');
});
