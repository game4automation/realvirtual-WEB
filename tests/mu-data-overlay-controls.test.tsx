// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { RVViewer } from '../src/core/rv-viewer';
import { RVViewerProvider } from '../src/hooks/use-viewer';
import { MUDataLabelsButton } from '../src/features/mu-data-labels-button';
import { RVMUData } from '../src/core/engine/rv-mu-data';
import type { ComponentContext } from '../src/core/engine/rv-component-registry';
import { Object3D } from 'three';
import { MUDataPlugin } from '../src/features/mu-data.body';
import { GroupsListContent } from '../src/core/hmi/GroupsListContent';
import { commandRegistry, COMMAND_LOADING_REASON } from '../src/core/hmi/rv-command-registry';
import {
  isOverlayVisible, setOverlayVisible, registerOverlayProducer, unregisterOverlayProducer,
  getOverlaySnapshot, resetOverlayProducers,
} from '../src/core/overlay-visibility-store';

afterEach(() => { cleanup(); vi.restoreAllMocks(); });

it('lists Robot paths in the Display panel Overlays and toggles both ways through view.overlay', async () => {
  const previous = isOverlayVisible('robot-paths');
  registerOverlayProducer('robot-paths');
  setOverlayVisible('robot-paths', true);
  const viewer = { on: () => () => {}, markRenderDirty: vi.fn() } as unknown as RVViewer;
  try {
    // Unlike execute() on a real panel click, enabled() does not load the command.
    await commandRegistry.preload(['view.overlay']);
    render(<RVViewerProvider value={viewer}><GroupsListContent /></RVViewerProvider>);
    expect(screen.getByText('Overlays')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Hide Robot paths' })).toBeTruthy();
    await waitFor(() => expect(commandRegistry.enabled('view.overlay', { category: 'robot-paths', visible: false }, viewer)).toBe(true));
    fireEvent.click(screen.getByRole('button', { name: 'Hide Robot paths' }));
    await waitFor(() => expect(isOverlayVisible('robot-paths')).toBe(false));
    fireEvent.click(screen.getByRole('button', { name: 'Show Robot paths' }));
    await waitFor(() => expect(isOverlayVisible('robot-paths')).toBe(true));
  } finally {
    cleanup(); unregisterOverlayProducer('robot-paths'); setOverlayVisible('robot-paths', previous);
  }
});

it('keeps the tool strip button and Overlays entry synchronized through the registry, including MCP changes', async () => {
  const previous = isOverlayVisible('mu-data-labels');
  setOverlayVisible('mu-data-labels', false);
  registerOverlayProducer('mu-data-labels');
  const viewer = { on: () => () => {}, markRenderDirty: vi.fn() } as unknown as RVViewer;
  commandRegistry._resetForTest(); // Exercise the real mount-driven lazy load, even after another test used it.
  const preload = vi.spyOn(commandRegistry, 'preload');
  const execute = vi.spyOn(commandRegistry, 'execute');
  try {
    const args = { category: 'mu-data-labels', visible: true };
    expect(commandRegistry.enabled('view.overlay', args, viewer)).toEqual({ reason: COMMAND_LOADING_REASON });
    render(<RVViewerProvider value={viewer}>
      <MUDataLabelsButton viewer={viewer} />
      <div data-testid="display"><GroupsListContent /></div>
    </RVViewerProvider>);
    // ActionSegment replaces its button when the disabled tooltip wrapper disappears.
    // Query the live DOM on each check instead of retaining the initial detached button.
    const button = () => screen.getByRole('button', { name: 'MU data labels' }) as HTMLButtonElement;
    const display = within(screen.getByTestId('display'));
    expect(button().getAttribute('aria-pressed')).toBe('false');
    
    await waitFor(() => expect(commandRegistry.enabled('view.overlay', args, viewer)).toBe(true));
    expect(preload).toHaveBeenCalledWith(['view.overlay']);
    expect(commandRegistry.enabled('view.overlay', args, viewer)).toBe(true);
    fireEvent.click(button());
    await waitFor(() => expect(button().getAttribute('aria-pressed')).toBe('true'));
    expect(execute).toHaveBeenLastCalledWith('view.overlay', { category: 'mu-data-labels', visible: true }, expect.objectContaining({ origin: 'ui', viewer }));
    fireEvent.click(display.getByRole('button', { name: 'Hide MU data labels' }));
    await waitFor(() => expect(button().getAttribute('aria-pressed')).toBe('false'));
    expect(execute).toHaveBeenLastCalledWith('view.overlay', { category: 'mu-data-labels', visible: false }, expect.objectContaining({ origin: 'ui', viewer }));
    await act(async () => {
      await commandRegistry.execute('view.overlay', { category: 'mu-data-labels', visible: true }, { origin: 'mcp', viewer });
    });
    expect(button().getAttribute('aria-pressed')).toBe('true');
    expect(display.getByRole('button', { name: 'Hide MU data labels' })).toBeTruthy();
  } finally {
    cleanup();
    unregisterOverlayProducer('mu-data-labels');
    setOverlayVisible('mu-data-labels', previous);
  }
});

it('shows the MU data labels overlay only while a live template has a label field', () => {
  const present = () => getOverlaySnapshot().present.some((c) => c.id === 'mu-data-labels');
  const plugin = new MUDataPlugin();
  const ctx = { registry: {} } as unknown as ComponentContext;
  const make = (showOnLabel: boolean): RVMUData => {
    const c = new RVMUData(new Object3D());
    c.Fields = [{ Name: 'Lot', Type: 'Text', ShowOnLabel: showOnLabel }];
    return c;
  };
  resetOverlayProducers();
  plugin.init({} as RVViewer, { events: { on: () => () => {} }, overlay: { markDirty: () => {}, release: () => {} }, simulationMode: 'continuous' } as never);
  try {
    expect(present()).toBe(false); // model without labels
    const noLabel = make(false); noLabel.init(ctx);
    expect(present()).toBe(false);
    const withLabel = make(true); withLabel.init(ctx); // main model has labels
    expect(present()).toBe(true);
    const placed = make(true); placed.init(ctx); // a placement adds one
    withLabel.dispose();
    expect(present()).toBe(true); // placement still has one
    placed.dispose(); // placement removed / model cleared
    expect(present()).toBe(false);
    noLabel.dispose();
  } finally {
    plugin.onDeactivate();
    resetOverlayProducers();
  }
});
