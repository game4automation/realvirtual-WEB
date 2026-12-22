// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useSyncExternalStore } from 'react';
import { Group } from 'three';
import { PluginContextImpl } from '../src/core/rv-plugin-context';
import { activateContext, isContextActive, resetDynamicContexts, setGameView } from '../src/core/hmi/ui-context-store';
import type { RVViewer } from '../src/core/rv-viewer';
import { FeatureLoader } from '../src/core/rv-feature-loader';
import { defineGameViewFeature } from '../src/features/game-view.register';
import { GameViewPlugin } from '../src/features/game-view.body';
import { enterRecordingHmi, exitRecordingHmi, minimalShell, subscribeMinimalShell } from '../src/core/engine/rv-recording-hmi';
import { getSoundSettings, __reloadSoundSettingsForTest, setSoundEnabled, SOUND_ENABLED_KEY } from '../src/core/hmi/sound-settings-store';
import { initSceneStore } from '../src/core/hmi/scene/scene-store-singleton';
import { sceneSettingsStartFixture } from './helpers/scene-settings-start-fixture';
import '../src/core/hmi/rv-web-operator-panel-field-renderer';
import { modelSettingsFixture } from './helpers/model-settings-fixture';

const device = vi.hoisted(() => ({ mobile: false }));
vi.mock('../src/hooks/use-mobile-layout', async original => ({
  ...await original<typeof import('../src/hooks/use-mobile-layout')>(), isMobileDevice: () => device.mobile,
}));
const gate = (enabled: boolean) => vi.stubGlobal('__RV_RELEASED_GATES__',
  enabled ? ['modelSettings.topNode', 'hmi.gameView'] : ['modelSettings.topNode']);

const plugins: GameViewPlugin[] = [];
afterEach(() => {
  cleanup();
  for (const p of plugins.splice(0)) p.dispose();
  resetDynamicContexts();
  exitRecordingHmi();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  localStorage.removeItem(SOUND_ENABLED_KEY);
  __reloadSoundSettingsForTest();
});

function attach(viewer: RVViewer) {
  const instance = new GameViewPlugin();
  plugins.push(instance);
  const ctx = new PluginContextImpl(viewer, instance.id);
  vi.spyOn(ctx, 'whenSceneReady').mockResolvedValue(undefined);
  instance.init(viewer, ctx);
  instance.onModelLoaded();
  return instance;
}

function Probe() {
  const shell = useSyncExternalStore(subscribeMinimalShell, minimalShell);
  return shell ? <div {...shell.attrs}><style>{shell.css}</style></div> : null;
}

describe('document-bound game view', () => {
  it('rejects configured game-view at boot and model restore and checks the gate at shell entry', async () => {
    gate(false);
    const ui = { initialContexts: ['game-view', 'kiosk'] };
    const { container } = render(<Probe />);
    act(() => ui.initialContexts.forEach(activateContext));
    expect(isContextActive('kiosk')).toBe(true);
    expect(isContextActive('game-view')).toBe(false);
    expect(minimalShell()).toBeNull();
    const owner = new GameViewPlugin();
    try {
      act(() => setGameView(owner, true));
      expect(isContextActive('game-view')).toBe(true);
      act(() => resetDynamicContexts(ui.initialContexts));
      expect(minimalShell()).toBeNull();
      expect(container.querySelector('[data-rv-game-shell]')).toBeNull();
      act(() => { enterRecordingHmi({}); });
      expect(container.querySelector('[data-rv-recording-shell]')).toBeTruthy();
      act(() => exitRecordingHmi());
      expect(minimalShell()).toBeNull();
    } finally { act(() => setGameView(owner, false)); }
    act(() => resetDynamicContexts(ui.initialContexts));
    expect(isContextActive('game-view')).toBe(false);
    gate(true);
    const f = await sceneSettingsStartFixture({ SceneSettings: { ViewerUi: 'Never' } });
    const p = attach(f.viewer);
    await act(async () => { await Promise.resolve(); });
    expect(container.querySelector('[data-rv-game-shell]')).toBeTruthy();
    gate(false);
    expect(minimalShell()).toBeNull();
    gate(true);
    expect(minimalShell()).toBe(p.shell);
    act(() => { p.onDeactivate(); resetDynamicContexts(ui.initialContexts); });
    expect(container.querySelector('[data-rv-game-shell]')).toBeNull();
  });

  it.each([true, false])('keeps independent histories and contributions, first viewer removed first=%s', async first => {
    gate(true);
    const a = await sceneSettingsStartFixture({ SceneSettings: { ViewerUi: 'Never', StartSound: 'On' } });
    const b = await sceneSettingsStartFixture({ SceneSettings: { ViewerUi: 'Always', StartSound: 'Muted' } });
    expect(initSceneStore(a.viewer)).toBe(a.store);
    expect(initSceneStore(b.viewer)).toBe(b.store);
    const pa = attach(a.viewer), pb = attach(b.viewer);
    await Promise.resolve();
    expect(pa.isBoundTo(a.store.document, a.viewer.currentModelRoot!, a.viewer.documentOpenId)).toBe(true);
    expect(pb.isBoundTo(b.store.document, b.viewer.currentModelRoot!, b.viewer.documentOpenId)).toBe(true);
    expect(pa.isBoundTo(b.store.document, a.viewer.currentModelRoot!, a.viewer.documentOpenId)).toBe(false);
    expect(minimalShell()).toBeTruthy();
    expect(getSoundSettings().enabled).toBe(true);
    expect((await a.patch({ ViewerUi: 'Always', StartSound: 'Muted' })).ok).toBe(true);
    expect(minimalShell()).toBeNull();
    expect(getSoundSettings().enabled).toBe(false);
    await a.store.document.undo();
    expect((await b.patch({ ViewerUi: 'Never', StartSound: 'On' })).ok).toBe(true);
    const [removed, remaining] = first ? [pa, pb] : [pb, pa];
    removed.dispose();
    resetDynamicContexts(['kiosk']);
    expect(minimalShell()).toBeTruthy();
    expect(getSoundSettings().enabled).toBe(true);
    remaining.onDeactivate();
    expect(minimalShell()).toBeNull();
    expect(getSoundSettings().enabled).toBe(false);
    await b.store.document.undo();
    await b.store.document.redo();
    expect(minimalShell()).toBeNull();
  });

  it('never adopts the active editor history of another viewer', async () => {
    gate(true);
    const a = await sceneSettingsStartFixture();
    const b = await modelSettingsFixture();
    Object.assign(a.viewer, { modes: { activeMode: 'editor' } });
    const pa = attach(a.viewer), pb = attach(b.viewer);
    await Promise.resolve();
    expect(pa.isBoundTo(b.doc.document, a.viewer.currentModelRoot!, a.viewer.documentOpenId)).toBe(false);
    expect(pb.isBoundTo(b.doc.document, b.root, b.viewer.documentOpenId)).toBe(true);
  });

  for (const enabled of [false, true]) for (const mobile of [false, true]) {
    it.each(['Always', 'DesktopOnly', 'Never'])(`%s mobile=${mobile} gate=${enabled}`, async ViewerUi => {
      gate(enabled);
      device.mobile = mobile;
      const root = new Group();
      root.userData.realvirtual = { SceneSettings: { ViewerUi, StartSound: 'On' } };
      const viewer = { currentModelRoot: root, documentOpenId: 1, modes: { activeMode: 'hmi' }, on: () => () => {} } as unknown as RVViewer;
      const loader = new FeatureLoader(viewer);
      defineGameViewFeature(loader);
      expect(loader.isDeclared('game-view')).toBe(enabled);
      expect(loader.isActive('game-view')).toBe(false);
      const p = attach(viewer);
      await Promise.resolve();
      expect(!!minimalShell()).toBe(enabled && (ViewerUi === 'Never' || mobile && ViewerUi === 'DesktopOnly'));
      expect(getSoundSettings().enabled).toBe(enabled);
      p.onDeactivate();
      expect(minimalShell()).toBeNull();
      expect(getSoundSettings().enabled).toBe(false);
      if (!enabled) {
        setSoundEnabled(true);
        p.onActivate();
        await Promise.resolve();
        expect(getSoundSettings().enabled).toBe(true);
      }
    });
  }

  it.each([false, true])('withholds five editors in the generic inspector, invalid=%s', async invalid => {
    vi.stubGlobal('__RV_RELEASED_GATES__', []);
    const f = await modelSettingsFixture();
    const scene = { ViewerUi: invalid ? 'BadUi' : 'Never', StartSound: invalid ? 'BadSound' : 'On', StartEnabled: true };
    const panel = { Placement: invalid ? 'BadPlacement' : 'Floating', Area: invalid ? 'BadArea' : 'middle-left',
      ShowOn: invalid ? 'BadDevice' : 'Mobile', Dock: 'top-left', Config: '{}' };
    const authored = structuredClone({ scene, panel });
    f.root.userData.realvirtual = { SceneSettings: scene, WebOperatorPanel: panel };
    // Both section content and its warning component suspend independently of the rows.
    // Load both modules before rendering so act can flush their lazy mounts in either case.
    await Promise.all([
      import('../src/core/hmi/RegisteredSectionContentBody'),
      import('../src/core/hmi/PresentationWarnings'),
    ]);
    const { container } = await act(async () => f.mount());
    const row = (key: string) => container.querySelector('[data-field="' + key + '"]');
    await waitFor(() => {
      expect(row('StartEnabled')).toBeTruthy();
      expect(row('Dock')).toBeTruthy();
    });
    if (invalid) {
      await waitFor(() => {
        const notes = screen.getAllByRole('note').filter(note => note.textContent?.includes('Invalid presentation values'));
        expect(notes).toHaveLength(2);
        for (const value of ['BadUi', 'BadSound', 'BadPlacement', 'BadArea', 'BadDevice']) {
          expect(notes.some(note => note.textContent?.includes(value))).toBe(true);
        }
      }, { timeout: 5000 });
    } else expect(container.textContent).not.toContain('Invalid presentation values');
    for (const key of ['ViewerUi', 'StartSound', 'Placement', 'Area', 'ShowOn']) {
      expect(row(key)).toBeNull();
      expect(screen.queryByRole('combobox', { name: key })).toBeNull();
    }
    expect(f.root.userData.realvirtual).toEqual({ SceneSettings: authored.scene, WebOperatorPanel: authored.panel });
    expect(f.write).not.toHaveBeenCalled();
  });

  it('updates from history alone, restores insets and ViewCube and leaves notices visible', async () => {
    gate(true);
    const f = await sceneSettingsStartFixture();
    const p = attach(f.viewer);
    const { container } = render(<><Probe /><div id="rv-viewport" style={{ left: 91, top: 44 }} />
      <div className="rv-orientation-gizmo" /><div id="rv-watermark" /><div id="rv-demo-notice" /></>);
    const css = (selector: string) => getComputedStyle(container.querySelector(selector)!);
    await act(async () => { await f.patch({ ViewerUi: 'Never', StartSound: 'On' }); });
    expect(container.querySelector('[data-rv-game-shell]')).toBeTruthy();
    expect(css('#rv-viewport').left).toBe('0px');
    expect(css('.rv-orientation-gizmo').visibility).toBe('hidden');
    for (const id of ['#rv-watermark', '#rv-demo-notice']) expect(css(id).visibility).toBe('visible');
    act(() => { enterRecordingHmi({}); });
    expect(container.querySelector('[data-rv-recording-shell]')).toBeTruthy();
    act(() => exitRecordingHmi());
    expect(container.querySelector('[data-rv-game-shell]')).toBeTruthy();
    await act(async () => { await f.store.document.undo(); });
    expect(minimalShell()).toBeNull();
    expect(css('#rv-viewport').left).toBe('91px');
    expect(css('#rv-viewport').top).toBe('44px');
    expect(css('.rv-orientation-gizmo').visibility).toBe('visible');
    await act(async () => { await f.store.document.redo(); });
    expect(container.querySelector('[data-rv-game-shell]')).toBeTruthy();
    act(() => p.onModelCleared());
    expect(getSoundSettings().enabled).toBe(false);
    Object.assign(f.viewer, { currentModelRoot: new Group(), documentOpenId: 2 });
    await act(async () => { p.onModelLoaded(); });
    expect(minimalShell()).toBeNull();
  });

  it('edits the root beside a legacy layout via the standard enum row in the editor', async () => {
    gate(true);
    const f = await modelSettingsFixture();
    const p = attach(f.viewer);
    const ensure = vi.spyOn(f.viewer.features, 'ensure').mockResolvedValue(undefined);
    vi.spyOn(f.viewer.features, 'isActive').mockReturnValue(true);
    const lookup = f.viewer.getPlugin.bind(f.viewer);
    Object.assign(f.viewer, { isPluginDisabled: () => false,
      getPlugin: (id: string) => id === 'game-view' ? p : lookup(id) });
    f.mount();
    const select = await screen.findByRole('combobox', { name: 'StartSound' });
    expect(screen.getByText(/takes effect immediately/i)).toBeTruthy();
    fireEvent.mouseDown(select);
    fireEvent.click(await screen.findByRole('option', { name: 'On' }));
    await waitFor(() => expect(f.doc.document.opCount).toBe(1));
    expect(ensure).toHaveBeenCalledWith('game-view', 'component:SceneSettings');
    expect(f.root.userData.realvirtual.SceneSettings).toEqual({ StartSound: 'On' });
    expect(f.root.userData.realvirtual.WebStartLayout).toEqual({ SpeedFactor: 1 });
    expect(getSoundSettings().enabled).toBe(true);
    await act(async () => { await f.doc.undo(); });
    expect(getSoundSettings().enabled).toBe(false);
    await act(async () => { await f.doc.redo(); });
    expect(getSoundSettings().enabled).toBe(true);
    p.dispose();
    expect(getSoundSettings().enabled).toBe(false);
  });
});
