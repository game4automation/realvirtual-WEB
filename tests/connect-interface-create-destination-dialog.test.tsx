// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * The destination dialog of connect.interfaceCreate (plan-2284 P5). On a read-only project (the
 * baked demo, a delivered project) it used to show a greyed-out "Save in project" under a body that
 * still promised to create the file. It now states the reason and offers only what is possible.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { commandRegistry } from '../src/core/hmi/rv-command-registry';
import { useConnectInterfaceCreate } from '../src/core/hmi/connect-interface-create-ui';

function Probe({ onResult }: { onResult: (v: unknown) => void }) {
  const creation = useConnectInterfaceCreate();
  return <>
    <button onClick={() => { void creation.create({}).then(onResult).catch(() => undefined); }}>go</button>
    {creation.dialog}
  </>;
}

function mockDecision(readOnly: boolean) {
  return vi.spyOn(commandRegistry, 'execute').mockImplementation((async (_id: string, args: { destination?: string }) => (
    args.destination
      ? { ok: true, value: { created: true, interface: { id: 'x' } } }
      : { ok: true, value: { decision: 'destination-required', suggestedFile: 'Demo.connect.json', readOnly, model: 'Demo', hostTakeover: false } }
  )) as never);
}

afterEach(() => { cleanup(); vi.restoreAllMocks(); });

describe('connect.interfaceCreate destination dialog', () => {
  it.each([true, false])('replacement dialog respects readOnly=%s', async readOnly => {
    const execute = vi.spyOn(commandRegistry, 'execute').mockImplementation((async (_id: string, args: { replaceGatewayConfig?: boolean }) => (
      args.replaceGatewayConfig
        ? { ok: true, value: { created: true } }
        : { ok: true, value: { decision: 'replace-required', readOnly, otherDocument: { projectId: 'p', documentId: 'other' } } }
    )) as never);
    render(<Probe onResult={() => undefined} />);
    fireEvent.click(screen.getByText('go'));
    expect(await screen.findByText('Replace CONNECT configuration?')).toBeTruthy();
    const save = screen.queryByRole('button', { name: 'Save in project instead' });
    if (readOnly) expect(save).toBeNull();
    else expect(save).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Replace' }));
    await waitFor(() => expect(execute).toHaveBeenCalledTimes(2));
    expect(execute.mock.calls[1][1]).toMatchObject({ replaceGatewayConfig: true });
  });

  it('read-only project: plain reason, no Save in project, Keep on CONNECT as the action', async () => {
    const execute = mockDecision(true);
    render(<Probe onResult={() => undefined} />);
    fireEvent.click(screen.getByText('go'));
    expect(await screen.findByText('Where should this CONNECT configuration be kept?')).toBeTruthy();
    expect(screen.getByText(/read-only project .* kept only on this CONNECT gateway\./)).toBeTruthy();
    expect(screen.queryByText(/Create Demo\.connect\.json/)).toBeNull();
    expect(screen.queryByRole('button', { name: 'Save in project' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Keep on CONNECT' }));
    await waitFor(() => expect(execute).toHaveBeenCalledTimes(2));
    expect((execute.mock.calls[1][1] as { destination?: string }).destination).toBe('gateway');
  });

  it('writable project: unchanged title, body and both actions', async () => {
    mockDecision(false);
    render(<Probe onResult={() => undefined} />);
    fireEvent.click(screen.getByText('go'));
    expect(await screen.findByText("Save this model's CONNECT configuration in the project?")).toBeTruthy();
    expect(screen.getByText(/Create Demo\.connect\.json and link it to "Demo"/)).toBeTruthy();
    expect((screen.getByRole('button', { name: 'Save in project' }) as HTMLButtonElement).disabled).toBe(false);
    expect(screen.getByRole('button', { name: 'Keep only on CONNECT' })).toBeTruthy();
  });
});
