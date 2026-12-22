// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { Object3D } from 'three';
import type { RVViewer } from '../src/core/rv-viewer';

const state = vi.hoisted(() => ({ eligible: false }));

vi.mock('../src/plugins/signal-bind/signal-link-gate', () => ({ useSignalLinkingAllowed: () => true }));
vi.mock('../src/plugins/signal-bind/signal-bind-target', async (orig) => ({
  ...(await orig<typeof import('../src/plugins/signal-bind/signal-bind-target')>()),
  findSignalBindTarget: (_v: unknown, node: Object3D) => ({ kind: 'node', nodePath: 'Conv', node, label: 'Conv' }),
  signalBindEligibility: () => (state.eligible
    ? { eligible: true }
    : { eligible: false, reason: 'controlled by JavaScript behavior Conveyor' }),
}));

import { BehaviorSignalSlots } from '../src/plugins/signal-bind/InlineSignalSlots';

afterEach(cleanup);

function viewer(manager: unknown = { getElementSlots: () => [], getMappings: () => [] }): RVViewer {
  return {
    signalBindingManager: manager,
    signalStore: { get: () => ({}) },
    registry: {},
    behaviors: { getActiveBinds: () => [] },
    getPlugin: () => undefined,
  } as unknown as RVViewer;
}

describe('BehaviorSignalSlots in a behavior-controlled instance', () => {
  it('states the reason ONCE, in full, and renders no per-slot unavailable rows', () => {
    state.eligible = false;
    const { container } = render(<BehaviorSignalSlots viewer={viewer()} root={new Object3D()} markerType="ConveyorBehavior" />);
    const notice = screen.getAllByTestId('signal-linking-notice');
    expect(notice).toHaveLength(1);
    expect(notice[0].textContent).toBe('Signal linking unavailable — controlled by JavaScript behavior Conveyor');
    expect(container.querySelectorAll('[data-rv-slot-kind="unavailable"]')).toHaveLength(0);
    expect(container.textContent).not.toMatch(/Unavailable —|…/);
  });

  it('shows no notice and keeps the slot rows when nothing controls the instance (no manager: read-only rows)', () => {
    state.eligible = true;
    const { container } = render(<BehaviorSignalSlots viewer={viewer(null)} root={new Object3D()} markerType="ConveyorBehavior" />);
    expect(screen.queryByTestId('signal-linking-notice')).toBeNull();
    expect(container.textContent).toContain('Flow.Run');
  });
});
