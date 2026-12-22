// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CommandRegistry } from '../src/core/hmi/rv-command-registry';
import { ensureC4CommandsRegistered } from '../src/core/hmi/c4-command-descriptors';
import { classifyConfigWrite } from '../src/core/hmi/connect-file-status';
import { _resetConnectStore, setConnectConfigWriteHook, setServerUrl } from '../src/core/hmi/connect-store';
import { getCodesys4SourceStatus } from '../src/core/hmi/connect-codesys4-source';
import { commandClassOf } from '../src/plugins/mcp-bridge/rv-mcp-tool-class';
import type { RVViewer } from '../src/core/rv-viewer';

const gateway = vi.hoisted(() => ({ state: 'connected', serverUrl: 'http://localhost:6000', gatewayUnreachable: false }));
vi.mock('../src/core/hmi/connect-store', async original => ({
  ...await original<typeof import('../src/core/hmi/connect-store')>(), getConnectSnapshot: () => gateway,
}));
const args = { interfaceId: 'modbus-unit', path: 'C:/projects/Unit/plc/codesys4/Unit' };
const viewer = { modes: { activeMode: 'editor' } } as RVViewer;
beforeEach(() => { _resetConnectStore(); setServerUrl(gateway.serverUrl); gateway.state = 'connected'; });
afterEach(() => { setConnectConfigWriteHook(null); vi.unstubAllGlobals(); _resetConnectStore(); });

describe('CODESYS 4 source command and config write door', () => {
  it('classifies source POST as a configuration write, leaving previews and build/load outside it', () => {
    expect(classifyConfigWrite('/api/codesys4/source', 'POST', JSON.stringify(args))).toBe('config');
    expect(classifyConfigWrite('/api/codesys4/source?interfaceId=modbus-unit', 'GET', undefined)).toBeNull();
    for (const operation of ['build', 'load', 'status']) expect(classifyConfigWrite(`/api/codesys4/${operation}`, 'POST', undefined)).toBeNull();
  });
  it('dispatches Apply through the registry and the revision/file-sync hook', async () => {
    const registry = new CommandRegistry(); ensureC4CommandsRegistered(registry);
    const descriptor = registry.get('connect.codesys4SourceApply')!;
    expect(commandClassOf(descriptor)).toBe('destructive');
    expect(descriptor).toMatchObject({ scope: 'none', macro: false, readOnly: false });
    expect(commandClassOf(registry.get('connect.codesys4SourceStatus')!)).toBe('read');
    const hook = vi.fn(async (_url: string, _init: RequestInit | undefined, _path: string) =>
      Response.json({ path: args.path, status: 'unchanged', conflicts: [], applied: true }));
    setConnectConfigWriteHook(hook);
    expect(await registry.execute(descriptor.id, args, { viewer, origin: 'mcp' }))
      .toMatchObject({ ok: true, value: { applied: true } });
    expect(hook).toHaveBeenCalledTimes(1);
    const [url, init, path] = hook.mock.calls[0];
    expect(url).toBe(`${gateway.serverUrl}/api/codesys4/source`);
    expect(path).toBe('/api/codesys4/source');
    expect(JSON.parse(String(init?.body))).toEqual({ ...args, apply: true });
    expect(init?.method).toBe('POST');
  });
  it('encodes preview interface ids and never sends apply during GET', async () => {
    const hook = vi.fn(async (_url: string, _init: RequestInit | undefined, _path: string) =>
      Response.json({ path: args.path, status: 'changed', conflicts: [] }));
    setConnectConfigWriteHook(hook);
    expect(await getCodesys4SourceStatus('modbus unit/&')).toMatchObject({ status: 'changed' });
    expect(hook.mock.calls[0][0]).toBe(`${gateway.serverUrl}/api/codesys4/source?interfaceId=modbus%20unit%2F%26`);
    expect(hook.mock.calls[0][1]).toMatchObject({ method: 'GET' });
    expect(hook.mock.calls[0][1]?.body).toBeUndefined();
  });
});
