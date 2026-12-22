// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2364 — a command view that mounts BEFORE its command is registered recovers.
 *
 * The editor descriptor table used to be registered synchronously while the render-mode pill
 * rendered. It now arrives with its own chunk shortly after the first render. A view mounted in
 * that window (the signal inspector's rename buttons) preloaded an id the registry did not know
 * yet, which loads nothing; once the descriptor arrived, nothing preloaded again and the button
 * stayed disabled with "Loading…". `useCommandView` now preloads again when the id becomes known.
 */

import { afterEach, describe, expect, it } from 'vitest';
import { act, cleanup, render, waitFor } from '@testing-library/react';
import { CommandRegistry, type CommandDescriptor, type CommandImpl } from '../src/core/hmi/rv-command-registry';
import { useCommandView } from '../src/core/hmi/rv-command-view';
import type { RVViewer } from '../src/core/rv-viewer';

afterEach(cleanup);

const ID = 'test.lateRegistered';

// A command context needs a viewer; scope 'none' reads nothing else from it.
const viewer = {
  modes: { activeMode: 'default' },
  selectionManager: { getSnapshot: () => ({ selectedPaths: [] as string[] }) },
} as unknown as RVViewer;

function descriptor(loads: { count: number }): CommandDescriptor<never, unknown> {
  const impl = { enabled: () => true, run: () => ({ done: true }) } as CommandImpl<never, unknown>;
  return {
    id: ID,
    label: 'Late command',
    readOnly: false,
    scope: 'none',
    available: true,
    unavailableReason: 'Not available',
    argsSchema: {},
    // Lazy on purpose: no eagerImpl, so enabled() only answers after a preload.
    impl: () => { loads.count++; return Promise.resolve(impl); },
  };
}

function Probe({ registry }: { registry: CommandRegistry }) {
  const view = useCommandView({ id: ID, viewer }, registry);
  return <button data-testid="probe" disabled={view.disabled} title={view.reason ?? ''}>{view.label}</button>;
}

describe('useCommandView with a command registered after mount', () => {
  it('is disabled while the command is unknown and enables once it is registered', async () => {
    const registry = new CommandRegistry();
    const loads = { count: 0 };
    const { getByTestId } = render(<Probe registry={registry} />);
    const button = getByTestId('probe') as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    expect(loads.count).toBe(0);

    act(() => { registry.register(descriptor(loads)); });

    await waitFor(() => expect(button.disabled).toBe(false));
    expect(loads.count).toBe(1);
    expect(button.textContent).toBe('Late command');
  });

  it('a command known at mount is preloaded exactly once', async () => {
    const registry = new CommandRegistry();
    const loads = { count: 0 };
    registry.register(descriptor(loads));
    const { getByTestId } = render(<Probe registry={registry} />);
    await waitFor(() => expect((getByTestId('probe') as HTMLButtonElement).disabled).toBe(false));
    expect(loads.count).toBe(1);
  });
});
