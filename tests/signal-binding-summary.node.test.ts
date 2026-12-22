// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { describe, expect, it } from 'vitest';
import { summarizeBinding, type BindingPlace } from '../src/core/hmi/signal-inspector';

function bound(id: string, topic?: string): BindingPlace {
  return {
    key: id, label: id, iface: { id, type: 'MQTT', enabled: true, signals: [] }, topic, rule: 'required',
    signal: { name: 'Start', type: 'PLCOutputBool', record: false, protocolAddress: 'plant/line/Start' },
  };
}

describe('summarizeBinding', () => {
  const empty = { ...bound('a'), signal: null };

  it('distinguishes offline, no targets and an unbound signal', () => {
    expect(summarizeBinding(null).text).toBe('CONNECT not connected');
    expect(summarizeBinding([]).text).toBe('No CONNECT interfaces');
    expect(summarizeBinding([empty])).toMatchObject({ text: 'Not bound', warnings: [] });
  });

  it('keeps the complete address and identifies a topic', () => {
    expect(summarizeBinding([bound('b')]).text).toBe('Bound to b');
    expect(summarizeBinding([empty, bound('b', 'io')])).toMatchObject({
      text: 'Bound to b (topic)', address: 'plant/line/Start', status: 'bound', warnings: [],
    });
  });

  it('counts distinct bound interfaces', () => {
    expect(summarizeBinding([bound('b'), bound('b', 'io'), bound('c'), empty])).toMatchObject({
      text: 'Bound to 2 interfaces', warnings: ['Multiple bindings'], address: undefined,
    });
  });

  it('names a single interface with multiple topics', () => {
    expect(summarizeBinding([bound('b', 'io'), bound('b', 'pi')])).toMatchObject({
      text: 'Bound to b (2 topics)', warnings: ['Multiple bindings'],
    });
  });

  it('warns only when a bound place requires an address and keeps other verdicts', () => {
    const place = bound('a');
    place.signal!.protocolAddress = ' ';
    expect(summarizeBinding([place], ['Duplicate symbol', 'Changed since last browse']).warnings)
      .toEqual(['Duplicate symbol', 'Changed since last browse', 'Address required']);
    for (const rule of ['container-topic', 'none', 'name-fallback', null] as const) {
      expect(summarizeBinding([{ ...place, rule }]).warnings).toEqual([]);
    }
  });
});
