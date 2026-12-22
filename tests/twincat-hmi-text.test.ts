// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, describe, expect, it, vi } from 'vitest';
import { SIGNAL_TEXT_HARD_LIMIT } from '../src/core/engine/rv-signal-text';
import type { SignalValue } from '../src/interfaces/base-industrial-interface';
import { INTERFACE_DEFAULTS } from '../src/interfaces/interface-settings-store';
import { TwinCatHmiInterface, mapTcHmiType, type TcHmiRequest } from '../src/interfaces/twincat-hmi-interface';

let socket: MockSocket;
let codeType = 'STRING';

class MockSocket {
  static readonly OPEN = 1;
  static readonly CONNECTING = 0;
  readyState = 0;
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  subscriptions = new Map<string, number>();
  sent: TcHmiRequest[] = [];

  constructor(_url: string) {
    socket = this;
    queueMicrotask(() => { this.readyState = 1; this.onopen?.(); });
  }
  close(): void { this.readyState = 3; }
  send(raw: string): void {
    const request = JSON.parse(raw) as TcHmiRequest;
    this.sent.push(request);
    const command = request.commands[0];
    if (command.symbol === 'ListSymbols') {
      this.message({ ...request, commands: [{ symbol: 'ListSymbols', readValue: {
        Code: { type: codeType, accessRights: 'read' },
        Speed: { type: 'REAL', accessRights: 'read' },
        WriteCode: { dataType: 'STRING', accessRights: 'write' },
      } }] });
    } else if (request.requestType === 'Subscription') {
      this.subscriptions.set(command.symbol, request.id);
      this.message({ ...request, commands: [{ symbol: command.symbol, error: 0 }] });
    }
  }
  message(message: unknown): void { this.onmessage?.({ data: JSON.stringify(message) }); }
  update(symbol: string, readValue: unknown): void {
    this.message({ requestType: 'Subscription', id: this.subscriptions.get(symbol), commands: [{ symbol, readValue }] });
  }
}

class TestInterface extends TwinCatHmiInterface {
  incoming(): Record<string, SignalValue> { return Object.fromEntries(this.pendingIncoming); }
  write(signals: Record<string, SignalValue>): void { this.sendSignals(signals); }
}

let iface: TestInterface | undefined;
afterEach(() => {
  iface?.disconnect();
  iface = undefined;
  codeType = 'STRING';
  vi.unstubAllGlobals();
});

describe('TwinCAT HMI text', () => {
  it('maps STRING variants to text', () => {
    for (const type of ['STRING', 'string', 'STRING(80)', 'WSTRING', 'WSTRING[40]']) {
      expect(mapTcHmiType(type)).toBe('text');
    }
    expect(mapTcHmiType('REAL')).toBe('float');
  });

  it('discovers and subscribes STRING symbols, preserves updates, and refreshes types', async () => {
    vi.stubGlobal('WebSocket', MockSocket);
    iface = new TestInterface();
    await iface.connect(INTERFACE_DEFAULTS);
    expect(iface.discoveredSignals).toEqual([
      { name: 'Code', type: 'text', direction: 'output', initialValue: '' },
      { name: 'Speed', type: 'float', direction: 'output', initialValue: 0 },
      { name: 'WriteCode', type: 'text', direction: 'input', initialValue: '' },
    ]);
    expect([...socket.subscriptions.keys()]).toEqual(['Code', 'Speed', 'WriteCode']);
    socket.update('Code', '0042');
    socket.update('Speed', '12');
    expect(iface.incoming()).toEqual({ Code: '0042', Speed: 12 });
    socket.update('Code', 'true');
    expect(iface.incoming().Code).toBe('true');
    socket.update('Code', '');
    expect(iface.incoming().Code).toBe('');
    const prefix = 'x'.repeat(SIGNAL_TEXT_HARD_LIMIT - 1);
    socket.update('Code', prefix + '\u{1f680}tail');
    expect(iface.incoming().Code).toBe(prefix);
    iface.write({ WriteCode: '0042' });
    expect(socket.sent.at(-1)?.commands[0]).toEqual({
      symbol: 'WriteCode', commandOptions: ['SendWriteValue'], writeValue: '0042',
    });

    codeType = 'REAL';
    await iface.rediscover();
    socket.update('Code', '0042');
    expect(iface.incoming().Code).toBe(42);
    codeType = 'STRING';
    await iface.rediscover();
    socket.update('Code', '0042');
    expect(iface.incoming().Code).toBe('0042');
    iface.disconnect();
    await iface.connect(INTERFACE_DEFAULTS);
    socket.update('Code', '0042');
    expect(iface.incoming().Code).toBe('0042');
  });
});
