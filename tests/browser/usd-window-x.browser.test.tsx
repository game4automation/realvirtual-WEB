// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2578 fix round 10, item 1 — Thomas: "the USD window has no X". In real
 * Chromium, with the real USD button, the real plugin (which registers the
 * window under `usd`) and the real FloatingPanel: the button opens the USD
 * window, its X "Close" closes it and the button's `aria-pressed` returns to
 * false; Escape the same; a second click on the button closes it too (toggle).
 */

import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
vi.setConfig({ testTimeout: 30_000 });
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { ThemeProvider } from '@mui/material/styles';
import { rvDarkTheme } from '../../src/core/hmi/theme';
import { RVViewerProvider } from '../../src/hooks/use-viewer';
import { UIPluginRegistry } from '../../src/core/rv-ui-registry';
import type { RVViewer } from '../../src/core/rv-viewer';
import { UsdLiveLinkPlugin } from '../../src/plugins/usd-live-link/usd-live-link-plugin';
import { LiveLinkStore } from '../../src/plugins/usd-live-link/live-link-store';
import { USD_MENU_ID, UsdToolButton } from '../../src/plugins/usd-live-link/UsdToolButton';
import { _resetWindowStack } from '../../src/core/hmi/window-stack';
import { preloadWindowCommandsForTests } from '../helpers/window-commands';

let plugin: UsdLiveLinkPlugin | null = null;

function mount() {
  plugin = new UsdLiveLinkPlugin({ store: new LiveLinkStore({ port: 8765, token: '', rateHz: 30 }) });
  const viewer = {
    uiRegistry: new UIPluginRegistry(),
    on: () => () => {},
    getPlugin: (id: string) => (id === 'usd-live-link' ? plugin : undefined),
  } as unknown as RVViewer;
  plugin.init(viewer);
  render(
    <ThemeProvider theme={rvDarkTheme}>
      <RVViewerProvider value={viewer}>
        <UsdToolButton viewer={viewer} />
      </RVViewerProvider>
    </ThemeProvider>,
  );
}

const button = () => screen.getByTestId('usd-tool-button');
// `?? null`: without it a missing element is `undefined`, which `not.toBeNull()` accepts — the
// open wait passed before the lazy window body had mounted, and `toBeNull()` rejected a closed window.
const usdWindow = (): HTMLElement | null =>
  (document.getElementById(USD_MENU_ID)?.closest('[role="dialog"]') as HTMLElement | null | undefined) ?? null;

beforeAll(async () => { await preloadWindowCommandsForTests(); });
afterEach(() => {
  cleanup();
  plugin?.dispose();
  plugin = null;
  _resetWindowStack();
});

describe('USD window X (plan-2578 fix 10, item 1)', () => {
  it('the button opens it, its X "Close" closes it and the button is unpressed again', async () => {
    mount();
    expect(button().getAttribute('aria-pressed')).toBe('false');
    fireEvent.click(button());
    await waitFor(() => expect(usdWindow()).not.toBeNull());
    expect(button().getAttribute('aria-pressed')).toBe('true');
    const x = within(usdWindow()!).getByRole('button', { name: 'Close' });
    expect(x).toBeVisible();
    fireEvent.click(x);
    await waitFor(() => expect(usdWindow()).toBeNull());
    expect(button().getAttribute('aria-pressed')).toBe('false');
  });

  it('Escape closes it; a second click on the button closes it (toggle)', async () => {
    mount();
    fireEvent.click(button());
    await waitFor(() => expect(usdWindow()).not.toBeNull());
    (document.activeElement as HTMLElement | null)?.blur();
    fireEvent.keyDown(window, { key: 'Escape' });
    await waitFor(() => expect(usdWindow()).toBeNull());
    expect(button().getAttribute('aria-pressed')).toBe('false');

    fireEvent.click(button());
    await waitFor(() => expect(usdWindow()).not.toBeNull());
    fireEvent.click(button());
    await waitFor(() => expect(usdWindow()).toBeNull());
    expect(button().getAttribute('aria-pressed')).toBe('false');
  });
});
