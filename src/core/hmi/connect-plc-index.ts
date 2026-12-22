// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { signalSourceKey } from '../engine/rv-signal-provider';
import type { PlcIndex, PlcMeta } from '../engine/rv-signal-meta-view';
import type { ConnectInterface, ConnectInterfaceSignal, ConnectSnapshot } from './connect-types';

/** Config order breaks ties as in the old walk (last wins). Keep every row,
 * including legacy duplicates within one topic, for explicit write selection. */
export function buildPlcIndex(interfaces: readonly ConnectInterface[]): PlcIndex {
  const byName = new Map<string, PlcMeta[]>();
  const display = new Map<string, PlcMeta>();
  for (const iface of interfaces) {
    const add = (row: ConnectInterfaceSignal, topic?: string) => {
      if (!row.name) return;
      const ref = { interfaceId: iface.id, topic, signal: row.name };
      const entry: PlcMeta = {
        ...ref, signalSourceKey: signalSourceKey(ref), enabled: iface.enabled !== false,
        source: topic === undefined ? iface.type : iface.type + ' · ' + topic,
        address: row.protocolAddress || undefined, comment: row.comment,
      };
      const entries = byName.get(row.name);
      if (entries) entries.push(entry);
      else byName.set(row.name, [entry]);
      if (entry.enabled || !display.get(row.name)?.enabled) display.set(row.name, entry);
    };
    for (const row of iface.signals ?? []) add(row);
    for (const group of iface.topics ?? []) for (const row of group.signals ?? []) add(row, group.topic);
  }
  return { selected: name => display.get(name), candidates: name => byName.get(name) ?? [] };
}

/** One instance per attached model. Failed reads and temporary disconnects
 * retain the last accepted snapshot. An empty successful read replaces it. */
export class ConnectPlcProjection {
  private context?: string;
  private interfaces?: ConnectInterface[];
  private index?: PlcIndex;

  update(snap: ConnectSnapshot, context: string, readable: boolean, loaded: boolean): PlcIndex | undefined {
    if (!readable || context !== this.context) {
      this.context = context;
      this.interfaces = undefined;
      this.index = undefined;
    }
    if (readable && loaded && snap.state === 'connected' && !snap.gatewayUnreachable
      && this.interfaces !== snap.interfaces) {
      this.interfaces = snap.interfaces;
      this.index = buildPlcIndex(snap.interfaces);
    }
    return this.index;
  }
}
