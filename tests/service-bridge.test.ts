// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RVViewer } from '../src/core/rv-viewer';
import { McpBridgePlugin, redactBridgeTarget } from '../src/plugins/mcp-bridge-plugin';
import { viewerService } from '../src/core/hmi/usage-gate';
import { commandRegistry } from '../src/core/hmi/rv-command-registry';
import { installFakeWebSocket, type FakeWebSocketInstall } from './helpers/fake-websocket';

let ws: FakeWebSocketInstall;
let plugin: McpBridgePlugin | undefined;
beforeEach(() => {
  Object.assign(viewerService, { sessionId: 'session-1', trustProjectCode: false, attempted: true });
  localStorage.setItem('rv-ai-bridge', JSON.stringify({ enabled: false, port: '18715' }));
  ws = installFakeWebSocket();
});
afterEach(() => {
  (plugin as unknown as { onDestroy(): void } | undefined)?.onDestroy(); plugin = undefined;
  Object.assign(viewerService, { sessionId: '', trustProjectCode: false, attempted: false });
  ws.restore(); localStorage.removeItem('rv-ai-bridge');
  vi.restoreAllMocks(); vi.unstubAllGlobals();
});
async function start() {
  plugin = new McpBridgePlugin();
  plugin.init({ emit: vi.fn(), on: vi.fn(() => () => {}),
    currentModelRoot: null, sceneLoadGate: { loading: false }, placements: { state: 'idle' },
    simTime: 0, isSimulationPaused: false,
    loop: { clockStatus: { renderingMode: 'off', executedStepsPerSecond: 0 }, isRunning: true, integrationEnabled: true },
  } as unknown as RVViewer);
  await vi.waitFor(() => expect(ws.instances).toHaveLength(1));
  ws.last.open();
  return plugin;
}
async function call(id: number, tool: string, args: Record<string, unknown> = {}) {
  ws.last.message({ type: 'call', id, tool, arguments: args });
  type Result = { type: string; id: number; result?: string; error?: string };
  let frame: Result | undefined;
  await vi.waitFor(() => {
    frame = (ws.last.sent as Result[]).find(f => f.type === 'result' && f.id === id);
    expect(frame).toBeDefined();
  });
  return frame!;
}

describe('viewer service bridge', () => {
  it('opens a same-origin session socket even with AI off and a pinned MCP port', async () => {
    const bridge = await start();
    const target = new URL(ws.last.url);
    expect(target.host).toBe(window.location.host);
    expect(target.pathname).toBe('/webviewer');
    expect(target.searchParams.get('serviceSession')).toBe('session-1');
    expect(bridge.aiEnabled).toBe(false);
    expect((await call(99, 'service.tests', { action: 'status', jobId: 'unknown-123' })).error).toBeUndefined();
    expect(bridge.getSnapshot().target).not.toContain('session-1');
    expect(redactBridgeTarget(ws.last.url)).not.toContain('serviceSession');
    const result = await call(1, 'service.state');
    expect(result.error).toBeUndefined();
    expect(JSON.parse(result.result!)).toMatchObject({ type: 'service-state', ready: false, modelLoaded: false });
  });

  it('permits exactly four service names and dispatches mutations through the registry with AI off', async () => {
    const bridge = await start();
    expect(bridge.internalToolNames).toEqual(['service.state', 'service.tests', 'service.sim', 'service.rendering']);
    const execute = vi.spyOn(commandRegistry, 'execute').mockResolvedValue({ ok: true, value: { accepted: true } });
    expect((await call(1, 'service.sim', { action: 'reset' })).error).toBeUndefined();
    expect((await call(2, 'service.rendering', { mode: 'off' })).error).toBeUndefined();
    expect(execute.mock.calls.map(([id]) => id)).toEqual(['sim.reset', 'sim.rendering.set']);
    bridge.registerInternalTool('unrelated.internal', () => { throw new Error('must not run'); });
    for (const [i, name] of ['web_execute', 'web_batch', 'web_query', 'web_status', 'sim.reset', 'service.unknown', 'unrelated.internal'].entries()) {
      expect((await call(i + 10, name)).error).toMatch(/^AI_DISABLED:/);
    }
    expect(execute).toHaveBeenCalledTimes(2);
  });

  it('a service session never exposes arbitrary tools after AI is enabled', async () => {
    const bridge = await start();
    bridge.setEnabled(true);
    expect((await call(1, 'web_execute', { command: 'editor.delete' })).error).toMatch(/^AI_DISABLED:/);
    expect((await call(2, 'service.state')).error).toBeUndefined();
    expect(ws.last.sent.filter(f => (f as { type: string }).type === 'discover').at(-1)).toMatchObject({ tools: [] });
  });

  it('releases service handlers on deactivation and restores them once on activation', async () => {
    const bridge = await start();
    bridge.onDeactivate();
    expect(bridge.internalToolNames).toEqual([]);
    expect(ws.last.readyState).toBe(WebSocket.CLOSED);
    bridge.onActivate();
    await vi.waitFor(() => expect(ws.instances).toHaveLength(2));
    expect(bridge.internalToolNames).toEqual(['service.state', 'service.tests', 'service.sim', 'service.rendering']);
    ws.last.open();
    expect((await call(1, 'service.state')).error).toBeUndefined();
  });

  it('reports a failed attestation on a channel that can open without a usage gate', async () => {
    viewerService.sessionId = '';
    plugin = new McpBridgePlugin();
    vi.spyOn(plugin as unknown as { _pageContext(): unknown }, '_pageContext').mockReturnValue({
      protocol: 'http:', host: 'localhost:5100', origin: 'http://localhost:5100',
      isDevServer: false, markerCookie: true, isLoopbackPage: true,
    });
    // With no port pin the pre-existing CONNECT-origin path opens the channel.
    localStorage.setItem('rv-ai-bridge', JSON.stringify({ enabled: false, port: '5100' }));
    plugin.init({ emit: vi.fn(), on: vi.fn(() => () => {}), currentModelRoot: null, simTime: 0,
      loop: { clockStatus: { renderingMode: 'off', executedStepsPerSecond: 0 } },
    } as unknown as RVViewer);
    ws.last.open();
    await vi.waitFor(() => expect(ws.last.sent).toContainEqual({ type: 'service-state', ready: false, modelLoaded: false,
      simTime: 0, executedStepsPerSecond: 0, renderingMode: 'off', ownsDocument: false, reason: 'terms not confirmed', loopPace: null }));
    expect(plugin.internalToolNames).toEqual([]);
    expect((await call(2, 'service.tests', { action: 'status', jobId: 'unknown-123' })).error).toMatch(/^AI_DISABLED:/);
    expect((await call(1, 'service.state')).error).toMatch(/^AI_DISABLED:/);
  });
});
