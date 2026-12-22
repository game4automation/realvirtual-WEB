// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * Release fix 6.11.0 (10.12.2026): a reload in a mode with an on-demand feature (the
 * Editor) never shows a page without bars, and the boot never leaves the workspace
 * without a mode. Runs against the real ModeManager; only the feature loader and the
 * loading overlay are doubles.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ModeManager, type ModeHost } from '../src/core/rv-mode-manager';
import { enterBootMode, enterFallbackMode, loadBootModeFeature, showLoadingModeOverlay, type BootModeHost } from '../src/boot/boot-mode-apply';

function world(opts: { editorReady?: boolean } = {}) {
  const host: ModeHost = {
    viewer: {} as ModeHost['viewer'],
    pluginsForMode: vi.fn(() => ({ enable: [], disable: [], activateHooks: [], deactivateHooks: [] })),
    enablePlugin: vi.fn(), disablePlugin: vi.fn(), callPlugin: vi.fn(), setContext: vi.fn(), emit: vi.fn(),
  };
  const modes = new ModeManager(host)
    .register({ id: 'viewer', label: 'Viewer' })
    .register({ id: 'hmi', label: 'HMI' })
    .register({ id: 'planner', label: 'Planner' })
    .register({ id: 'editor', label: 'Editor', runtime: 'detached' });
  const events: string[] = [];
  let editorReady = opts.editorReady ?? false;
  let finishLoad!: () => void;
  let failLoad!: (e: Error) => void;
  const features = {
    isModeReady: (id: string) => id !== 'editor' || editorReady,
    ensureForMode: vi.fn((id: string) => {
      if (id !== 'editor' || editorReady) return Promise.resolve();
      events.push(`load-start:${id}`);
      return new Promise<void>((resolve, reject) => {
        finishLoad = () => { editorReady = true; events.push(`load-done:${id}`); resolve(); };
        failLoad = (e) => { events.push(`load-failed:${id}`); reject(e); };
      });
    }),
  };
  const showModeOverlay = vi.fn((label: string) => {
    events.push(`overlay-show:${label}:active=${modes.activeMode}`);
    return () => { events.push(`overlay-release:active=${modes.activeMode}`); };
  });
  const boot: BootModeHost = { modes, features, showModeOverlay };
  return { modes, boot, events, features, finish: () => finishLoad(), fail: (e: Error) => failLoad(e), showModeOverlay };
}

beforeEach(() => localStorage.removeItem('rv-active-mode'));

describe('boot mode: never a page without a mode (release fix 6.11.0)', () => {
  it('a slow feature load keeps the loading overlay up until the mode is entered in the same turn', async () => {
    localStorage.setItem('rv-active-mode', 'editor');
    const w = world();
    const loading = loadBootModeFeature(w.boot, 'editor');
    await Promise.resolve();
    expect(w.events).toEqual(['overlay-show:Editor:active=null', 'load-start:editor']);
    expect(w.modes.activeMode).toBeNull();
    w.finish();
    expect(await loading).toBe(true);
    // The boot block enters the mode synchronously after the feature wait: the overlay's
    // 600 ms fade covers the commit, so there is no visible mode-less frame.
    enterBootMode(w.boot, 'editor', false);
    expect(w.modes.activeMode).toBe('editor');
    expect(w.events).toEqual(['overlay-show:Editor:active=null', 'load-start:editor', 'load-done:editor', 'overlay-release:active=null']);
    expect(localStorage.getItem('rv-active-mode')).toBe('editor');
  });

  it('a ready feature shows no overlay at all', async () => {
    const w = world({ editorReady: true });
    expect(await loadBootModeFeature(w.boot, 'editor')).toBe(true);
    enterBootMode(w.boot, 'editor', false);
    expect(w.showModeOverlay).not.toHaveBeenCalled();
    expect(w.modes.activeMode).toBe('editor');
  });

  it('a refused boot switch falls back to hmi instead of leaving activeMode null', async () => {
    localStorage.setItem('rv-active-mode', 'editor');
    const w = world({ editorReady: true });
    w.modes.registerEnterGuard('editor', () => false);
    enterBootMode(w.boot, 'editor', false);
    await vi.waitFor(() => expect(w.modes.activeMode).toBe('hmi'));
    expect(localStorage.getItem('rv-active-mode')).toBe('hmi');
  });

  it('a deferred switch that is refused later still ends in the fallback mode', async () => {
    const w = world({ editorReady: true });
    let answer!: (ok: boolean) => void;
    w.modes.registerEnterGuard('editor', () => new Promise<boolean>((resolve) => { answer = resolve; }));
    enterBootMode(w.boot, 'editor', false);
    expect(w.modes.activeMode).toBeNull();
    answer(false);
    await vi.waitFor(() => expect(w.modes.activeMode).toBe('hmi'));
  });

  it('a feature that fails to load ends in hmi (overlay released)', async () => {
    const w = world();
    const loading = loadBootModeFeature(w.boot, 'editor');
    await Promise.resolve();
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    w.fail(new Error('chunk 404'));
    expect(await loading).toBe(false);
    expect(w.events.at(-1)).toBe('overlay-release:active=null');
    expect(await enterFallbackMode(w.boot)).toBe('hmi');
    err.mockRestore();
  });

  it('the fallback prefers the open document\'s default mode', async () => {
    const w = world({ editorReady: true });
    w.modes.setRestriction({ allowed: ['planner', 'viewer'], defaultMode: 'planner', owner: 'doc_x' });
    w.modes.registerEnterGuard('editor', () => false);
    enterBootMode(w.boot, 'editor', false);
    await vi.waitFor(() => expect(w.modes.activeMode).toBe('planner'));
  });

  it('a refused terms dialog keeps the fallback mode (the boot enters it before asking)', async () => {
    const w = world({ editorReady: true });
    expect(await enterFallbackMode(w.boot)).toBe('hmi');
    // ... the visitor refuses the terms: applyBootMode returns without a switch.
    expect(w.modes.activeMode).toBe('hmi');
  });

  it('an active mode is never replaced by the fallback', async () => {
    const w = world({ editorReady: true });
    w.modes.setMode('planner');
    expect(await enterFallbackMode(w.boot)).toBe('planner');
    expect(w.modes.activeMode).toBe('planner');
  });

  it('a locked workspace is left to its lock', async () => {
    const boot: BootModeHost = {
      modes: { activeMode: null, lockedMode: 'editor', has: () => true, switchMode: vi.fn(() => false) },
      features: { isModeReady: () => true, ensureForMode: vi.fn(() => Promise.resolve()) },
    };
    expect(await enterFallbackMode(boot)).toBeNull();
    expect(boot.modes.switchMode).not.toHaveBeenCalled();
  });
});

describe('boot mode overlay (DOM)', () => {
  function overlayDom(state: 'hidden' | 'visible') {
    document.body.innerHTML = `<div id="loading-overlay" class="${state === 'hidden' ? 'hidden' : ''}" data-gen="3">
      <span id="loading-label">Loading </span><span id="loading-model-name">Model</span><div id="loading-progress-pct">40%</div>
      <div id="loading-error" class="hidden"></div></div>`;
    return document.getElementById('loading-overlay')!;
  }

  it('shows "Opening Editor…" over a hidden overlay and an earlier hide timer cannot take it down', async () => {
    vi.useFakeTimers();
    try {
      const overlay = overlayDom('hidden');
      const staleGen = overlay.dataset.gen; // the model load's hide captured this generation
      const release = showLoadingModeOverlay('Editor');
      expect(overlay.classList.contains('hidden')).toBe(false);
      expect(document.getElementById('loading-label')!.textContent).toBe('Opening ');
      expect(document.getElementById('loading-model-name')!.textContent).toBe('Editor…');
      expect(overlay.dataset.gen).not.toBe(staleGen);
      release();
      expect(overlay.classList.contains('fade-out')).toBe(true);
      vi.advanceTimersByTime(600);
      expect(overlay.classList.contains('hidden')).toBe(true);
    } finally { vi.useRealTimers(); }
  });

  it('leaves an overlay that a running load still shows alone', () => {
    const overlay = overlayDom('visible');
    const release = showLoadingModeOverlay('Editor');
    expect(document.getElementById('loading-label')!.textContent).toBe('Loading ');
    release();
    expect(overlay.classList.contains('fade-out')).toBe(false);
  });
});
