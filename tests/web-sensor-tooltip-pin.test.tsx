// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from 'vitest';
import { Object3D } from 'three';
import type { ReactNode } from 'react';
import { render, screen, fireEvent, cleanup } from '@testing-library/react';
import { ThemeProvider } from '@mui/material/styles';
import { rvDarkTheme } from '../src/core/hmi/theme';
import { WebSensorTooltipContent, type WebSensorTooltipData } from '../src/core/hmi/tooltip/WebSensorTooltipContent';
import {
  sensorHistoryStore,
  __resetSensorHistoryStore,
} from '../src/core/hmi/sensor-history-store';
import type { RVViewer } from '../src/core/rv-viewer';
import { LeftPanelManager } from '../src/core/hmi/left-panel-manager';
import { registerCoreWindows } from '../src/core/hmi/core-window-openers';
import { preloadWindowCommandsForTests } from './helpers/window-commands';

const data: WebSensorTooltipData = {
  type: 'web-sensor',
  nodePath: 'Cell/B-IGC01',
  label: 'B-IGC01',
  isInt: false,
};

// Minimal mock viewer — registry.getNode returns null, triggering the fallback
// branch in the tooltip that uses data.label/isInt directly.
function mockViewer(): RVViewer {
  return {
    registry: {
      getNode: (_path: string) => null,
    },
  } as unknown as RVViewer;
}

/**
 * An addressable sensor and the real `sensor-history` opener: the Show button is
 * the window's toggle, `ui.panel.toggle` with the sensor's address, and has no
 * direct path (plan-2578 P4, commands-mcp 2).
 */
function addressableViewer(): RVViewer {
  const node = new Object3D();
  return {
    leftPanelManager: new LeftPanelManager(), getPlugin: () => undefined,
    registry: {
      getNode: (path: string) => (path === data.nodePath ? node : null),
      getAddressForNode: (n: Object3D) => (n === node ? 'cell#sensor' : null),
      getPathForNode: (n: Object3D) => (n === node ? data.nodePath : null),
      resolveRefInOccurrence: (_occurrence: string, ref: { address: string }) =>
        (ref.address === 'cell#sensor' ? { status: 'resolved', node } : { status: 'unresolved', reason: 'missing' }),
    },
  } as unknown as RVViewer;
}
const windowReleases: (() => void)[] = [];
beforeAll(async () => { await preloadWindowCommandsForTests(); });

function wrap(ui: ReactNode) {
  return <ThemeProvider theme={rvDarkTheme}>{ui}</ThemeProvider>;
}

describe('WebSensorTooltipContent — Show button', () => {
  beforeEach(() => {
    __resetSensorHistoryStore();
  });

  afterEach(() => {
    cleanup();
    for (const release of windowReleases.splice(0)) release();
    vi.restoreAllMocks();
  });

  it('hides Show button when not pinned', () => {
    render(wrap(<WebSensorTooltipContent data={data} viewer={mockViewer()} isPinned={false} />));
    expect(screen.queryByRole('button', { name: /show history/i })).toBeNull();
  });

  it('shows Show button when pinned', () => {
    render(wrap(<WebSensorTooltipContent data={data} viewer={mockViewer()} isPinned={true} />));
    expect(screen.getByRole('button', { name: /show history/i })).toBeTruthy();
  });

  it('clicking Show opens the history store with this sensor; a second click closes it (W3)', () => {
    const viewer = addressableViewer();
    windowReleases.push(registerCoreWindows(viewer, { subscribe: () => () => {} } as never));
    const spy = vi.spyOn(sensorHistoryStore, 'open');
    const close = vi.spyOn(sensorHistoryStore, 'close');
    render(wrap(<WebSensorTooltipContent data={data} viewer={viewer} isPinned={true} />));
    fireEvent.click(screen.getByRole('button', { name: /show history/i }));
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy).toHaveBeenCalledWith(expect.objectContaining({
      path: 'Cell/B-IGC01',
      label: 'B-IGC01',
      isInt: false,
    }));
    fireEvent.click(screen.getByRole('button', { name: /show history/i }));
    expect(close).toHaveBeenCalledTimes(1);
    spy.mockRestore();
  });

  it('Show button aria-label references the sensor label', () => {
    render(wrap(<WebSensorTooltipContent data={data} viewer={mockViewer()} isPinned={true} />));
    const btn = screen.getByRole('button', { name: /show history/i });
    expect(btn.getAttribute('aria-label')).toContain('B-IGC01');
  });
});
