// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { McpBridgePlugin } from '../src/plugins/mcp-bridge-plugin';
import { buildMultiDispatcher } from '../src/core/engine/rv-mcp-tools';
import { commandRegistry } from '../src/core/hmi/rv-command-registry';
import { McpCommandTools } from '../src/plugins/mcp-bridge/rv-mcp-command-tools';
import { viewerService } from '../src/core/hmi/usage-gate';
import type { RVViewer } from '../src/core/rv-viewer';
import { installFakeWebSocket, type FakeWebSocketInstall } from './helpers/fake-websocket';

type Frame = { type: string; id: number; result?: string; error?: string };
type Internals = {
  _aiEnabled: boolean;
  _dispatcher: ReturnType<typeof buildMultiDispatcher>;
  _ws: unknown;
  viewer: RVViewer;
  _commandHooksInstalled: boolean;
  _handleMessage(raw: string): Promise<void>;
  onDestroy(): void;
};
let socket: FakeWebSocketInstall;
let bridge: McpBridgePlugin;
const cleanups: Array<() => void> = [];
const viewer = {
  emit: vi.fn(), on: vi.fn(() => () => {}), currentModelRoot: null,
  modes: { activeMode: 'hmi' }, simTime: 0, isSimulationPaused: false,
  sceneLoadGate: { loading: false }, placements: { state: 'idle' },
  loop: { clockStatus: { renderingMode: 'off', executedStepsPerSecond: 0 }, isRunning: true, integrationEnabled: true },
} as unknown as RVViewer;

beforeEach(() => {
  localStorage.clear(); sessionStorage.clear();
  Object.assign(viewerService, { sessionId: '', attempted: true, trustProjectCode: false });
  socket = installFakeWebSocket();
});
afterEach(() => {
  (bridge as unknown as Internals)?.onDestroy();
  for (const cleanup of cleanups.splice(0)) cleanup();
  Object.assign(viewerService, { sessionId: '', attempted: false, trustProjectCode: false });
  commandRegistry.attachViewer(undefined);
  socket.restore(); localStorage.clear(); vi.restoreAllMocks(); vi.unstubAllGlobals();
});

function normal(ai: boolean) {
  bridge = new McpBridgePlugin();
  const p = bridge as unknown as Internals;
  p.viewer = viewer; p._aiEnabled = ai; p._commandHooksInstalled = true;
  p._dispatcher = buildMultiDispatcher([new McpCommandTools(() => viewer)]);
  const sent: Frame[] = [];
  p._ws = { readyState: 1, send: (raw: string) => sent.push(JSON.parse(raw)), close: vi.fn() };
  let id = 0;
  return async (tool: string, args: Record<string, unknown> = {}) => {
    const callId = ++id;
    await p._handleMessage(JSON.stringify({ type: 'call', id: callId, tool, arguments: args }));
    return sent.find(f => f.type === 'result' && f.id === callId)!;
  };
}
function register(id: string, readOnly: boolean, run: () => unknown) {
  const impl = { enabled: () => true as const, run };
  cleanups.push(commandRegistry.register({ id, label: id, scope: 'none', readOnly,
    available: true, unavailableReason: '', argsSchema: {}, impl: async () => impl, eagerImpl: impl }));
}

describe('web command doors and AI control', () => {
  it('AI off refuses both doors before any command runs', async () => {
    const run = vi.fn(); register('door2398.write', false, run);
    const call = normal(false);
    for (const tool of ['web_execute', 'web_query'])
      expect((await call(tool, { command: 'door2398.write' })).error).toMatch(/^AI_DISABLED:/);
    expect(run).not.toHaveBeenCalled();
  });
  it('read door refuses a write without invoking its implementation', async () => {
    const run = vi.fn(); register('door2398.write', false, run);
    const call = normal(true);
    const frame = await call('web_query', { command: 'door2398.write' });
    expect(frame.error).toBeUndefined();
    expect(JSON.parse(frame.result!)).toMatchObject({ ok: false, kind: 'not-read-only' });
    expect(run).not.toHaveBeenCalled();
  });
  it('execute door can run a read command', async () => {
    const run = vi.fn(() => ({ answer: 42 })); register('door2398.read', true, run);
    const call = normal(true);
    const frame = await call('web_execute', { command: 'door2398.read' });
    expect(frame.error).toBeUndefined();
    expect(JSON.parse(frame.result!)).toMatchObject({ ok: true, value: { answer: 42 } });
    expect(run).toHaveBeenCalledTimes(1);
  });
  it('normal tab has no service.tests internal tool', async () => {
    const call = normal(true);
    expect(bridge.internalToolNames).not.toContain('service.tests');
    expect((await call('service.tests')).error).toBe('Unknown tool: service.tests');
  });
  it('attested service tab answers service.tests with AI off and refuses every viewer door', async () => {
    // sessionId is installed by the existing attestation path (service-attest-gate.test.ts).
    Object.assign(viewerService, { sessionId: 'attested-door-2398', attempted: true });
    localStorage.setItem('rv-ai-bridge', JSON.stringify({ enabled: false, port: '18715' }));
    bridge = new McpBridgePlugin(); bridge.init(viewer);
    await vi.waitFor(() => expect(socket.instances).toHaveLength(1));
    socket.last.open();
    expect(bridge.internalToolNames).toContain('service.tests');
    let id = 0;
    const call = async (tool: string) => {
      const callId = ++id;
      socket.last.message({ type: 'call', id: callId, tool, arguments: { action: 'status', jobId: 'unknown-123' } });
      await vi.waitFor(() => expect((socket.last.sent as Frame[]).some(f => f.type === 'result' && f.id === callId)).toBe(true));
      return (socket.last.sent as Frame[]).find(f => f.type === 'result' && f.id === callId)!;
    };
    expect((await call('service.tests')).error).toBeUndefined();
    for (const tool of ['web_execute', 'web_query', 'web_batch', 'web_status', 'web_unknown'])
      expect((await call(tool)).error).toMatch(/^AI_DISABLED:/);
  });
});
