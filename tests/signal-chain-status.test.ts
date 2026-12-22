// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, describe, expect, it } from 'vitest';
import { McpBridgePlugin } from '../src/plugins/mcp-bridge-plugin';
import { announceLoopProbe, stopSignalChain } from '../src/interfaces/signal-chain-session';

afterEach(() => stopSignalChain('test cleanup'));

describe('signalChain in web_status', () => {
  it('handles a loop_probe channel notice without enabling AI control', async () => {
    const bridge = new McpBridgePlugin();
    const receive = (bridge as unknown as { _handleMessage(raw: string): Promise<void> })._handleMessage.bind(bridge);
    const probe = { type: 'loop_probe', state: 'started', probeId: 'channel-test', outSignal: 'Probe_Out', inSignal: 'Probe_In' };
    await receive(JSON.stringify(probe));
    expect(JSON.parse(await bridge.webStatus(1, 'full')).signalChain).toMatchObject({ active: true, probeId: 'channel-test' });
    await receive(JSON.stringify({ ...probe, state: 'ended' }));
    expect(JSON.parse(await bridge.webStatus(1, 'full')).signalChain).toMatchObject({ active: false, reason: 'ended' });
  });

  it('adds browser chain statistics only at full detail', async () => {
    const bridge = new McpBridgePlugin();
    announceLoopProbe({ type: 'loop_probe', state: 'started', probeId: 'status-test', outSignal: 'Probe_Out', inSignal: 'Probe_In' });
    expect(JSON.parse(await bridge.webStatus(1, 'basic'))).not.toHaveProperty('signalChain');
    expect(JSON.parse(await bridge.webStatus(1, 'render'))).not.toHaveProperty('signalChain');
    expect(JSON.parse(await bridge.webStatus(1, 'full')).signalChain).toMatchObject({ active: true,
      probeId: 'status-test', samples: 0, superseded: 0, receiveToCommit: { meanMs: null, maxMs: null },
      commitToSend: { meanMs: null, maxMs: null }, receiveToSend: { meanMs: null, maxMs: null } });
    bridge.onModelCleared();
    expect(JSON.parse(await bridge.webStatus(1, 'full')).signalChain).toMatchObject({ active: false, reason: 'model changed' });
  });
});
