// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { TryThisCard, TryThisStore, TryThisMenuRow, TryThisPlugin, tryThisSeenKey } from '../src/features/try-this.body';
import { setStartupModalOpen, _resetStartupModalCoordinatorForTests } from '../src/core/hmi/startup-modal-coordinator';
import { _resetStore, activateContext } from '../src/core/hmi/ui-context-store';
import { setAnalyticsQuestionOpen } from '../src/core/consent-store';
afterEach(() => { cleanup(); localStorage.clear(); _resetStartupModalCoordinatorForTests(); _resetStore(); setAnalyticsQuestionOpen(false); });
it('LOP #971: waits while the analytics question is open and marks seen only once shown', () => {
 const store = new TryThisStore(); setAnalyticsQuestionOpen(true);
 store.update('rv-try-this-seen:p:consent', ['Press Play']); render(<TryThisCard store={store} />);
 expect(screen.queryByTestId('try-this-card')).toBeNull();
 expect(localStorage.getItem('rv-try-this-seen:p:consent')).toBeNull();
 act(() => setAnalyticsQuestionOpen(false));
 expect(screen.getByText('Press Play')).toBeTruthy();
 expect(localStorage.getItem('rv-try-this-seen:p:consent')).toBe('1');
});
it('waits for startup, marks seen at display, dismisses, reopens and updates texts', () => {
 const store = new TryThisStore(); setStartupModalOpen('welcome', true);
 store.update('rv-try-this-seen:p:d', ['Press Play']); render(<TryThisCard store={store} />);
 expect(screen.queryByText('Press Play')).toBeNull(); expect(localStorage.getItem('rv-try-this-seen:p:d')).toBeNull();
 act(() => setStartupModalOpen('welcome', false)); expect(screen.getByText('Press Play')).toBeTruthy();
 expect(localStorage.getItem('rv-try-this-seen:p:d')).toBe('1');
 fireEvent.click(screen.getByLabelText('Dismiss')); expect(screen.queryByText('Press Play')).toBeNull();
 act(() => store.reopen()); act(() => store.update('rv-try-this-seen:p:d', ['Programs']));
 expect(screen.getByText('Programs')).toBeTruthy();
 act(() => store.clear()); act(() => store.update('rv-try-this-seen:p:d', ['Press Play']));
 expect(screen.queryByText('Press Play')).toBeNull();
});
it('hides empty hints and viewer mode', () => {
 const store = new TryThisStore(); store.update('key', []); render(<TryThisCard store={store} />);
 expect(screen.queryByTestId('try-this-card')).toBeNull();
 act(() => activateContext('mode:viewer')); act(() => store.update('key', ['Play']));
 expect(screen.queryByTestId('try-this-card')).toBeNull();
});
it('keys shares independently and ignores stale project identities', () => {
 const p = { source: 'share' as const, trusted: false, digest: 'first' };
 const a = tryThisSeenKey(p, 'old', 'old'); const b = tryThisSeenKey({ ...p, digest: 'second' }, 'old', 'old');
 expect(a).not.toBe(b); const store = new TryThisStore();
 store.update(a, ['Same']); store.shown(); store.clear(); store.update(b, ['Same']); expect(store.getSnapshot().open).toBe(true);
 store.clear(); store.update(a, ['Same']); expect(store.getSnapshot().open).toBe(false);
});

vi.mock('../src/core/project/project-store', () => ({ getProjectStore: () => ({ getProject: () => null }) }));
vi.mock('../src/core/hmi/scene/scene-store-ref', () => ({ getSceneStore: () => null }));
vi.mock('../src/core/editor/active-asset-store', async (importOriginal) => ({
 ...await importOriginal<typeof import('../src/core/editor/active-asset-store')>(),
 getActiveAssetContext: () => null,
 subscribeActiveAsset: () => () => {},
}));
it('overflow entry reopens a dismissed hint', () => {
 const store = new TryThisStore(); store.update('rv-try-this-seen:menu:test', ['Play']); store.dismiss();
 render(<><TryThisCard store={store} /><TryThisMenuRow store={store} /></>);
 fireEvent.click(screen.getByText('Try this')); expect(screen.getByText('Play')).toBeTruthy();
});
it('discards delayed activation on document replacement and releases registrations on every teardown', async () => {
 let resolveReady!: (result: { openId: number }) => void;
 let openId = 1;
 const release = vi.fn(); const registerUISlots = vi.fn(() => release);
 const root = { userData: { realvirtual: { Showcase: { TryThis: ['Play'] } } } };
 const context = {
  get documentOpenId() { return openId; }, documentRoot: () => root,
  modelProvenance: { source: 'share', trusted: false, digest: 'file' },
  whenDocumentOpened: () => new Promise<{ openId: number }>(resolve => { resolveReady = resolve; }), registerUISlots,
 };
 const plugin = new TryThisPlugin();
 plugin.init({} as never, context as never);
 plugin.onModelLoaded(); openId = 2; resolveReady({ openId: 1 }); await Promise.resolve();
 expect(registerUISlots).not.toHaveBeenCalled();
 for (const teardown of [() => plugin.onModelCleared(), () => plugin.onDeactivate(), () => plugin.dispose()]) {
  plugin.onModelLoaded(); resolveReady({ openId: 2 }); await Promise.resolve();
  expect(plugin.store.getSnapshot().texts).toEqual(['Play']);
  teardown(); expect(plugin.store.getSnapshot().texts).toEqual([]);
 }
 expect(release).toHaveBeenCalledTimes(3);
});

it('declares only the Showcase trigger and defers the body import', async () => {
 const { defineTryThisFeature } = await import('../src/features/try-this.register');
 const define = vi.fn(); defineTryThisFeature({ define } as never);
 expect(define.mock.calls[0][0].activation).toEqual(['component:Showcase']);
 expect(define.mock.calls[0][0].id).toBe('try-this');
});

it('loads Try this through the real feature loader when Showcase arrives late', async () => {
  const { FeatureLoader } = await import('../src/core/rv-feature-loader');
  const { defineTryThisFeature } = await import('../src/features/try-this.register');
  const { UIPluginRegistry } = await import('../src/core/rv-ui-registry');
  const { RVViewerProvider } = await import('../src/hooks/use-viewer');
  const registry = new UIPluginRegistry();
  const root = { userData: { realvirtual: {} as Record<string, unknown> } };
  let plugin: TryThisPlugin | undefined;
  const context = {
    documentOpenId: 1, documentRoot: () => root,
    modelProvenance: { source: 'share', trusted: false, digest: 'late-showcase' },
    whenDocumentOpened: async () => ({ openId: 1 }),
    registerUISlots: (slots: Parameters<typeof registry.register>[0]['slots']) => {
      registry.register({ id: 'try-this', slots });
      return () => registry.unregister('try-this');
    },
  };
  // Plugins by id like the real viewer: the Showcase feature also adds the demo-notice plugin.
  const plugins = new Map<string, { dispose(): void }>();
  const viewer = {
    on: () => () => {}, getPlugin: (id: string) => plugins.get(id),
    use: (next: TryThisPlugin) => {
      plugins.set(next.id, next);
      if (next instanceof TryThisPlugin) plugin = next;
      next.init(viewer as never, context as never); next.onModelLoaded();
    },
  };
  const loader = new FeatureLoader(viewer as never);
  try {
    // Exercise late activation with the feature released, independently of build audience.
    vi.stubGlobal('__RV_RELEASED_GATES__', ['showcase.tryThis']);
    defineTryThisFeature(loader);
    await loader.ensureForComponentTypes([]);
    expect(plugin).toBeUndefined();
    root.userData.realvirtual.Showcase = { TryThis: ['Late instruction'] };
    await act(async () => { await loader.ensureForComponentTypes(['Showcase']); });
    await vi.waitFor(() => expect(registry.getSlotComponents('hint')).toHaveLength(1));
    const Card = registry.getSlotComponents('hint')[0].component;
    render(<RVViewerProvider value={viewer as never}><Card viewer={viewer as never} /></RVViewerProvider>);
    expect(screen.getByText('Late instruction')).toBeTruthy();
  } finally { for (const p of plugins.values()) p.dispose(); vi.unstubAllGlobals(); }
});
