// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { fullNodeAddress, occurrenceSegments, parseNodeAddress, ROOT_OCCURRENCE } from './rv-node-id';
import type { NodeRegistry } from './rv-node-registry';
import type { SignalStore } from './rv-signal-store';
import { resolveSignalName, trackedSignalOf } from './rv-signal-construction';
import { signalSourceKey, type SignalSourceRef } from './rv-signal-provider';
import type { PlcIndex, PlcMeta } from './rv-signal-meta-view';

/** A choice is tied to both provider+signal and protocol address. Neither a
 * display label nor an array position identifies a legacy duplicate. */
export type PlcChoice = Pick<PlcMeta, 'signalSourceKey' | 'address'>;

export interface SignalMetaTarget {
  address: string;
  component: string;
  runtimeName: string;
  localName: string;
  /** Null for a direct document edit. Placed values belong to this outer reference. */
  overrideOwner: string | null;
}

type Resolution =
  | { kind: 'unresolved' }
  | { kind: 'missing' | 'ambiguous'; target: SignalMetaTarget; candidates: readonly PlcMeta[] }
  | { kind: 'ready'; target: SignalMetaTarget; source: PlcMeta };

/**
 * Resolve again at execution time. Only an exact, currently registered leaf
 * can be targeted. The caller supplies the effective mapping when there is one.
 * This is a read-only plan for an editor component op, never a scene mutation.
 */
export function resolveSignalMetaTarget(
  registry: NodeRegistry, store: SignalStore, address: string,
  mapping?: SignalSourceRef, choice?: PlcChoice,
  // Commands use an authoritative, revision-pinned GET without changing the display projection.
  snapshot?: PlcIndex,
): Resolution {
  const { occurrence, nodeId } = parseNodeAddress(address);
  const node = registry.getNodeByAddress(nodeId, occurrence);
  if (!node || registry.getAddressForNode(node) !== address) return { kind: 'unresolved' };
  const tracked = trackedSignalOf(store, node);
  if (!tracked || registry.getPathForNode(node) !== tracked.path
    || store.exactNameForPath(tracked.path) !== tracked.name) return { kind: 'unresolved' };
  const data = node.userData.realvirtual?.[tracked.type];
  if (!data) return { kind: 'unresolved' };
  const outer = occurrenceSegments(occurrence)[0];
  const target: SignalMetaTarget = {
    address, component: tracked.type, runtimeName: tracked.name,
    localName: resolveSignalName(node, data, tracked.override).local,
    overrideOwner: outer ? fullNodeAddress(ROOT_OCCURRENCE, outer) : null,
  };
  const name = mapping?.signal ?? target.runtimeName;
  const rows = snapshot ? snapshot.candidates(name) : store.plcSources(name);
  const candidates = mapping ? rows.filter(row => row.signalSourceKey === signalSourceKey(mapping)) : rows;
  const matches = choice ? candidates.filter(row =>
    row.signalSourceKey === choice.signalSourceKey && row.address === choice.address) : candidates;
  if (matches.length !== 1) {
    return { kind: matches.length ? 'ambiguous' : 'missing', target, candidates };
  }
  return { kind: 'ready', target, source: matches[0] };
}
