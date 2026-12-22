// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2320 regression: with `React.lazy` + `<Suspense fallback={null}>` the Settings panel
 * reserved its 700 px but never committed in the running viewer (the retry render of a
 * suspended lazy element is time-sliced and the live viewer's updates restarted it forever;
 * a section body stayed an empty box for the same reason). Chunks that mount into the
 * Settings window now arrive through `deferredComponent`, an ordinary state update. This
 * pins that contract: the chunk stays lazy, the mount never suspends, a failed import still
 * reaches the surrounding LazyPanelBoundary.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useLayoutEffect } from 'react';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { deferredComponent } from '../src/core/hmi/deferred-component';
import { LazyPanelBoundary } from '../src/core/hmi/LazyPanelBoundary';
import topBarSource from '../src/core/hmi/TopBar.tsx?raw';
import settingsPanelSource from '../src/core/hmi/SettingsPanel.tsx?raw';

afterEach(() => cleanup());

describe('deferredComponent', () => {
  it('does not import before first render and never suspends (no Suspense boundary needed)', async () => {
    const load = vi.fn(async () => ({ default: ({ label }: { label: string }) => <p>{label} loaded</p> }));
    const Deferred = deferredComponent(load);
    expect(load).not.toHaveBeenCalled();
    // No <Suspense> wrapper: a suspending component would throw out of render().
    const { container } = render(<Deferred label="body" />);
    expect(container.textContent).toBe('');
    expect(await screen.findByText('body loaded')).toBeTruthy();
    expect(load).toHaveBeenCalledTimes(1);
  });

  it('renders a loaded component synchronously on later mounts', async () => {
    const Deferred = deferredComponent(async () => ({ default: () => <p>cached</p> }));
    const first = render(<Deferred />);
    await screen.findByText('cached');
    first.unmount();
    render(<Deferred />);
    expect(screen.getByText('cached')).toBeTruthy();
  });

  // A synchronous thenable lets the test settle the import inside a sibling's layout effect,
  // i.e. after the remount's render but before the Deferred's passive effect.
  function controlledImport() {
    type M = { default: () => React.JSX.Element };
    let ok!: (m: M) => void;
    let fail!: (e: unknown) => void;
    const thenable = {
      then: (f: (m: M) => void, r: (e: unknown) => void) => {
        ok = m => f(m); fail = e => r(e);
        return new Promise<void>(() => undefined);
      },
    };
    return { load: () => thenable as unknown as Promise<M>, ok: (m: M) => ok(m), fail: (e: unknown) => fail(e) };
  }
  function Settle({ run }: { run: () => void }) { useLayoutEffect(() => { run(); }, []); return null; }

  it('renders when the import resolves between a remount render and its effect', () => {
    const c = controlledImport();
    const Deferred = deferredComponent(c.load);
    render(<Deferred />).unmount(); // starts the import
    render(<><Settle run={() => c.ok({ default: () => <p>late</p> })} /><Deferred /></>);
    expect(screen.getByText('late')).toBeTruthy();
  });

  it('shows the error when the import rejects between a remount render and its effect', () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const c = controlledImport();
    const Deferred = deferredComponent(c.load);
    render(<Deferred />).unmount();
    render(<LazyPanelBoundary label="Settings tab"><Settle run={() => c.fail(new Error('boom'))} /><Deferred /></LazyPanelBoundary>);
    expect(screen.getByTestId('lazy-panel-error')).toBeTruthy();
  });

  it('hands a failed import to the enclosing LazyPanelBoundary', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const Deferred = deferredComponent(() => Promise.reject(new Error('chunk unavailable')) as Promise<{ default: () => null }>);
    render(<LazyPanelBoundary label="Settings tab"><Deferred /></LazyPanelBoundary>);
    await waitFor(() => expect(screen.getByTestId('lazy-panel-error')).toBeTruthy());
  });
});

describe('Settings chunks stay lazy but never suspend', () => {
  it('TopBar mounts SettingsPanel through a dynamic import inside LazyPanelBoundary, not lazy()/Suspense', () => {
    expect(topBarSource).toMatch(/deferredComponent\(\(\) => import\('\.\/SettingsPanel'\)/);
    expect(topBarSource).not.toMatch(/from '\.\/SettingsPanel'/);
    expect(topBarSource).not.toMatch(/\blazy\(/);
    expect(topBarSource).not.toMatch(/<Suspense/);
    expect(topBarSource).toMatch(/<LazyPanelBoundary label="Settings">/);
  });

  it('SettingsPanel loads every tab body through deferredComponent', () => {
    expect(settingsPanelSource).not.toMatch(/\blazy\(/);
    expect(settingsPanelSource.match(/= deferredComponent\(\(\) => import\(/g)?.length).toBeGreaterThanOrEqual(12);
  });
});
