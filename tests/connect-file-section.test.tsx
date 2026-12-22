// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2284 F8 / R2 #7 — the CONNECT panel's file section: status line, read-only and credentials
 * notices, and the "gateway differs" decision whose buttons dispatch `connect.configLoad` with
 * `action` + `confirm` through the registry (contract-commands-mcp R2) — nothing decided in the view.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import ConnectFileSection from '../src/core/hmi/ConnectFileSection';
import { resetConnectFileStatus, setConnectFileStatus } from '../src/core/hmi/connect-file-status';
import { commandRegistry } from '../src/core/hmi/rv-command-registry';
import { CONNECT_CONFIG_LOAD_COMMAND } from '../src/core/hmi/connect-commands';
import { CREDENTIALS_KEPT_NOTICE, PROJECT_READ_ONLY, PROJECT_FILE_READ_ONLY_NOTICE } from '../src/core/hmi/connect-file-texts';

const CONFLICT = {
  conflict: true as const, document: 'd1', ref: 'models/line.connect.json', fileRevision: 'r0',
  gatewayRevision: 'inst-a:10', diffSummary: 'different: s7-1', actions: ['load', 'keep'] as Array<'load' | 'keep'>,
};

afterEach(() => {
  cleanup();
  resetConnectFileStatus();
  vi.restoreAllMocks();
});

describe('ConnectFileSection', () => {
  it('shows origin and save state in English', () => {
    setConnectFileStatus({ pushMode: true, path: 'models/line.connect.json', state: 'not-saved', reason: 'Gateway was changed elsewhere', ignoredLogins: true });
    render(<ConnectFileSection viewer={null} />);
    expect(screen.getAllByText(/^Configuration/).length).toBe(1);
    expect(screen.getByText('models/line.connect.json')).toBeTruthy();
    expect(screen.getByTestId('connect-file-status').textContent)
      .toBe('Not saved: Gateway was changed elsewhere');
    expect(screen.getByTestId('connect-file-credentials').textContent).toBe(CREDENTIALS_KEPT_NOTICE);
  });

  it.each([
    ['saving', 'Saving...'], ['saved', 'Saved'], ['not-saved', 'Not saved: Gateway was changed elsewhere'],
  ] as const)('keeps the %s state visible in the configuration block', (state, text) => {
    setConnectFileStatus({ pushMode: true, path: 'models/line.connect.json', state, reason: 'Gateway was changed elsewhere' });
    render(<ConnectFileSection viewer={null} />);
    expect(screen.getByTestId('connect-file-status').textContent).toContain(text);
  });

  it('shows the permanent read-only notice', () => {
    setConnectFileStatus({ pushMode: true, path: 'models/line.connect.json', readOnly: true });
    render(<ConnectFileSection viewer={null} />);
    expect(screen.getByTestId('connect-file-readonly').textContent).toBe(PROJECT_FILE_READ_ONLY_NOTICE);
  });

  it('the decision buttons dispatch connect.configLoad with action + confirm', async () => {
    const exec = vi.spyOn(commandRegistry, 'execute').mockResolvedValue({ ok: true, value: { loaded: true } } as never);
    setConnectFileStatus({ conflict: CONFLICT, path: CONFLICT.ref });
    render(<ConnectFileSection viewer={null} />);
    fireEvent.click(screen.getByRole('button', { name: 'Resolve...' }));
    fireEvent.click(screen.getByTestId('connect-file-load'));
    await waitFor(() => expect(exec).toHaveBeenCalledTimes(1));
    expect(exec.mock.calls[0][0]).toBe(CONNECT_CONFIG_LOAD_COMMAND);
    expect(exec.mock.calls[0][1]).toEqual({ document: 'd1', action: 'load', confirm: { fileRevision: 'r0', gatewayRevision: 'inst-a:10' } });
    expect(exec.mock.calls[0][2]).toMatchObject({ origin: 'ui' });
    fireEvent.click(screen.getByTestId('connect-file-keep'));
    await waitFor(() => expect(exec).toHaveBeenCalledTimes(2));
    expect((exec.mock.calls[1][1] as { action: string }).action).toBe('keep');
  });

  it('keep is disabled on a read-only project; a refusal is shown, Cancel closes the decision', async () => {
    vi.spyOn(commandRegistry, 'execute').mockResolvedValue({ ok: false, kind: 'disabled', reason: 'CONNECT is not connected.' } as never);
    setConnectFileStatus({ conflict: { ...CONFLICT, actions: ['load'], keepDisabledReason: PROJECT_READ_ONLY }, path: CONFLICT.ref });
    render(<ConnectFileSection viewer={null} />);
    fireEvent.click(screen.getByRole('button', { name: 'Resolve...' }));
    expect((screen.getByTestId('connect-file-keep') as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByTestId('connect-file-load'));
    await waitFor(() => expect(screen.getByTestId('connect-file-error').textContent).toBe('CONNECT is not connected.'));
    fireEvent.click(screen.getByTestId('connect-file-cancel'));
    await waitFor(() => expect(screen.queryByTestId('connect-file-conflict')).toBeNull());
  });
});
