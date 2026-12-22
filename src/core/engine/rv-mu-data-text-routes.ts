// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { SignalBindingReader } from './rv-signal-binding-reader';
import type { SignalStore } from './rv-signal-store';

type Enabled = () => boolean;
interface Edge { channel: string; enabled: Enabled }
type Graph = Map<string, Edge[]>;
type Slots<T> = WeakMap<object, Map<string, T>>;
interface Topology {
  version: number;
  outgoing: Graph;
  incoming: Graph;
  roots: Slots<Edge[]>;
}

function link(graph: Graph, from: string, to: string, enabled: Enabled): void {
  let next = graph.get(from);
  if (!next) graph.set(from, next = []);
  next.push({ channel: to, enabled });
}

const alwaysEnabled: Enabled = () => true;

function slots<T>(index: Slots<T>, instance: object): Map<string, T> {
  let fields = index.get(instance);
  if (!fields) index.set(instance, fields = new Map());
  return fields;
}

/** Derived topology only: no samples, truncation flags or snapshot state. */
export class MUDataTextRoutes {
  private reader?: WeakRef<SignalBindingReader>;
  private topology?: Topology;

  limit(reader: SignalBindingReader | null | undefined, store: SignalStore,
    instance: object, field: string): number | undefined {
    if (this.reader?.deref() !== reader || this.topology?.version !== reader?.version) {
      this.topology = undefined;
      this.reader = reader ? new WeakRef(reader) : undefined;
    }
    if (!reader || reader.version === -1) return undefined;
    let topology = this.topology;
    if (!topology || topology.version !== reader.version) {
      topology = { version: reader.version, outgoing: new Map(), incoming: new Map(),
        roots: new WeakMap() };
      const { roots, outgoing, incoming } = topology;
      reader.forEachTextBinding((owner, slot, source, target, role, enabled = alwaysEnabled) => {
        if (owner) {
          const fields = slots(roots, owner);
          let channels = fields.get(slot);
          if (!channels) fields.set(slot, channels = []);
          channels.push({ channel: source, enabled });
          if (target) channels.push({ channel: target, enabled });
        }
        if (!target || role === 'unknown') return;
        const [from, to] = role === 'feedback' ? [target, source] : [source, target];
        link(outgoing, from, to, enabled); link(incoming, to, from, enabled);
      }, true);
      this.topology = topology;
    }
    const address = (instance as Record<string, unknown>)[field];
    const start = typeof address === 'string' && address ? store.nameForPath(address) : undefined;
    const channels = new Set<string>();
    for (const root of topology.roots.get(instance)?.get(field) ?? []) {
      if (root.enabled()) channels.add(root.channel);
    }
    if (start) channels.add(start);
    const graph = field === 'DataText' ? topology.outgoing : topology.incoming;
    // Read activation on the reachable chain: in-place toggles precede the next versioned tick.
    // Set iteration visits additions; each channel is expanded once, including cycles.
    for (const channel of channels) for (const next of graph.get(channel) ?? []) {
      if (next.enabled()) channels.add(next.channel);
    }
    let limit: number | undefined;
    // setTextLimit has no catalog notification: cache channels, never their limits.
    for (const channel of channels) limit = Math.min(limit ?? Infinity, store.getTextLimit(channel));
    return limit;
  }
}
