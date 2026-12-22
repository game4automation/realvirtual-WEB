// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, describe, expect, it, vi } from 'vitest';
import { resolve } from 'node:path';
import { eagerGraphPaths, REPO_ROOT } from './helpers/static-import-graph';
import { CONNECT_PANEL_SOURCE_FILES } from './helpers/connect-panel-sources';
import type { RVViewer } from '../src/core/rv-viewer';
import { commandRegistry, CommandRegistry } from '../src/core/hmi/rv-command-registry';
import { CONNECT_WRITE_SEAT_TAKEOVER_COMMAND as id, ensureConnectCommandsRegistered } from '../src/core/hmi/connect-commands';
import { resetConnectDocumentLease } from '../src/core/hmi/connect-document-lease';
import {
  configureConnectWriteSeat, getConnectWriteSeat, resetConnectWriteSeat,
  setConnectSeatTransport, updateConnectWriteSeat,
} from '../src/core/hmi/connect-write-seat';
import { McpCommandTools } from '../src/plugins/mcp-bridge/rv-mcp-command-tools';
import { callClassOf, commandClassOf } from '../src/plugins/mcp-bridge/rv-mcp-tool-class';

vi.mock('../src/core/hmi/rv-command-registry', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/core/hmi/rv-command-registry')>();
  return { ...actual, commandRegistry: new actual.CommandRegistry() };
});
vi.mock('../src/plugins/mcp-bridge/rv-mcp-dialog-policy', () => ({
  installMcpDialogPolicy: vi.fn(async () => () => []),
}));

const viewer = { modes: { activeMode: 'hmi' } } as unknown as RVViewer;
const tools = new McpCommandTools(() => viewer);
ensureConnectCommandsRegistered();
afterEach(() => { resetConnectWriteSeat(); resetConnectDocumentLease(); });

describe('write-seat takeover UI / MCP execution parity', () => {
  it.each([{}, { projectId: 'p', documentId: 'd' }, { projectId: null, documentId: 'd' }])('takes the same seat through both origins with args %j', async args => {
    const result = { type: 'write_seat_takeover_result' as const, requestId: 'take', ok: true, generation: 2 };
    for (const origin of ['ui', 'mcp'] as const) {
      resetConnectWriteSeat();
      updateConnectWriteSeat({ type: 'write_seat', mine: false, holder: 'previous-tab', max: 1, used: 1, generation: 1 });
      const transport = vi.fn(async () => result);
      setConnectSeatTransport(transport);
      expect(commandRegistry.enabled(id, args, viewer)).toBe(true);
      const executed = vi.fn();
      const unsubscribe = commandRegistry.onExecuted(executed);
      try {
        const output = origin === 'ui'
          ? await commandRegistry.execute(id, args, { origin, viewer })
          : JSON.parse(await tools.webExecute(id, JSON.stringify(args)));
        expect(output).toMatchObject({ ok: true, value: result });
        expect(executed).toHaveBeenCalledWith(expect.objectContaining({ id, args, origin }));
        expect(transport).toHaveBeenCalledExactlyOnceWith({ type: 'write_seat_takeover', ...args });
        expect(getConnectWriteSeat()).toMatchObject({ mine: true, holder: null, generation: 2 });
      } finally { unsubscribe(); }
    }
  });

  it.each([
    { mine: null, reason: 'This CONNECT does not support write seats.' },
    { mine: true, reason: 'This session already holds the write seat.' },
  ])('returns the same enablement refusal to UI and MCP: $reason', async ({ mine, reason }) => {
    if (mine !== null) updateConnectWriteSeat({ type: 'write_seat', mine, max: 1, used: 1 });
    const transport = vi.fn();
    setConnectSeatTransport(transport);
    expect(commandRegistry.enabled(id, {}, viewer)).toEqual({ reason });
    for (const origin of ['ui', 'mcp'] as const) {
      expect(await commandRegistry.execute(id, {}, { origin, viewer })).toEqual({ ok: false, kind: 'disabled', reason });
    }
    expect(JSON.parse(await tools.webExecute(id, '{}'))).toMatchObject({ ok: false, kind: 'disabled', error: reason });
    expect(transport).not.toHaveBeenCalled();
  });

  it.each(['seat-unavailable', undefined])('keeps takeover transport refusals identical across origins (%s)', async reason => {
    configureConnectWriteSeat();
    const transport = vi.fn(async () => ({ type: 'write_seat_takeover_result' as const, requestId: 'take', ok: false, reason }));
    setConnectSeatTransport(transport);
    const refusal = `CONNECT could not take over the write seat (${reason ?? 'unknown'}).`;
    for (const origin of ['ui', 'mcp'] as const) {
      expect(commandRegistry.enabled(id, {}, viewer)).toBe(true);
      expect(await commandRegistry.execute(id, {}, { origin, viewer })).toEqual({ ok: false, kind: 'threw', reason: refusal });
      expect(getConnectWriteSeat().mine).toBe(false);
    }
    expect(JSON.parse(await tools.webExecute(id, '{}'))).toMatchObject({ ok: false, kind: 'threw', error: refusal });
    expect(transport).toHaveBeenCalledTimes(3);
  });

  it('returns the hold age and remaining time identically to UI and MCP', async () => {
    configureConnectWriteSeat();
    setConnectSeatTransport(async () => ({ type: 'write_seat_takeover_result', requestId: 'take',
      ok: false, reason: 'hold', retryAfterMs: 37000, takenOverAgoMs: 23000 }));
    const refusal = 'Write seat taken over 23 s ago, available in 37 s.';
    for (const origin of ['ui', 'mcp'] as const) {
      expect(await commandRegistry.execute(id, {}, { origin, viewer })).toEqual({ ok: false, kind: 'threw', reason: refusal });
    }
    expect(JSON.parse(await tools.webExecute(id, '{}'))).toMatchObject({ ok: false, kind: 'threw', error: refusal });
  });

  it('keeps the panel and seat confirmation outside the startup import graph', () => {
    const graph = eagerGraphPaths(resolve(REPO_ROOT, 'src/main.ts'));
    for (const file of ['ConnectFileSection.tsx', 'ConnectWriteSeatNotice.tsx', 'LicenseSection.tsx']) {
      expect(graph.some(path => path.endsWith(`/core/hmi/${file}`)), file).toBe(false);
    }
    for (const file of CONNECT_PANEL_SOURCE_FILES) {
      expect(graph.some(path => path === resolve(REPO_ROOT, file).replace(/\\/g, '/')), file).toBe(false);
    }
    const storeGraph = eagerGraphPaths(resolve(REPO_ROOT, 'src/core/hmi/connect-write-seat.ts'));
    // plan-2045: shared risk messages are allowed because the module stays an import-free leaf.
    // plan-789: the follower boot flag (a follower tab never takes a seat or a lease) is allowed on the
    // same terms: it is the dependency-free follower state module, asserted import-free below.
    expect(storeGraph.every(path => ['/connect-write-seat.ts', '/connect-document-lease.ts', '/create-store.ts', '/connect-risk-reason.ts', '/rv-follower-flag.ts']
      .some(file => path.endsWith(file)))).toBe(true);
    for (const leaf of ['src/interfaces/connect-risk-reason.ts', 'src/core/engine/rv-follower-flag.ts']) {
      const leafPath = resolve(REPO_ROOT, leaf);
      expect(eagerGraphPaths(leafPath), leaf).toEqual([leafPath.replace(/\\/g, '/')]);
    }
  });

  it('keeps takeover destructive through web_execute and web_batch with its MCP mirror', () => {
    const registry = new CommandRegistry();
    ensureConnectCommandsRegistered(registry);
    expect(registry.get(id)).toMatchObject({ destructive: true, macro: false, mcp: { tool: 'web_connect_write_seat_takeover' } });
    expect(registry.get(id)?.undoLabel).toBeUndefined();
    const classify = (command: string) => { const descriptor = registry.get(command); return descriptor && commandClassOf(descriptor); };
    expect(callClassOf('web_execute', { command: id }, classify, () => undefined, 'edit')).toBe('destructive');
    expect(callClassOf('web_batch', { steps: [{ command: id }] }, classify, () => undefined, 'edit')).toBe('destructive');
  });
});
