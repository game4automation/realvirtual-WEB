// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2284 §9 (Node) — the translation between the model's `*.connect.json` and CONNECT's live
 * configuration: roundtrip, foreign keys (contract-documents-projects R5), login fields never
 * written and never sent (R2 #4: user name + password, nested settings, URL user-info, explicit
 * delete), references refused (F5), `AllowWebToPlc` travels, `contentEquals`.
 */

import { describe, expect, it } from 'vitest';
import {
  CONNECT_FILE_SCHEMA,
  contentEquals,
  diffSummary,
  findReference,
  fromLiveConfig,
  liveIsEmpty,
  parseConnectFile,
  serializeConnectFile,
  stripUrlUserInfo,
  toLiveConfig,
  type ConnectConfigFile,
  type LiveConnectConfig,
} from '../src/core/hmi/connect-config-file';

const FILE: ConnectConfigFile = {
  $schema: CONNECT_FILE_SCHEMA,
  Name: 'TestLine',
  Customer: { note: 'kept' },
  Interfaces: [
    {
      Id: 'opcua-1', Type: 'OpcUa', Enabled: false, Endpoint: 'opc.tcp://192.168.0.10:4840',
      UpdateCycleMs: 10, AllowWebToPlc: true, MyOwnField: 'foreign',
      Signals: [{ ProtocolAddress: 'ns=2;s=Speed', Name: 'Speed', Type: 'PLCOutputFloat', DataType: 'Real', Tag: 'x' }],
    },
  ],
  Mirrors: [],
  Mappings: [],
};

/** What `GET /config` answers for FILE once loaded (camelCase, every property, password null). */
function liveOf(over: Record<string, unknown> = {}): LiveConnectConfig {
  return {
    interfaces: [{
      id: 'opcua-1', type: 'OpcUa', enabled: false, endpoint: 'opc.tcp://192.168.0.10:4840',
      updateCycleMs: 10, reconnectDelaySec: 10, allowWebToPlc: true, password: null, username: 'operator',
      signals: [{ protocolAddress: 'ns=2;s=Speed', name: 'Speed', type: 'PLCOutputFloat', dataType: 'Real', comment: '', record: false }],
      ...over,
    }],
    mirrors: [],
    mappings: [],
    webSocket: { port: 7000 },
    interfaceSecrets: [],
  };
}

describe('parseConnectFile', () => {
  it('accepts the schema, a BOM and unknown keys; refuses broken JSON and foreign schemas', () => {
    const ok = parseConnectFile(`﻿${JSON.stringify(FILE)}`);
    expect(ok.ok).toBe(true);
    expect(parseConnectFile('{').ok).toBe(false);
    expect(parseConnectFile('[]').ok).toBe(false);
    expect(parseConnectFile(JSON.stringify({ $schema: 'other/2' })).ok).toBe(false);
    expect(parseConnectFile(JSON.stringify({ Interfaces: {} })).ok).toBe(false);
  });
});

describe('roundtrip file → live → file', () => {
  it('is stable and keeps foreign top-level keys and foreign fields', () => {
    const push = toLiveConfig(FILE, null);
    expect(push.refused).toEqual([]);
    const iface = push.body.interfaces[0] as Record<string, unknown>;
    expect(iface.id).toBe('opcua-1');
    expect(iface.allowWebToPlc).toBe(true); // AllowWebToPlc travels with the file

    const back = fromLiveConfig(liveOf(), FILE);
    expect(back.$schema).toBe(CONNECT_FILE_SCHEMA);
    expect(back.Name).toBe('TestLine');
    expect(back.Customer).toEqual({ note: 'kept' });
    const f = (back.Interfaces as Array<Record<string, unknown>>)[0];
    expect(f.MyOwnField).toBe('foreign');
    expect(f.AllowWebToPlc).toBe(true);
    expect(f.ReconnectDelaySec).toBe(10); // a gateway field the file did not state, now PascalCase
    const sig = (f.Signals as Array<Record<string, unknown>>)[0];
    expect(sig.Tag).toBe('x');
    expect(sig.Name).toBe('Speed');
    // Second roundtrip changes nothing.
    const again = fromLiveConfig(liveOf(), back);
    expect(serializeConnectFile(again)).toEqual(serializeConnectFile(back));
  });
});

describe('login fields (R2 #4)', () => {
  it('never writes user name or password into the file', () => {
    const back = fromLiveConfig(liveOf({ password: 'secret', username: 'operator' }), FILE);
    const text = new TextDecoder().decode(serializeConnectFile(back));
    expect(text).not.toMatch(/operator/);
    expect(text).not.toMatch(/secret/);
    expect(text).not.toMatch(/"Password"|"Username"/);
  });

  it('never writes nested login fields or URL user-info', () => {
    const live = liveOf({
      type: 'MQTT', brokerUrl: 'mqtt://bob:pw@broker:1883', s7: { password: 'x', userName: 'y', rack: 0 },
    });
    const back = fromLiveConfig(live, FILE);
    const f = (back.Interfaces as Array<Record<string, unknown>>)[0];
    expect(f.BrokerUrl).toBe('mqtt://broker:1883');
    expect(f.S7).toEqual({ Rack: 0 });
  });

  it('never sends a login value from the file; the gateway value is kept (password null, user name verbatim)', () => {
    const file: ConnectConfigFile = {
      Interfaces: [{ Id: 'opcua-1', Type: 'OpcUa', Password: 'from-file', Username: 'file-user', S7: { Password: 'nested', Rack: 1 } }],
    };
    const live = liveOf({ s7: { password: null, rack: 0 } });
    const push = toLiveConfig(file, live);
    const iface = push.body.interfaces[0] as Record<string, unknown>;
    expect(iface.password).toBeNull();          // CONNECT: null = keep
    expect(iface.username).toBe('operator');    // the gateway's own value, not the file's
    expect((iface.s7 as Record<string, unknown>).password).toBeNull();
    expect((iface.s7 as Record<string, unknown>).rack).toBe(1);
    expect(JSON.stringify(push.body)).not.toMatch(/from-file|file-user|nested/);
    expect(push.ignoredLogins.length).toBeGreaterThan(0);
  });

  it('keeps the gateway URL user-info when the file states the same URL without it', () => {
    const file: ConnectConfigFile = { Interfaces: [{ Id: 'm', Type: 'MQTT', BrokerUrl: 'mqtt://broker:1883' }] };
    const live: LiveConnectConfig = { interfaces: [{ id: 'm', type: 'MQTT', brokerUrl: 'mqtt://[REDACTED]@broker:1883' }] };
    const iface = toLiveConfig(file, live).body.interfaces[0] as Record<string, unknown>;
    expect(iface.brokerUrl).toBe('mqtt://[REDACTED]@broker:1883'); // CONNECT restores a masked value
    // A different host drops the user-info (it belonged to the old host).
    const moved = toLiveConfig({ Interfaces: [{ Id: 'm', Type: 'MQTT', BrokerUrl: 'mqtt://other:1883' }] }, live);
    expect((moved.body.interfaces[0] as Record<string, unknown>).brokerUrl).toBe('mqtt://other:1883');
  });

  it('an interface new to the gateway is sent without any login (explicit delete is the gateway\'s, never the file\'s)', () => {
    const file: ConnectConfigFile = { Interfaces: [{ Id: 'new', Type: 'S7', Password: '' }] };
    const iface = toLiveConfig(file, liveOf()).body.interfaces.find(i => (i as Record<string, unknown>).id === 'new') as Record<string, unknown>;
    expect('password' in iface).toBe(false);
  });

  it('stripUrlUserInfo', () => {
    expect(stripUrlUserInfo('opc.tcp://u:p@h:4840/x')).toBe('opc.tcp://h:4840/x');
    expect(stripUrlUserInfo('ws://h:1')).toBe('ws://h:1');
    expect(stripUrlUserInfo('plain text')).toBe('plain text');
  });
});

describe('Staubli project credentials (plan-2293 Gate 3)', () => {
  it.each([
    ['Staubli', 'Username', 'Password'],
    ['staubli', 'username', 'password'],
  ])('strips %s login values on save and ignores them on load without dropping foreign fields', (block, userKey, passwordKey) => {
    const previous: ConnectConfigFile = {
      Interfaces: [{ Id: 'staubli-1', Type: 'Staubli', [block]: {
        Address: '127.0.0.1', [userKey]: 'file-user', [passwordKey]: 'file-password', Extra: 'kept',
      } }],
    };
    const live: LiveConnectConfig = { interfaces: [{
      id: 'staubli-1', type: 'Staubli', staubli: { address: '127.0.0.1', username: 'operator', password: null },
    }] };
    const pushed = toLiveConfig(previous, live);
    expect(pushed.refused).toEqual([]);
    expect(pushed.ignoredLogins).toHaveLength(2);
    expect(pushed.body.interfaces[0]).toMatchObject({ staubli: { username: 'operator', password: null } });
    expect(JSON.stringify(pushed.body)).not.toMatch(/file-user|file-password/);

    // Even an in-memory value must not leak into the project file.
    const unredacted = { interfaces: [{ id: 'staubli-1', type: 'Staubli', staubli: {
      address: '127.0.0.1', username: 'operator', password: 'live-password',
    } }] };
    const saved = fromLiveConfig(unredacted, previous);
    const text = new TextDecoder().decode(serializeConnectFile(saved));
    expect(text).not.toMatch(/username|password|operator|file-user|file-password|live-password/i);
    expect(text).toContain('kept');
    expect(contentEquals(previous, live)).toBe(true);
  });

  it.each<Record<string, string | null>>([{}, { Username: null, Password: null }, { Username: '', Password: '' }])(
    'project files cannot clear live credentials, whether login fields are absent, null or empty: %j', loginFields => {
      const live = { interfaces: [{ id: 'staubli-1', type: 'Staubli', staubli: {
        username: 'operator', password: null, address: '127.0.0.1',
      } }] };
      const file: ConnectConfigFile = { Interfaces: [{ Id: 'staubli-1', Type: 'Staubli', Staubli: {
        Address: '127.0.0.1', ...loginFields,
      } }] };
      expect(toLiveConfig(file, live).body.interfaces[0]).toMatchObject({
        staubli: { username: 'operator', password: null },
      });
    },
  );
});

describe('references (F5)', () => {
  it('refuses an interface with $secretRef / ${secret:} / ${env:}, keeps the gateway version, and the write-back keeps the file version', () => {
    const file: ConnectConfigFile = {
      Interfaces: [
        { Id: 'opcua-1', Type: 'OpcUa', Password: { $secretRef: 'linie1.plc' } },
        { Id: 'mq', Type: 'MQTT', BrokerUrl: 'mqtt://b', Token: '${env:MQ_TOKEN}' },
        { Id: 'ok', Type: 'S7' },
      ],
    };
    expect(findReference({ a: { b: '${secret:k}' } } as never)).toBe('a.b');
    const live = liveOf();
    const push = toLiveConfig(file, live);
    expect(push.refused.map(r => r.interfaceId)).toEqual(['opcua-1', 'mq']);
    const ids = push.body.interfaces.map(i => (i as Record<string, unknown>).id);
    expect(ids).toEqual(['opcua-1', 'ok']); // gateway's opcua-1 kept, mq never sent
    expect(JSON.stringify(push.body)).not.toMatch(/secretRef|\$\{env/);

    const back = fromLiveConfig(live, file, { keepInterfaceIds: new Set(['opcua-1', 'mq']) });
    const list = back.Interfaces as Array<Record<string, unknown>>;
    expect(list.find(i => i.Id === 'opcua-1')).toEqual(file.Interfaces && (file.Interfaces as unknown[])[0]);
    expect(list.find(i => i.Id === 'mq')?.Token).toBe('${env:MQ_TOKEN}');
  });
});

describe('contentEquals / liveIsEmpty / diffSummary', () => {
  it('equal when every stated value matches; logins and unstated fields ignored', () => {
    expect(contentEquals(FILE, liveOf())).toBe(true);
    expect(contentEquals(FILE, liveOf({ password: 'changed' }))).toBe(true);
    expect(contentEquals(FILE, liveOf({ endpoint: 'opc.tcp://other:4840' }))).toBe(false);
    expect(contentEquals(FILE, liveOf({ allowWebToPlc: false }))).toBe(false);
  });

  it('differs when the gateway has an interface the file lacks; FMI interfaces are not configuration', () => {
    const live = liveOf();
    (live.interfaces as unknown[]).push({ id: 'extra', type: 'S7' });
    expect(contentEquals(FILE, live)).toBe(false);
    expect(diffSummary(FILE, live)).toMatch(/only on the gateway: extra/);
    const fmi = liveOf();
    (fmi.interfaces as unknown[]).push({ id: 'fmu-1', type: 'FMI' });
    expect(contentEquals(FILE, fmi)).toBe(true);
    // A load keeps the model-managed interface running, the write-back never stores it.
    expect(toLiveConfig(FILE, fmi).body.interfaces.map(i => (i as Record<string, unknown>).id)).toContain('fmu-1');
    expect(JSON.stringify(fromLiveConfig(fmi, FILE))).not.toMatch(/fmu-1/);
  });

  it('liveIsEmpty', () => {
    expect(liveIsEmpty({ interfaces: [], mirrors: [], mappings: [] })).toBe(true);
    expect(liveIsEmpty({ interfaces: [{ id: 'f', type: 'FMI' }] })).toBe(true);
    expect(liveIsEmpty(liveOf())).toBe(false);
  });

  it('gateway-level webSocket settings pass through a push', () => {
    expect(toLiveConfig(FILE, liveOf()).body.webSocket).toEqual({ port: 7000 });
  });
});
