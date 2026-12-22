// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2700 P1 — the dev-menu section host in DevToolbarPopover
 * (contract-ui-surfaces 1, 3, 5, 6, 10).
 *
 * Registration, order (lower first, ties by registration), keys by id (a
 * section sorting in before another does not remount it), release, lazy load
 * (the body loads only when the host renders it) and the dev-server gate
 * (RV_SERVE_INFO === null renders nothing).
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen } from '@testing-library/react';
import { useEffect, type ComponentType } from 'react';
import type { RVServeInfo } from '../src/core/rv-serve-info';
import { DevMenuSectionsHost } from '../src/core/hmi/DevMenuSectionsHost';
import popoverSource from '../src/core/hmi/DevToolbarPopover.tsx?raw';
import { devMenuSections, registerDevMenuSection, unregisterDevMenuSections } from '../src/core/hmi/dev-menu-sections';

const SERVE = { host: 'test', root: '/w', branch: 'b', vitePort: 8700 } as unknown as RVServeInfo;

const OWNER = 'dev-menu-test';
const mounts: Record<string, number> = {};
function bodyOf(id: string): ComponentType {
  return function Body() {
    useEffect(() => { mounts[id] = (mounts[id] ?? 0) + 1; }, []);
    return <span data-testid={`body-${id}`}>{id}</span>;
  };
}
const order = () => [...document.querySelectorAll('[data-testid^="dev-menu-section-"]')]
  .map((el) => el.getAttribute('data-testid')!.slice('dev-menu-section-'.length));

afterEach(() => {
  cleanup();
  unregisterDevMenuSections(OWNER);
  for (const k of Object.keys(mounts)) delete mounts[k];
});

describe('DevMenuSectionsHost (plan-2700 P1)', () => {
  it('renders nothing without registered sections', () => {
    const { container } = render(<DevMenuSectionsHost serveInfo={SERVE} />);
    expect(container.innerHTML).toBe('');
  });

  it('sorts by order, ties by registration, keys by id, and loads bodies lazily', async () => {
    const loadB = vi.fn(async () => bodyOf('b'));
    registerDevMenuSection({ id: 'b', title: 'Section B', load: loadB }, OWNER);
    registerDevMenuSection({ id: 'c', title: 'Section C', order: 100, load: async () => bodyOf('c') }, OWNER);
    // Lazy: nothing loads before the host renders (ui-surfaces 10).
    expect(loadB).not.toHaveBeenCalled();
    render(<DevMenuSectionsHost serveInfo={SERVE} />);
    expect(screen.getByText('Section B')).toBeTruthy();
    await screen.findByTestId('body-b');
    await screen.findByTestId('body-c');
    expect(loadB).toHaveBeenCalledTimes(1);
    expect(order()).toEqual(['b', 'c']);

    // A late section with a lower order sorts in first and remounts nobody (ui-surfaces 3, 5).
    await act(async () => { registerDevMenuSection({ id: 'a', title: 'Section A', order: 10, load: async () => bodyOf('a') }, OWNER); });
    await screen.findByTestId('body-a');
    expect(order()).toEqual(['a', 'b', 'c']);
    expect(mounts).toEqual({ a: 1, b: 1, c: 1 });
  });

  it('a released section disappears; registered again it returns to its own place (ui-surfaces 3, 6)', async () => {
    const offB = registerDevMenuSection({ id: 'b', title: 'Section B', load: async () => bodyOf('b') }, OWNER);
    registerDevMenuSection({ id: 'c', title: 'Section C', load: async () => bodyOf('c') }, OWNER);
    render(<DevMenuSectionsHost serveInfo={SERVE} />);
    await screen.findByTestId('body-c');
    act(() => offB());
    expect(order()).toEqual(['c']);
    await act(async () => { registerDevMenuSection({ id: 'b', title: 'Section B', load: async () => bodyOf('b') }, OWNER); });
    expect(order()).toEqual(['b', 'c']);
    act(() => unregisterDevMenuSections(OWNER));
    expect(order()).toEqual([]);
    expect(devMenuSections().filter((s) => s.owner === OWNER)).toEqual([]);
  });

  it('a failing body shows its error and leaves the other sections alone', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    registerDevMenuSection({ id: 'bad', title: 'Bad', load: async () => { throw new Error('boom'); } }, OWNER);
    registerDevMenuSection({ id: 'ok', title: 'Ok', load: async () => bodyOf('ok') }, OWNER);
    render(<DevMenuSectionsHost serveInfo={SERVE} />);
    expect((await screen.findByTestId('dev-menu-section-error-bad')).textContent).toContain('boom');
    await screen.findByTestId('body-ok');
    vi.restoreAllMocks();
  });

  it('a re-registration after a failed load starts with a fresh error boundary (review W3)', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    registerDevMenuSection({ id: 'flaky', title: 'Flaky', load: async () => { throw new Error('first try'); } }, OWNER);
    render(<DevMenuSectionsHost serveInfo={SERVE} />);
    await screen.findByTestId('dev-menu-section-error-flaky');
    await act(async () => { registerDevMenuSection({ id: 'flaky', title: 'Flaky', load: async () => bodyOf('flaky') }, OWNER); });
    await screen.findByTestId('body-flaky');
    expect(screen.queryByTestId('dev-menu-section-error-flaky')).toBeNull();
    vi.restoreAllMocks();
  });

  it('renders nothing off the dev server (RV_SERVE_INFO === null)', () => {
    const load = vi.fn(async () => bodyOf('x'));
    registerDevMenuSection({ id: 'x', title: 'X', load }, OWNER);
    const { container } = render(<DevMenuSectionsHost serveInfo={null} />);
    expect(container.innerHTML).toBe('');
    expect(load).not.toHaveBeenCalled();
  });

  it('the popover mounts the host below its fixed sections', () => {
    const src = popoverSource;
    const flags = src.indexOf('Read at load time');
    const host = src.indexOf('<DevMenuSectionsHost />');
    // The host loads lazily (ui-surfaces 10): not in the startup graph.
    expect(src).toContain("lazy(() => import('./DevMenuSectionsHost')");
    expect(flags).toBeGreaterThan(0);
    expect(host).toBeGreaterThan(flags);
  });
});
