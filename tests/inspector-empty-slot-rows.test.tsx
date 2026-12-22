// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-325 §9.5 — inline empty slot rows: a Drive_Simple WITHOUT a Backward
 * value in the GLB still shows a Backward row ("not linked"), the row opens
 * the two-group picker, and picking an internal model signal binds it live
 * through the manager (F1/F2/F3/F9).
 */
import { describe, expect, it, afterEach } from 'vitest';
import { cleanup, fireEvent, render, screen, within, waitFor } from '@testing-library/react';
import { ComponentSignalSlots } from '../src/plugins/signal-bind/InlineSignalSlots';
import { makeInlineSlotFixture } from './_inline-slot-fixture';
import { RVDriveFollowPosition } from '../src/core/engine/rv-drive-follow-position';
import { ComponentSection } from '../src/core/hmi/rv-component-section';

afterEach(cleanup);

describe('inline empty slot rows (plan-325 9.5)', () => {
  it.each(['LinearX', 'RotationZ'])('FollowPosition additions render standard slots and owning Drive units (%s)', (direction) => {
    const f = makeInlineSlotFixture();
    f.node.userData.realvirtual = { Drive: { Direction: direction }, Drive_FollowPosition: {} };
    f.registry.register('Drive_FollowPosition', f.nodePath, new RVDriveFollowPosition(f.node));
    const data = f.node.userData.realvirtual.Drive_FollowPosition;
    const { unmount } = render(<ComponentSection
      viewer={f.viewer} signalStore={f.store} nodePath={f.nodePath}
      componentType="Drive_FollowPosition" data={data}
      overriddenFields={new Set()} consumedOnly
      onFieldEdit={() => {}} onFieldReset={() => {}} onResetComponent={() => {}}
    />);
    for (const slot of ['InHome', 'InWork', 'Enable']) {
      const kind = slot === 'Enable' ? 'direct-property' : 'direct-feedback';
      const row = screen.getByTestId(`slot-row-.-${kind}-${slot}`);
      expect(row.textContent).toContain('not linked');
      expect(within(row).getByLabelText(`signal for ${slot}`)).toBeTruthy();
      expect(within(row).queryByRole('textbox')).toBeNull();
    }
    for (const field of ['Home position', 'Work position', 'Position tolerance']) {
      expect(screen.getByText(field)).toBeTruthy();
    }
    expect(screen.getAllByText(direction === 'RotationZ' ? '°' : 'mm')).toHaveLength(3);
    // Showing defaults and contextual units never authors values into the document.
    expect(data).toEqual({});
    unmount();
    f.mgr.dispose();
  });

  it('shows Backward as a bindable "not linked" row although the GLB has no value', () => {
    const f = makeInlineSlotFixture();
    render(<ComponentSignalSlots
      viewer={f.viewer}
      signalStore={f.store}
      nodePath={f.nodePath}
      componentType="Drive_Simple"
      data={f.node.userData.realvirtual.Drive_Simple as Record<string, unknown>}
    />);

    // Forward (GLB-wired) AND Backward (empty) are both present (F1).
    expect(screen.getByTestId('slot-row-.-mapped-signal-Forward')).toBeTruthy();
    const backward = screen.getByTestId('slot-row-.-direct-property-Backward');
    expect(backward.textContent).toContain('not linked');
    expect(within(backward).getByLabelText('signal for Backward')).toBeTruthy();
  });

  it('opens the two-group picker and binds an internal model signal (live, no provider)', async () => {
    const f = makeInlineSlotFixture();
    render(<ComponentSignalSlots
      viewer={f.viewer}
      signalStore={f.store}
      nodePath={f.nodePath}
      componentType="Drive_Simple"
      data={f.node.userData.realvirtual.Drive_Simple as Record<string, unknown>}
    />);

    fireEvent.click(screen.getByLabelText('signal for Backward'));
    // Picker open, internal group present (no CONNECT interfaces in fixture).
    await screen.findByPlaceholderText('Search name, address, comment…');
    expect(await screen.findByText('Model signals')).toBeTruthy();

    fireEvent.click(await screen.findByRole('option', { name: 'ModelSig' }));

    // Bound through the manager: internal mapping is live as soon as the
    // (plan-512: queued, unit-aware) bind has run.
    await waitFor(() => {
      f.mgr.tick(0.02);
      expect(f.mgr.getBindingLiveness(f.nodePath, 'Backward', '.')).toBe('live');
    });
    // The row now shows the assignment chip + unlink.
    expect(await screen.findByLabelText('unbind Backward')).toBeTruthy();
    const backward = screen.getByTestId('slot-row-.-direct-property-Backward');
    expect(within(backward).getAllByText((c) => c.includes('ModelSig')).length).toBeGreaterThan(0);
  });

  it('excludes the slot\'s own target signal from the internal picker group (self-binding)', async () => {
    const f = makeInlineSlotFixture();
    render(<ComponentSignalSlots
      viewer={f.viewer}
      signalStore={f.store}
      nodePath={f.nodePath}
      componentType="Drive_Simple"
      data={f.node.userData.realvirtual.Drive_Simple as Record<string, unknown>}
    />);

    // Open the picker on the GLB-wired Forward row (target = Axis.Forward).
    const forward = screen.getByTestId('slot-row-.-mapped-signal-Forward');
    fireEvent.click(within(forward).getByLabelText('signal for Forward'));
    await screen.findByPlaceholderText('Search name, address, comment…');
    expect(screen.queryByRole('option', { name: 'Axis.Forward' })).toBeNull();
    expect(await screen.findByRole('option', { name: 'ModelSig' })).toBeTruthy();
  });
});
