// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * Regression: "Add interface" then picking a type showed "No viewer". The dialogs call
 * `useConnectInterfaceCreate()` without a viewer argument; the registry then had no viewer in the
 * command context and refused connect.interfaceCreate. The hook now takes the viewer from the
 * React context when none is passed (commands-mcp 1/2: the dispatch itself is unchanged).
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, waitFor, fireEvent } from '@testing-library/react';
import type { RVViewer } from '../src/core/rv-viewer';
import { RVViewerProvider } from '../src/hooks/use-viewer';
import { commandRegistry } from '../src/core/hmi/rv-command-registry';
import { useConnectInterfaceCreate } from '../src/core/hmi/connect-interface-create-ui';

const viewer = { id: 'viewer-stub' } as unknown as RVViewer;

function Probe({ explicit }: { explicit?: RVViewer }) {
  const creation = useConnectInterfaceCreate(explicit);
  return <button onClick={() => { void creation.create({}).catch(() => undefined); }}>go</button>;
}

afterEach(() => { cleanup(); vi.restoreAllMocks(); });

describe('useConnectInterfaceCreate viewer context', () => {
  it('dispatches with the viewer from the provider when the caller passes none', async () => {
    const execute = vi.spyOn(commandRegistry, 'execute').mockResolvedValue({ ok: false, reason: 'stop' } as never);
    const { getByText } = render(<RVViewerProvider value={viewer}><Probe /></RVViewerProvider>);
    fireEvent.click(getByText('go'));
    await waitFor(() => expect(execute).toHaveBeenCalled());
    expect((execute.mock.calls[0][2] as { viewer?: unknown }).viewer).toBe(viewer);
  });

  it('prefers an explicitly passed viewer', async () => {
    const other = { id: 'other' } as unknown as RVViewer;
    const execute = vi.spyOn(commandRegistry, 'execute').mockResolvedValue({ ok: false, reason: 'stop' } as never);
    const { getByText } = render(<RVViewerProvider value={viewer}><Probe explicit={other} /></RVViewerProvider>);
    fireEvent.click(getByText('go'));
    await waitFor(() => expect(execute).toHaveBeenCalled());
    expect((execute.mock.calls[0][2] as { viewer?: unknown }).viewer).toBe(other);
  });
});
