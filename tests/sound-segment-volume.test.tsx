// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2578 §9.3b — the Sound segment's volume popover (ui-surfaces W6
 * "nothing opens on hover", Thomas 01.12.2026: "Klick schaltet stumm/an wie
 * heute, Lautstärkeregler per Rechtsklick/Long-Press").
 *
 *  - a click mutes / unmutes exactly as before;
 *  - hover opens nothing, but still starts the invisible audio prefetch;
 *  - a right-click or a touch long-press (fake timers) toggles the popover, and
 *    the synthetic click that ends a long-press does not mute;
 *  - Escape and a click outside close it.
 *  - With a floating window open as well, one Escape closes the popover only.
 *  - A sustained touch on the slider (portalled) neither starts a long-press nor
 *    closes the popover: the gestures sit on the Sound button only.
 */

import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { PerspectiveCamera, Scene } from 'three';
import type { RVViewer } from '../src/core/rv-viewer';
import { NodeRegistry } from '../src/core/engine/rv-node-registry';
import { SignalStore } from '../src/core/engine/rv-signal-store';
import { SignalReapplyRegistry } from '../src/core/engine/rv-signal-reapply-registry';
import { SoundSystemPlugin } from '../src/plugins/sound-system-plugin';
import { commandRegistry } from '../src/core/hmi/rv-command-registry';
import { getSoundSettings, setSoundEnabled, setSoundVolume } from '../src/core/hmi/sound-settings-store';
import { SoundSegment, soundSegmentTitle } from '../src/core/hmi/SoundSegmentControls';
import { RVViewerProvider } from '../src/hooks/use-viewer';
import { FloatingPanel } from '../src/core/hmi/FloatingPanel';
import { _resetWindowStack } from '../src/core/hmi/window-stack';

vi.mock('../src/hooks/use-mobile-layout', async (importOriginal) => ({
  ...await importOriginal<typeof import('../src/hooks/use-mobile-layout')>(),
  useMobileLayout: () => false,
}));

const plugins: SoundSystemPlugin[] = [];
const popover = () => document.querySelector('[data-testid=sound-popover]');
const segment = () => screen.getByTestId('sound-segment');
const toggle = () => screen.getByTestId('sound-toggle');

beforeEach(() => { _resetWindowStack(); setSoundEnabled(false); setSoundVolume(0.8); commandRegistry.attachViewer(undefined); });
afterEach(() => {
  cleanup();
  _resetWindowStack();
  vi.useRealTimers();
  vi.restoreAllMocks();
  for (const p of plugins.splice(0)) p.dispose();
  commandRegistry.attachViewer(undefined);
  setSoundEnabled(false);
  setSoundVolume(0.8);
});

function mount(extra?: ReactNode) {
  const plugin = new SoundSystemPlugin(); plugins.push(plugin);
  const viewer = {
    scene: new Scene(), registry: new NodeRegistry(), signalStore: new SignalStore(),
    signalReapply: new SignalReapplyRegistry(), simTime: 0, camera: new PerspectiveCamera(), renderer: {},
    isSimulationPaused: false, on: () => () => {}, getPlugin: (id: string) => (id === plugin.id ? plugin : undefined),
  } as unknown as RVViewer;
  plugin.init(viewer);
  // Observed, and still executed (the real browser loads the audio module).
  const prefetch = vi.spyOn(plugin, 'prefetch');
  render(
    <RVViewerProvider value={viewer}>
      <div data-testid="outside" style={{ width: 40, height: 40 }} />
      <div style={{ position: 'fixed', right: 16, bottom: 16, height: 32, display: 'flex' }}>
        <SoundSegment plugin={plugin} />
      </div>
      {extra}
    </RVViewerProvider>,
  );
  return { plugin, prefetch };
}

describe('Sound segment — click mutes, right-click / long-press opens the volume (plan-2578)', () => {
  it('a click toggles sound exactly as before', async () => {
    mount();
    fireEvent.click(toggle());
    await vi.waitFor(() => expect(getSoundSettings().enabled).toBe(true));
    expect(popover()).toBeNull();
    fireEvent.click(toggle());
    await vi.waitFor(() => expect(getSoundSettings().enabled).toBe(false));
    expect(popover()).toBeNull();
  });

  it('hover opens nothing but starts the invisible prefetch', () => {
    vi.useFakeTimers();
    const { prefetch } = mount();
    fireEvent.mouseOver(segment());
    act(() => { vi.advanceTimersByTime(5000); });
    expect(popover()).toBeNull();
    expect(prefetch).toHaveBeenCalled();
  });

  it('right-click toggles the popover and suppresses the browser menu', () => {
    mount();
    const notPrevented = fireEvent.contextMenu(toggle());
    expect(notPrevented).toBe(false);
    expect(popover()).not.toBeNull();
    expect(toggle()).toHaveAttribute('aria-expanded', 'true');
    expect(getSoundSettings().enabled).toBe(false);
    fireEvent.pointerDown(toggle(), { pointerType: 'mouse', button: 2 });
    fireEvent.contextMenu(toggle());
    expect(popover()).toBeNull();
    expect(toggle()).toHaveAttribute('aria-expanded', 'false');
  });

  it('long-press opens it once; the following contextmenu and synthetic click neither close it nor mute', () => {
    vi.useFakeTimers();
    mount();
    fireEvent.pointerDown(toggle(), { pointerType: 'touch', clientX: 10, clientY: 10 });
    act(() => { vi.advanceTimersByTime(499); });
    expect(popover()).toBeNull();
    act(() => { vi.advanceTimersByTime(10); });
    expect(popover()).not.toBeNull();
    fireEvent.contextMenu(toggle());
    fireEvent.pointerUp(toggle(), { pointerType: 'touch' });
    fireEvent.click(toggle(), { detail: 1 });
    expect(popover()).not.toBeNull();
    expect(getSoundSettings().enabled).toBe(false);
  });

  it('Escape closes the popover', () => {
    mount();
    fireEvent.contextMenu(toggle());
    expect(popover()).not.toBeNull();
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(popover()).toBeNull();
  });

  it('a click outside closes the popover; a click inside it does not', () => {
    mount();
    fireEvent.contextMenu(toggle());
    fireEvent.pointerDown(popover()!);
    expect(popover()).not.toBeNull();
    fireEvent.pointerDown(screen.getByTestId('outside'));
    expect(popover()).toBeNull();
  });

  it('the tooltip names both gestures', () => {
    expect(soundSegmentTitle(true)).toBe('Sound on — click to mute, right-click for volume');
    expect(soundSegmentTitle(false)).toBe('Sound off — click to turn on, right-click for volume');
  });
});

describe('Sound popover with a floating window open (W8, Codex P1 finding)', () => {
  it('one Escape closes the popover only; the next closes the floating window', () => {
    const panelClose = vi.fn();
    mount(
      <FloatingPanel open title="Panel" panelId="sound-escape-test" role="dialog" aria-label="Panel"
        anchorToClick={false} persistGeometry={false} onClose={panelClose}>
        <div>panel body</div>
      </FloatingPanel>,
    );
    fireEvent.contextMenu(toggle());
    expect(popover()).not.toBeNull();
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(popover()).toBeNull();
    expect(panelClose).not.toHaveBeenCalled();
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(panelClose).toHaveBeenCalledOnce();
  });
});

describe('Sound popover — gestures on the button only (Codex P1 finding)', () => {
  it('a sustained touch on the volume slider keeps the popover open and does not mute', () => {
    vi.useFakeTimers();
    mount();
    fireEvent.contextMenu(toggle());
    expect(popover()).not.toBeNull();
    const slider = screen.getByTestId('sound-volume');
    // The finger rests on the slider far longer than a long-press.
    fireEvent.pointerDown(slider, { pointerType: 'touch', clientX: 30, clientY: 30 });
    act(() => { vi.advanceTimersByTime(2000); });
    expect(popover()).not.toBeNull();
    // What the browser sends after a long touch: its contextmenu (suppressed
    // here) and, on lift, a click. Neither closes the popover nor mutes.
    const notPrevented = fireEvent.contextMenu(slider);
    expect(notPrevented).toBe(false);
    fireEvent.pointerUp(slider, { pointerType: 'touch' });
    fireEvent.click(slider, { detail: 1 });
    expect(popover()).not.toBeNull();
    expect(toggle()).toHaveAttribute('aria-expanded', 'true');
    expect(getSoundSettings().enabled).toBe(false);
  });

  it('a right-click inside the popover toggles nothing', () => {
    mount();
    fireEvent.contextMenu(toggle());
    fireEvent.pointerDown(popover()!, { pointerType: 'mouse', button: 2 });
    fireEvent.contextMenu(popover()!);
    expect(popover()).not.toBeNull();
  });
});