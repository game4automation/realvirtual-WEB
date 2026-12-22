// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2578 (Codex P2-6, ui-surfaces W11) — a window's runtime identity is its
 * `panelId`, never its title. The title is read once, to migrate geometry
 * stored under it before panelIds existed. A panel without a panelId (a
 * project plugin outside the guard) gets an instance id and persists nothing,
 * so two windows that happen to share a title never share a geometry.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { FloatingPanel } from '../src/core/hmi/FloatingPanel';
import { _resetWindowStack } from '../src/core/hmi/window-stack';

vi.mock('../src/hooks/use-mobile-layout', async (importOriginal) => ({
  ...await importOriginal<typeof import('../src/hooks/use-mobile-layout')>(),
  useMobileLayout: () => false,
}));

const LEGACY = { x: 333, y: 222, w: 444, h: 300 };
const panelKeys = () => Object.keys(localStorage).filter((k) => k.startsWith('rv-panel-')).sort();

beforeEach(() => { localStorage.clear(); _resetWindowStack(); });
afterEach(() => { cleanup(); localStorage.clear(); _resetWindowStack(); });

describe('FloatingPanel identity (W11)', () => {
  it('without a panelId: geometry stored under the title is neither read nor written', () => {
    localStorage.setItem('rv-panel-geo:Same title', JSON.stringify(LEGACY));
    const view = render(
      <FloatingPanel open title="Same title" role="dialog" aria-label="Same title" anchorToClick={false} onClose={() => {}}>
        <div>body</div>
      </FloatingPanel>,
    );
    const el = screen.getByRole('dialog', { name: 'Same title' });
    expect(getComputedStyle(el).left).not.toBe(`${LEGACY.x}px`);
    view.unmount();
    // The title key is untouched, and nothing was stored under any other key.
    expect(JSON.parse(localStorage.getItem('rv-panel-geo:Same title')!)).toEqual(LEGACY);
    expect(panelKeys()).toEqual(['rv-panel-geo:Same title']);
  });

  it('two windows of the same title without panelIds share nothing', () => {
    render(<>
      <FloatingPanel open title="Twin" role="dialog" aria-label="Twin A" anchorToClick={false} onClose={() => {}}>a</FloatingPanel>
      <FloatingPanel open title="Twin" role="dialog" aria-label="Twin B" anchorToClick={false} onClose={() => {}}>b</FloatingPanel>
    </>);
    const a = screen.getByRole('dialog', { name: 'Twin A' });
    const b = screen.getByRole('dialog', { name: 'Twin B' });
    // Distinct instance ids: each holds its own place in the z order, and
    // nothing is stored under the shared title.
    expect(getComputedStyle(a).zIndex).not.toBe(getComputedStyle(b).zIndex);
    expect(panelKeys()).toEqual([]);
  });

  it('with a panelId the title key is migrated once and then only the panelId is used', () => {
    localStorage.setItem('rv-panel-geo:Old title', JSON.stringify(LEGACY));
    const view = render(
      <FloatingPanel open title="Old title" panelId="identity-test" role="dialog" aria-label="Old title"
        anchorToClick={false} onClose={() => {}}>
        <div>body</div>
      </FloatingPanel>,
    );
    expect(localStorage.getItem('rv-panel-geo:Old title')).toBeNull();
    expect(JSON.parse(localStorage.getItem('rv-panel-geo:identity-test')!)).toEqual(LEGACY);
    view.unmount();
    expect(panelKeys().every((k) => k.endsWith(':identity-test'))).toBe(true);
  });
});
