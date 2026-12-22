// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { describe, expect, it } from 'vitest';
import { setNodeId } from '../src/core/engine/rv-node-id';
import { makeSyncFixture, node, plc } from './helpers/signal-sync-fixture';
import { stampNestedPlacementMarkers, stampPlacementMarkers } from '../src/core/engine/rv-placement-instancer';
import { resolveSignalMetaTarget } from '../src/core/engine/rv-signal-meta-target';
import { signalSourceKey } from '../src/core/engine/rv-signal-provider';
import { buildPlcIndex } from '../src/core/hmi/connect-plc-index';

const row = (name: string, protocolAddress: string) => ({
  name, protocolAddress, type: 'PLCOutputBool', record: false, comment: protocolAddress,
});

describe('A7 metadata write planning', () => {
  it('resolves a repeated nested id in its own occurrence and targets the outermost component override', () => {
    const { registry, store } = makeSyncFixture(root => {
      for (const id of ['Left', 'Right']) {
        const outer = node(id, root);
        stampPlacementMarkers(outer, id, id, 'Cell');
        const inner = node('Pump', outer);
        stampNestedPlacementMarkers(inner, id, id + '/nested');
        node('Run', inner, plc('PLCOutputBool', 'Go', { Generated: true }));
      }
    });
    for (const id of ['Left', 'Right']) {
      const leaf = registry.getNodeExact('Asset/' + id + '/Pump/Run')!;
      setNodeId(leaf, 'leaf');
      expect(registry.registerNodeId(leaf, id + '/nested')).toBe(id + '/nested#leaf');
    }
    store.setPlcIndex(buildPlcIndex([{ id: 'a', type: 'S7', enabled: true, signals: [
      row('Left.Pump.Go', 'Q1'), row('Right.Pump.Go', 'Q2'), row('Go', 'wrong'),
    ] }]));
    expect(resolveSignalMetaTarget(registry, store, 'Right/nested#leaf')).toMatchObject({
      kind: 'ready', target: { address: 'Right/nested#leaf', overrideOwner: '#Right',
        component: 'PLCOutputBool', localName: 'Go', runtimeName: 'Right.Pump.Go' },
      source: { address: 'Q2' },
    });
    expect(resolveSignalMetaTarget(registry, store, 'Left/nested#leaf')).toMatchObject({
      kind: 'ready', target: { overrideOwner: '#Left' }, source: { address: 'Q1' },
    });
    for (const name of ['leaf', '#leaf', 'Right#leaf', 'Other/nested#leaf', 'Asset/Right/Pump/Run']) {
      expect(resolveSignalMetaTarget(registry, store, name)).toEqual({ kind: 'unresolved' });
    }
  });

  it('requires a choice even within a mapped topic and rejects stale or non-unique choices', () => {
    const { registry, store } = makeSyncFixture(root => node('Leaf', root, plc('PLCOutputBool', 'Local')));
    const leaf = registry.getNodeExact('Asset/Leaf')!;
    setNodeId(leaf, 'leaf');
    expect(registry.registerNodeId(leaf)).toBe('#leaf');
    const mapping = { interfaceId: 'a', topic: 'line', signal: 'Remote' };
    const choice = { signalSourceKey: signalSourceKey(mapping), address: 'second' };
    const project = (addresses: string[]) => store.setPlcIndex(buildPlcIndex([{
      id: 'a', type: 'MQTT', enabled: true, signals: [row('Local', 'direct')],
      topics: [
        { topic: 'line', mode: 'Json', signals: addresses.map(address => row('Remote', address)) },
        { topic: 'other', mode: 'Json', signals: [row('Remote', 'second')] },
      ],
    }]));
    store.setPlcIndex(buildPlcIndex([
      { id: 'one', type: 'S7', enabled: true, signals: [row('Local', 'Q1')] },
      { id: 'two', type: 'S7', enabled: false, signals: [row('Local', 'Q2')] },
    ]));
    expect(resolveSignalMetaTarget(registry, store, '#leaf')).toMatchObject({
      kind: 'ambiguous', candidates: [{ address: 'Q1' }, { address: 'Q2' }],
    });
    project(['first', 'second']);
    expect(resolveSignalMetaTarget(registry, store, '#leaf')).toMatchObject({
      kind: 'ready', target: { overrideOwner: null }, source: { address: 'direct' },
    });
    expect(resolveSignalMetaTarget(registry, store, '#leaf', mapping)).toMatchObject({
      kind: 'ambiguous', candidates: [{ address: 'first' }, { address: 'second' }],
    });
    expect(resolveSignalMetaTarget(registry, store, '#leaf', mapping, choice)).toMatchObject({
      kind: 'ready', source: { topic: 'line', address: 'second' },
    });
    project(['first']);
    expect(resolveSignalMetaTarget(registry, store, '#leaf', mapping, choice).kind).toBe('missing');
    project(['second', 'second']);
    expect(resolveSignalMetaTarget(registry, store, '#leaf', mapping, choice).kind).toBe('ambiguous');
    expect(leaf.userData.realvirtual.PLCOutputBool.Comment).toBeUndefined();
  });
});
