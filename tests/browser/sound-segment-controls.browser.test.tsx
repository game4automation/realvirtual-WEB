// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * The Sound segment of the view cluster in a real browser with the real MUI
 * Tooltip / Slider and the HMI theme (tooltip enter delay 500 ms).
 *
 * Regression (2026-11-08): the segment dispatched without its viewer. Until the
 * MCP bridge or the editor had attached one to the registry, `view.sound` and
 * `view.soundVolume` refused with "No viewer": the toggle was greyed, its
 * refusal tooltip covered the lower part of the volume slider (the empty title
 * did not suppress a REASON), and the slider changed nothing.
 *
 * plan-2578 (Thomas 01.12.2026, ui-surfaces W6): the volume popover no longer
 * opens on hover; both cases open it by right-click now (changed on purpose).
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { userEvent } from 'vitest/browser';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { PerspectiveCamera, Scene } from 'three';
import { ThemeProvider } from '@mui/material';
import type { RVViewer } from '../../src/core/rv-viewer';
import { NodeRegistry } from '../../src/core/engine/rv-node-registry';
import { SignalStore } from '../../src/core/engine/rv-signal-store';
import { SignalReapplyRegistry } from '../../src/core/engine/rv-signal-reapply-registry';
import { SoundSystemPlugin } from '../../src/plugins/sound-system-plugin';
import { commandRegistry } from '../../src/core/hmi/rv-command-registry';
import { getSoundSettings, setSoundEnabled, setSoundVolume } from '../../src/core/hmi/sound-settings-store';
import { SoundSegment } from '../../src/core/hmi/SoundSegmentControls';
import { ActionSegment } from '../../src/core/hmi/action-group';
import { RVViewerProvider } from '../../src/hooks/use-viewer';
import { rvDarkTheme } from '../../src/core/hmi/theme';

const wait = (ms: number) => new Promise<void>(r => setTimeout(r, ms));
const plugins: SoundSystemPlugin[] = [];
const tooltips = () => [...document.querySelectorAll('.MuiTooltip-popper')];

beforeEach(() => { setSoundEnabled(false); setSoundVolume(0.8); commandRegistry.attachViewer(undefined); });
afterEach(() => {
  cleanup();
  for (const p of plugins.splice(0)) p.dispose();
  commandRegistry.attachViewer(undefined);
  setSoundEnabled(false);
  setSoundVolume(0.8);
});

function mount() {
  const plugin = new SoundSystemPlugin(); plugins.push(plugin);
  const viewer = {
    scene: new Scene(), registry: new NodeRegistry(), signalStore: new SignalStore(),
    signalReapply: new SignalReapplyRegistry(), simTime: 0, camera: new PerspectiveCamera(), renderer: {},
    isSimulationPaused: false, on: () => () => {}, getPlugin: (id: string) => (id === plugin.id ? plugin : undefined),
  } as unknown as RVViewer;
  plugin.init(viewer);
  // NO commandRegistry.attachViewer(viewer): a fresh session before any MCP call.
  render(
    <ThemeProvider theme={rvDarkTheme}>
      <RVViewerProvider value={viewer}>
        <div style={{ position: 'fixed', right: 16, bottom: 16, height: 32, display: 'flex' }}>
          <SoundSegment plugin={plugin} />
        </div>
      </RVViewerProvider>
    </ThemeProvider>,
  );
  return { viewer, plugin };
}

describe('Sound segment controls (real browser)', () => {
  it('toggle and slider work without a viewer attached to the registry', async () => {
    mount();
    const toggle = screen.getByTestId('sound-toggle');
    expect(toggle).toBeEnabled();
    await userEvent.click(toggle);
    await expect.poll(() => getSoundSettings().enabled).toBe(true);
    await expect.poll(() => toggle.getAttribute('aria-pressed')).toBe('true');

    // Popover open (right-click, plan-2578) -> move the slider with the keyboard.
    fireEvent.contextMenu(toggle);
    await expect.poll(() => document.querySelector('[data-testid=sound-popover]')).not.toBeNull();
    const input = document.querySelector('[data-testid=sound-volume]') as HTMLInputElement;
    input.focus();
    await userEvent.keyboard('{ArrowDown}{ArrowDown}');
    await expect.poll(() => getSoundSettings().volume).toBeCloseTo(0.78, 5);

    // Pointer: a click near the top of the track sets (nearly) full volume.
    const root = input.closest('.MuiSlider-root') as HTMLElement;
    await userEvent.click(root, { position: { x: root.offsetWidth / 2, y: 2 } });
    await expect.poll(() => getSoundSettings().volume).toBeGreaterThan(0.9);

    await userEvent.click(toggle);
    await expect.poll(() => getSoundSettings().enabled).toBe(false);
  });

  it('no tooltip covers the open volume popover', async () => {
    mount();
    // Right-click opens the popover (plan-2578); the pointer then rests on the segment.
    fireEvent.contextMenu(screen.getByTestId('sound-toggle'));
    await userEvent.hover(screen.getByTestId('sound-toggle'));
    await expect.poll(() => document.querySelector('[data-testid=sound-popover]')).not.toBeNull();
    await wait(800); // past the theme's 500 ms tooltip enter delay
    expect(tooltips()).toEqual([]);
    const root = document.querySelector('[data-testid=sound-popover] .MuiSlider-root') as HTMLElement;
    const r = root.getBoundingClientRect();
    for (const f of [0.05, 0.5, 0.95]) {
      const hit = document.elementFromPoint(r.x + r.width / 2, r.y + r.height * f);
      expect(root.contains(hit), `slider hit at ${f}`).toBe(true);
    }
  });

  it('ActionSegment hideTooltip suppresses even a refusal reason', async () => {
    const seg = (hide: boolean) => (
      <ThemeProvider theme={rvDarkTheme}>
        <div style={{ position: 'fixed', left: 200, top: 200, height: 32, display: 'flex' }}>
          <ActionSegment title="T" hideTooltip={hide} command={{ id: 'no.such.command' }} icon={<span style={{ width: 20 }} />} buttonProps={{ 'data-testid': 'seg' }} />
        </div>
      </ThemeProvider>
    );
    const { rerender } = render(seg(false));
    expect(screen.getByTestId('seg')).toBeDisabled();
    await userEvent.hover(screen.getByTestId('seg').parentElement as HTMLElement);
    await expect.poll(() => tooltips().map(t => t.textContent), { timeout: 3000 }).toEqual(['Unknown command: no.such.command']);
    await userEvent.unhover(screen.getByTestId('seg').parentElement as HTMLElement);
    rerender(seg(true));
    await expect.poll(() => tooltips().length, { timeout: 3000 }).toBe(0);
    await userEvent.hover(screen.getByTestId('seg').parentElement as HTMLElement);
    await wait(800);
    expect(tooltips()).toEqual([]);
  });
});
