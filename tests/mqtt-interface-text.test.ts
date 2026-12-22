// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, describe, expect, it, vi } from 'vitest';
import { SIGNAL_TEXT_HARD_LIMIT } from '../src/core/engine/rv-signal-text';
import { INTERFACE_DEFAULTS } from '../src/interfaces/interface-settings-store';
import type { SignalValue } from '../src/interfaces/base-industrial-interface';

let retained: Record<string, string> = {};
let client: ReturnType<typeof createClient>;

function createClient() {
  const handlers: Array<(topic: string, payload: Uint8Array) => void> = [];
  const mock = {
    connected: true,
    on(event: string, callback: (topic: string, payload: Uint8Array) => void) {
      if (event === 'message') handlers.push(callback);
      return mock;
    },
    off(event: string, callback: (topic: string, payload: Uint8Array) => void) {
      if (event === 'message') {
        const index = handlers.indexOf(callback);
        if (index >= 0) handlers.splice(index, 1);
      }
      return mock;
    },
    subscribe() {
      queueMicrotask(() => {
        for (const [topic, payload] of Object.entries(retained)) mock.message(topic, payload);
      });
      return mock;
    },
    publish: vi.fn(),
    removeAllListeners() { handlers.length = 0; return mock; },
    end() { return mock; },
    message(topic: string, payload: string) {
      for (const handler of [...handlers]) handler(topic, new TextEncoder().encode(payload));
    },
  };
  return mock;
}

vi.mock('mqtt', () => ({ connectAsync: vi.fn(async () => { client = createClient(); return client; }) }));

const { MqttInterface, detectSignalType, parsePayloadValue } = await import('../src/interfaces/mqtt-interface');

class TestInterface extends MqttInterface {
  protected override discoveryTimeoutMs = 10;
  incoming(): Record<string, SignalValue> { return Object.fromEntries(this.pendingIncoming); }
}

let iface: TestInterface | undefined;
afterEach(() => { iface?.disconnect(); iface = undefined; });
const settings = { ...INTERFACE_DEFAULTS, activeType: 'mqtt' as const, mqttTopicPrefix: 'rv/' };

describe('MQTT text', () => {
  it('detects text and parses raw text without trimming or boolean/numeric coercion', () => {
    for (const raw of ['', '  scanner \u00c4\u{1f680}\n', '"quoted"']) expect(detectSignalType(raw)).toBe('text');
    for (const raw of ['0042', 'true', '', '  scanner \u00c4\u{1f680}\n', '"quoted"']) {
      expect(parsePayloadValue(raw, 'text')).toBe(raw);
    }
    expect(parsePayloadValue('12', 'float')).toBe(12);
    expect(parsePayloadValue('False', 'bool')).toBe(false);
    expect(detectSignalType('12')).toBe('int');
    expect(detectSignalType('3.5')).toBe('float');
    expect(detectSignalType('true')).toBe('bool');
  });

  it('clamps text without splitting surrogate pairs', () => {
    const prefix = 'x'.repeat(SIGNAL_TEXT_HARD_LIMIT - 1);
    expect(parsePayloadValue(prefix + '\u{1f680}tail', 'text')).toBe(prefix);
  });

  it('uses discovered topic types for raw UTF-8 updates and refreshes them on rediscovery/reconnect', async () => {
    retained = { 'rv/out/Code': '  scanner \u00c4\u{1f680}\n', 'rv/out/Speed': '12.0' };
    iface = new TestInterface();
    await iface.connect(settings);
    expect(iface.discoveredSignals).toEqual([
      { name: 'Code', type: 'text', direction: 'output', initialValue: retained['rv/out/Code'] },
      { name: 'Speed', type: 'float', direction: 'output', initialValue: 12 },
    ]);
    client.message('rv/out/Code', '0042');
    client.message('rv/out/Speed', '12');
    expect(iface.incoming()).toEqual({ Code: '0042', Speed: 12 });
    client.message('rv/out/Code', 'false');
    expect(iface.incoming().Code).toBe('false');
    client.message('rv/out/Code', 'x'.repeat(SIGNAL_TEXT_HARD_LIMIT + 10));
    expect(iface.incoming().Code).toBe('x'.repeat(SIGNAL_TEXT_HARD_LIMIT));

    retained['rv/out/Code'] = '12.0';
    await iface.rediscover();
    client.message('rv/out/Code', '0042');
    expect(iface.incoming().Code).toBe(42);
    retained['rv/out/Code'] = 'scanner';
    await iface.rediscover();
    client.message('rv/out/Code', '0042');
    expect(iface.incoming().Code).toBe('0042');
    iface.disconnect();
    await iface.connect(settings);
    client.message('rv/out/Code', '0042');
    expect(iface.incoming().Code).toBe('0042');
  });
});
