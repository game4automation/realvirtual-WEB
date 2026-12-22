// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { describe, expect, it, vi } from 'vitest';
import { MqttInterface, resolveMqttConnect } from '../src/interfaces/mqtt-interface';
import { INTERFACE_DEFAULTS } from '../src/interfaces/interface-settings-store';
import type { InterfaceSettings } from '../src/interfaces/interface-settings-store';

const mqtt = vi.hoisted(() => ({ connectAsync: vi.fn() }));
vi.mock('mqtt', () => ({ default: mqtt, connectAsync: undefined }));

class TestMqtt extends MqttInterface {
  connectDirect(settings: InterfaceSettings): Promise<void> { return this.doConnect(settings); }
}

describe('resolveMqttConnect', () => {
  it('resolves a default-only module and preserves its receiver', async () => {
    const client = {
      connected: true,
      on: vi.fn().mockReturnThis(),
      off: vi.fn().mockReturnThis(),
      removeAllListeners: vi.fn().mockReturnThis(),
      subscribe: vi.fn(),
      publish: vi.fn(),
      end: vi.fn(),
    };
    const mod = { default: { connectAsync: vi.fn().mockResolvedValue(client) } };
    await expect(resolveMqttConnect(mod)('ws://broker', {})).resolves.toBe(client);
    expect(mod.default.connectAsync.mock.contexts[0]).toBe(mod.default);

    mqtt.connectAsync.mockReset().mockResolvedValue(client);
    const iface = new TestMqtt();
    try {
      await iface.connectDirect({ ...INTERFACE_DEFAULTS, mqttBrokerUrl: 'ws://broker' });
      expect(mqtt.connectAsync).toHaveBeenCalledWith('ws://broker', expect.objectContaining({
        reconnectPeriod: 0,
        connectTimeout: 5000,
      }));
      expect(mqtt.connectAsync.mock.contexts[0]).toBe(mqtt);
      expect(client.on.mock.calls.map(([event]) => event)).toEqual(['message', 'error', 'close']);
    } finally {
      iface.dispose();
    }
    expect(client.end).toHaveBeenCalledWith(true);
  });

  it('prefers the named connectAsync export and preserves its receiver', async () => {
    const mod = {
      connectAsync: vi.fn().mockResolvedValue('named'),
      default: { connectAsync: vi.fn() },
    };
    await expect(resolveMqttConnect(mod)('ws://broker', {})).resolves.toBe('named');
    expect(mod.connectAsync.mock.contexts[0]).toBe(mod);
    expect(mod.default.connectAsync).not.toHaveBeenCalled();
  });

  it('throws a clear English error when neither export provides connectAsync', () => {
    expect(() => resolveMqttConnect({ default: {} })).toThrow(
      'MQTT module does not export connectAsync on the namespace or default export.',
    );
  });
});
