// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { Codesys4SourceFields } from '../src/core/hmi/connect-codesys4-source-fields';
import { RVViewerProvider } from '../src/hooks/use-viewer';
import type { RVViewer } from '../src/core/rv-viewer';
import { _resetConnectStore, setServerUrl, type ModbusSettings } from '../src/core/hmi/connect-store';
import { commandRegistry } from '../src/core/hmi/rv-command-registry';

const gateway = vi.hoisted(() => ({ state: 'connected', serverUrl: 'http://localhost:6000', gatewayUnreachable: false }));
vi.mock('../src/core/hmi/connect-store', async original => ({
  ...await original<typeof import('../src/core/hmi/connect-store')>(),
  getConnectSnapshot: () => gateway, subscribeConnectStore: () => () => {},
}));
const path = 'C:/projects/Unit/plc/codesys4/Unit';
const changed = { path, status: 'changed', conflicts: [{ kind: 'added', name: 'Count', before: null, after: 'PLCOutputInt' }] };
const applied = vi.fn(async () => {});
const viewer = { modes: { activeMode: 'editor' } } as RVViewer;
function Harness({ initial = null }: { initial?: ModbusSettings['projectSource'] }) {
  const [value, setValue] = useState<ModbusSettings['projectSource']>(initial);
  return <RVViewerProvider value={viewer}><Codesys4SourceFields interfaceId="modbus-unit" value={value} onChange={setValue} onApplied={applied} /></RVViewerProvider>;
}
function selectSource(label: string) {
  fireEvent.mouseDown(screen.getByRole('combobox', { name: 'Source' }));
  fireEvent.click(within(screen.getByRole('listbox')).getByText(label));
}
beforeEach(() => {
  _resetConnectStore(); setServerUrl(gateway.serverUrl);
  gateway.state = 'connected'; gateway.gatewayUnreachable = false;
  applied.mockClear();
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); _resetConnectStore(); commandRegistry.attachViewer(undefined); });

describe('CODESYS 4 Source fields', () => {
  it('starts with Manual and performs no request until a project source is selected', async () => {
    const fetch = vi.fn(async (_url: string, _init?: RequestInit) => Response.json({ path: null, status: 'unchanged', conflicts: [] }));
    vi.stubGlobal('fetch', fetch);
    render(<Harness />);
    expect(screen.getByRole('combobox', { name: 'Source' }).textContent).toContain('Manual');
    expect(screen.queryByLabelText('Project folder')).toBeNull();
    expect(fetch).not.toHaveBeenCalled();
    selectSource('CODESYS 4 project');
    expect(screen.getByLabelText('Project folder')).toBeTruthy();
    expect((screen.getByRole('button', { name: 'Apply' }) as HTMLButtonElement).disabled).toBe(true);
    await waitFor(() => expect(fetch).toHaveBeenCalledTimes(1));
    expect(fetch.mock.calls[0][0]).toBe(`${gateway.serverUrl}/api/codesys4/source?interfaceId=modbus-unit`);
  });
  it('previews conflicts with GET and sends path plus apply only on an explicit click', async () => {
    const calls: { url: string; init?: RequestInit }[] = [];
    let wasApplied = false;
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      calls.push({ url, init });
      if (init?.method === 'POST') wasApplied = true;
      return Response.json(wasApplied ? { path, status: 'unchanged', conflicts: [], applied: true } : changed);
    }));
    render(<Harness initial={{ path }} />);
    await screen.findByText('changed · 1 conflicts');
    expect(screen.getByText('added: Count')).toBeTruthy();
    expect(calls.every(c => c.init?.method === 'GET')).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'Apply' }));
    await waitFor(() => expect(applied).toHaveBeenCalledTimes(1));
    const post = calls.find(c => c.init?.method === 'POST')!;
    expect(post.url).toBe(`${gateway.serverUrl}/api/codesys4/source`);
    expect(JSON.parse(String(post.init?.body))).toEqual({ interfaceId: 'modbus-unit', path, apply: true });
    await screen.findByText('unchanged · 0 conflicts');
  });
  it('shows a binding conflict refusal and keeps the source selected', async () => {
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => Response.json(init?.method === 'POST'
      ? { ...changed, errors: ['Count: the existing model direction is binding.'] } : changed,
    { status: init?.method === 'POST' ? 409 : 200 })));
    render(<Harness initial={{ path }} />);
    await screen.findByText('changed · 1 conflicts');
    fireEvent.click(screen.getByRole('button', { name: 'Apply' }));
    expect(await screen.findByRole('alert')).toHaveProperty('textContent', 'Count: the existing model direction is binding.');
    await waitFor(() => expect((screen.getByRole('button', { name: 'Apply' }) as HTMLButtonElement).disabled).toBe(false));
    expect(screen.getByRole('alert').textContent).toContain('existing model direction');
    expect(applied).not.toHaveBeenCalled();
    expect((screen.getByLabelText('Project folder') as HTMLInputElement).value).toBe(path);
  });
  it('disables Apply with an English reason without CONNECT', async () => {
    gateway.state = 'disconnected';
    const fetch = vi.fn(); vi.stubGlobal('fetch', fetch);
    render(<Harness initial={{ path }} />);
    expect(screen.getByRole('status').textContent).toBe('Not connected to a CONNECT gateway.');
    expect((screen.getByRole('button', { name: 'Apply' }) as HTMLButtonElement).disabled).toBe(true);
    expect(fetch).not.toHaveBeenCalled();
  });
  it('aborts status polling when the editor unmounts', async () => {
    let signal: AbortSignal | null | undefined;
    vi.stubGlobal('fetch', vi.fn((_url: string, init?: RequestInit) => {
      signal = init?.signal;
      return new Promise<Response>(() => {});
    }));
    const rendered = render(<Harness initial={{ path }} />);
    await waitFor(() => expect(signal).toBeDefined());
    rendered.unmount();
    expect(signal!.aborted).toBe(true);
  });
});
