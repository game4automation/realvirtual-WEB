// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { page } from 'vitest/browser';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { commandRegistry } from '../src/core/hmi/rv-command-registry';
import { UIPluginRegistry } from '../src/core/rv-ui-registry';
import type { RVViewer } from '../src/core/rv-viewer';
import type { RVViewerPlugin } from '../src/core/rv-plugin';
import { setAppConfig } from '../src/core/rv-app-config';
import { setShareEnabled } from '../src/core/share/rv-share-setting';
import { clearShareDialog, shareDialogRequested } from '../src/core/share/share-dialog-store';
import { SharePlugin } from '../src/core/share/share-plugin';
import { ShareButton, shareButtonVisible } from '../src/core/share/ShareButton';
import { SlotRenderer } from '../src/core/hmi/HMIShell';
import { RVViewerProvider } from '../src/hooks/use-viewer';
import { _resetStore, activateContext, evaluateVisibilityRule } from '../src/core/hmi/ui-context-store';
import { buildSharedGlbInfo } from '../src/core/share/rv-share-meta';
import { clearSharedGlb, setSharedGlb } from '../src/core/share/rv-share-store';
import { pluginParticipatesInMode } from '../src/core/rv-mode-manager';
import { buildSettingsSearchItems, matchSettings } from '../src/core/hmi/settings/settings-search';
import { shareGlbBytes } from './helpers/share-glb-fixture';

beforeEach(() => { setAppConfig({}); setShareEnabled(true); });
afterEach(async () => { cleanup(); clearSharedGlb(); _resetStore(); clearShareDialog(); setAppConfig({}); localStorage.removeItem('rv-share-enabled'); await page.viewport(1280, 720); });

function renderSlot(mode: string, build?: { privateBuild?: boolean; embedBuild?: boolean }) {
  const plugin = new SharePlugin();
  const registry = new UIPluginRegistry();
  if (build) plugin.slots[0] = { ...plugin.slots[0], component: props => <ShareButton {...props} {...build} /> };
  registry.register(plugin);
  activateContext(`mode:${mode}`);
  const viewer = { uiRegistry: registry, modes: { activeMode: mode } } as RVViewer;
  plugin.init(viewer);
  render(<RVViewerProvider value={viewer}><SlotRenderer slot="toolbar-button" /></RVViewerProvider>);
  return { plugin, registry, viewer };
}

describe('plan-2320: settings search finds Sharing', () => {
  it('"share" and "share link" find the real Sharing declaration', () => {
    const entry = new SharePlugin().slots.find(s => s.slot === 'settings-tab')!;
    const items = buildSettingsSearchItems([{ id: 'plugin:share', label: 'Sharing', group: 'connectivity', order: 230 }], {}, [{ id: 'plugin:share', entry }]);
    expect(matchSettings(items, 'share')[0]?.anchor).toBe('sharing');
    expect(matchSettings(items, 'share link')[0]?.anchor).toBe('sharing');
  });
});

describe('plan-2250 9.7: independent Share TopBar entry', () => {
  it.each([390, 844, 899, 900, 1280])('uses the HMI mobile breakpoint at %s px', async width => {
    await page.viewport(width, 844);
    renderSlot('hmi');
    await waitFor(() => expect(!!screen.queryByRole('button', { name: 'Share this model' })).toBe(width >= 900));
  });

  it('reacts to crossing the breakpoint without unregistering share.open', async () => {
    await page.viewport(900, 844);
    const { registry, viewer } = renderSlot('hmi');
    expect(screen.getByRole('button', { name: 'Share this model' })).toBeTruthy();
    await page.viewport(899, 844);
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Share this model' })).toBeNull());
    expect(registry.getSlotComponents('toolbar-button')).toHaveLength(1);
    await act(async () => {
      expect(await commandRegistry.execute('share.open', {}, { origin: 'ui', viewer })).toMatchObject({ ok: true });
    });
    expect(shareDialogRequested()).toBe(true);
    await page.viewport(900, 844);
    expect(await screen.findByRole('button', { name: 'Share this model' })).toBeTruthy();
  });

  for (const mode of ['viewer', 'hmi', 'des', 'planner', 'commissioning', 'editor'] as const) {
    it(`is rendered through the slot registry in ${mode}`, () => {
      const { plugin, registry } = renderSlot(mode);
      const [entry] = registry.getSlotComponents('toolbar-button');
      expect(entry.visibilityId).toBe('share-button');
      expect(pluginParticipatesInMode(plugin as RVViewerPlugin, mode)).toBe(true);
      expect(evaluateVisibilityRule(entry.visibilityRule!, new Set([`mode:${mode}`]))).toBe(true);
      expect(entry.visibilityRule?.hiddenIn?.some(context => context.startsWith('mode:'))).toBe(false);
      expect(screen.getByRole('button', { name: 'Share this model' })).toBeTruthy();
      expect(registry.getSlotComponents('toolbar-button-leading')).toHaveLength(0);
    });
  }

  it('hides the registered entry in CONNECT embed', () => {
    activateContext('connect-embed');
    renderSlot('hmi');
    expect(screen.queryByRole('button', { name: 'Share this model' })).toBeNull();
  });

  it('renders the button in a private build once enabled', () => {
    renderSlot('editor', { privateBuild: true });
    expect(screen.getByRole('button', { name: 'Share this model' })).toBeTruthy();
  });

  it('hides the button in an embed build', () => {
    renderSlot('editor', { embedBuild: true });
    expect(screen.queryByRole('button', { name: 'Share this model' })).toBeNull();
  });

  it('hides when disabled and reacts to the settings switch', () => {
    setShareEnabled(false);
    renderSlot('viewer');
    expect(screen.queryByRole('button', { name: 'Share this model' })).toBeNull();
    act(() => setShareEnabled(true));
    fireEvent.click(screen.getByRole('button', { name: 'Share this model' }));
    expect(shareDialogRequested()).toBe(true);
    act(() => setShareEnabled(false));
    expect(screen.queryByRole('button', { name: 'Share this model' })).toBeNull();
  });

  it('hides it for a loaded viewer-locked share', () => {
    const url = 'https://example.org/model.glb';
    setSharedGlb({ ...buildSharedGlbInfo({ url }), tier: 'demo' },
      { bytes: shareGlbBytes(), finalUrl: url, contentType: 'model/gltf-binary' });
    renderSlot('viewer');
    expect(screen.queryByRole('button', { name: 'Share this model' })).toBeNull();
  });

  it('uses embed and receiver context as presentation gates', () => {
    const normal = { privateBuild: false, embed: false, receiver: false };
    expect(shareButtonVisible(normal)).toBe(true);
    expect(shareButtonVisible({ ...normal, privateBuild: true })).toBe(true);
    for (const key of ['embed', 'receiver']) {
      expect(shareButtonVisible({ ...normal, [key]: true })).toBe(false);
    }
  });

  it('keeps sharing available for a future tier without viewer lock', () => {
    const url = 'https://example.org/model.glb';
    setSharedGlb({ ...buildSharedGlbInfo({ url }), tier: 'commercial' },
      { bytes: shareGlbBytes(), finalUrl: url, contentType: null });
    renderSlot('viewer');
    expect(screen.getByRole('button', { name: 'Share this model' })).toBeTruthy();
  });
});
