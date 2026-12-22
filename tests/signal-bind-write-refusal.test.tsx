// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { ComponentSignalSlots } from '../src/plugins/signal-bind/InlineSignalSlots';
import { signalBindStore } from '../src/plugins/signal-bind/signal-bind-store';
import { setActiveEditTarget } from '../src/core/hmi/rv-edit-target';
import { popoverContentRegistry } from '../src/core/hmi/popover-store';
import { RVViewerProvider } from '../src/hooks/use-viewer';
import type { RVViewer } from '../src/core/rv-viewer';
import type { SignalMapping } from '../src/plugins/layout-planner/rv-layout-store';
import { makeInlineSlotFixture } from './_inline-slot-fixture';

afterEach(() => { cleanup(); signalBindStore.clear(); setActiveEditTarget(null); });

describe.each(['inline', 'popover'] as const)('%s placement refusal', surface => {
  it('keeps node bind/unbind working at runtime without a document', async () => {
    const f = makeInlineSlotFixture();
    const write = vi.fn();
    setActiveEditTarget({ available: false, setField: write, unsetField: write,
      withTransaction: async (_label, fn) => { await fn(); } });
    if (surface === 'inline') {
      render(<ComponentSignalSlots viewer={f.viewer} signalStore={f.store} nodePath="Axis"
        componentType="Drive_Simple" data={f.node.userData.realvirtual.Drive_Simple} />);
    } else {
      signalBindStore.setTarget({ kind: 'node', nodePath: 'Axis', node: f.node });
      const Content = popoverContentRegistry.get('signal-bind')!;
      render(<RVViewerProvider value={f.viewer}><Content /></RVViewerProvider>);
    }
    fireEvent.click(screen.getByLabelText('signal for Forward'));
    fireEvent.click(await screen.findByRole('option', { name: 'ModelSig' }));
    await waitFor(() => expect(f.mgr.getBindingLiveness('Axis', 'Forward', '.')).toBe('live'));
    fireEvent.click(await screen.findByLabelText('unbind Forward'));
    await waitFor(() => expect(f.mgr.getBindingLiveness('Axis', 'Forward', '.')).toBeUndefined());
    expect(await screen.findByLabelText('signal for Forward')).toBeTruthy();
    expect(write).not.toHaveBeenCalled();
  });

  it.each(['bind', 'unbind'] as const)('shows the variant refusal after %s and leaves the binding unchanged', async action => {
    const f = makeInlineSlotFixture();
    const mappings: SignalMapping[] = action === 'unbind' ? [{ componentPath: '.', slot: 'Forward',
      kind: 'mapped-signal', signal: 'ModelSig', sourceKind: 'internal', direction: 'plcInput', enabled: true }] : [];
    f.node.userData._layoutId = 'placed';
    const update = vi.fn();
    const planner = { id: 'layout-planner', findPlacedAncestor: () => ({ id: 'placed', root: f.node }),
      store: { getSnapshot: () => ({ placed: [{ id: 'placed', signalMappings: mappings }] }),
        subscribe: () => () => {}, updateSignalMappings: update } };
    const viewer = { ...f.viewer, getPlugin: (id: string) => id === 'layout-planner' ? planner : undefined } as unknown as RVViewer;
    f.mgr.getElementSlots('placed', f.node, 'aggregate');
    f.mgr.applyMappings('placed', f.node, mappings);
    const apply = vi.spyOn(f.mgr, 'applyMappings');
    const write = vi.fn();
    setActiveEditTarget({ available: true, persistsTo: 'variant', setField: write,
      setFieldAsync: async () => { write(); }, unsetField: () => {}, withTransaction: async (_label, fn) => { await fn(); } });
    if (surface === 'inline') {
      render(<ComponentSignalSlots viewer={viewer} signalStore={f.store} nodePath="Axis"
        componentType="Drive_Simple" data={f.node.userData.realvirtual.Drive_Simple} />);
    } else {
      signalBindStore.setTarget({ kind: 'placed', placedId: 'placed', node: f.node });
      const Content = popoverContentRegistry.get('signal-bind')!;
      render(<RVViewerProvider value={viewer}><Content /></RVViewerProvider>);
    }
    if (action === 'bind') {
      fireEvent.click(screen.getByLabelText('signal for Forward'));
      fireEvent.click(await screen.findByRole('option', { name: 'ModelSig' }));
    } else fireEvent.click(screen.getByLabelText('unbind Forward'));
    expect((await screen.findByRole('alert')).textContent).toContain('Edit signal bindings in Base configuration.');
    expect(update).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();
    expect(apply).not.toHaveBeenCalled();
    expect(f.mgr.getBindingLiveness('placed', 'Forward', '.')).toBe(action === 'unbind' ? 'live' : undefined);
  });
});
