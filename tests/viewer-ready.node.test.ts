// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { Page } from 'playwright/test';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { openDemoPage, waitForViewerReady } from '../e2e/_viewer-ready';

afterEach(() => vi.unstubAllGlobals());

describe('viewer readiness', () => {
  it('waits for scene materialisation and then for Preparing scene… to disappear', async () => {
    let settle!: () => void;
    const ready = new Promise<void>((resolveReady) => { settle = resolveReady; });
    const viewer = { currentModelUrl: 'rvproject:Festo.glb', whenSceneReady: vi.fn(() => ready) };
    vi.stubGlobal('window', { viewer });
    vi.stubGlobal('document', { getElementById: () => ({ classList: { contains: () => true } }) });
    const hidden = vi.fn(async () => {});
    const getByText = vi.fn(() => ({ waitFor: hidden }));
    const waitForFunction = vi.fn(async (fn: (url: string) => boolean, url: string) => {
      expect(url).toBe(viewer.currentModelUrl);
      expect(fn('rvproject:Other.glb')).toBe(false);
      expect(fn(url)).toBe(true);
    });
    const page = {
      getByRole: () => ({ isVisible: async () => false }),
      evaluate: async (fn: (arg?: number) => unknown, arg?: number) => fn(arg),
      waitForFunction, getByText,
    } as unknown as Page;
    let finished = false;
    const pending = waitForViewerReady(page, { modelUrl: viewer.currentModelUrl, notices: [] })
      .then((result) => { finished = true; return result; });
    await vi.waitFor(() => expect(viewer.whenSceneReady).toHaveBeenCalledOnce());
    expect(finished).toBe(false);
    expect(hidden).not.toHaveBeenCalled();
    settle();
    expect(await pending).toEqual({ modelUrl: viewer.currentModelUrl, dismissed: [] });
    expect(getByText).toHaveBeenCalledWith('Preparing scene…', { exact: true });
    expect(hidden).toHaveBeenCalledWith(expect.objectContaining({ state: 'hidden' }));
  });
});

describe('browser build freshness', () => {
  function browser(labels: string[]) {
    let currentUrl = 'https://x.test/demo/';
    let index = -1;
    const goto = vi.fn(async (target: string) => {
      currentUrl = new URL(target, currentUrl).href;
      index += 1;
    });
    const page = {
      goto, url: () => currentUrl,
      locator: () => ({ textContent: async () => labels[Math.min(index, labels.length - 1)] }),
    } as unknown as Page;
    return { page, goto };
  }

  it('keeps a matching browser build without reloading', async () => {
    const { page, goto } = browser(['v6.8.2 · build 682']);
    await openDemoPage(page, '?doc=hmi&welcome=0', 'v6.8.2 · build 682');
    expect(goto).toHaveBeenCalledTimes(1);
  });

  it('reloads a stale build once and preserves the document and welcome options', async () => {
    const { page, goto } = browser(['v6.8.1 · build 681', 'v6.8.2 · build 682']);
    await openDemoPage(page, '?doc=hmi&welcome=0', 'v6.8.2 · build 682');
    expect(goto).toHaveBeenCalledTimes(2);
    const retried = new URL(goto.mock.calls[1][0]);
    expect(retried.pathname).toBe('/demo/');
    expect(retried.searchParams.get('doc')).toBe('hmi');
    expect(retried.searchParams.get('welcome')).toBe('0');
    expect(retried.searchParams.has('rvSmokeFresh')).toBe(true);
  });

  it('fails when cache-busting still returns the wrong build', async () => {
    const { page, goto } = browser(['v6.8.1 · build 681']);
    await expect(openDemoPage(page, '?doc=hmi', 'v6.8.2 · build 682')).rejects.toThrow('stale browser build');
    expect(goto).toHaveBeenCalledTimes(2);
  });
});
