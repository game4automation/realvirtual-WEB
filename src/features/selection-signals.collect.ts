// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { Object3D } from 'three';
import type { RVViewer } from '../core/rv-viewer';
import type { SignalValue } from '../interfaces/base-industrial-interface';
import type { SignalUsage, SignalUsageIndex } from '../core/engine/rv-signal-usage-index';
import { usagesUnder } from '../core/engine/rv-signal-usage-under';
import { isSignalComponentTypeKey, stripComponentNamespace } from '../core/engine/rv-node-registry-component-types';
import { isSignalSlotField } from '../core/engine/rv-component-registry';
import { outermostReference } from '../core/engine/rv-reference-scope';
import { findLayoutObjectAncestor } from '../core/engine/rv-placement-root-pick';
import { resolveSignalAccessName } from '../core/engine/rv-signal-placement-scope';

type SignalsViewer = Pick<RVViewer, 'registry' | 'signalStore' | 'signalUsage' | 'currentModelRoot'>;

export interface SignalAnchor {
  node: Object3D;
  path: string;
  reason: 'placement' | 'reference' | 'node';
}

export interface NodeSignalUsage {
  kind: 'slot' | 'field' | 'plc' | 'logic' | 'panel';
  carrierPath: string;
  component?: string;
  field?: string;
  line?: number;
  written?: boolean;
}

export interface NodeSignalEntry {
  name: string;
  // Unresolved references have no trustworthy direction/type/value.
  direction?: 'PLCInput' | 'PLCOutput';
  plcType?: 'bool' | 'int' | 'float' | 'text';
  nodePath?: string;
  usages: NodeSignalUsage[];
  value?: SignalValue;
  forced: boolean;
  unresolved?: true;
}

export interface NodeSignalsResult {
  anchor: Pick<SignalAnchor, 'path' | 'reason'>;
  entries: NodeSignalEntry[];
}

/** Promotion is explicit. Placement-local names always resolve at the usage carrier. */
export function resolveSignalAnchor(viewer: SignalsViewer, node: Object3D, rootOfPlacement = false): SignalAnchor {
  const reference = outermostReference(node, viewer.currentModelRoot);
  const placement = reference ? null : findLayoutObjectAncestor(node);
  const anchor = rootOfPlacement ? reference ?? placement ?? node : node;
  return {
    node: anchor,
    path: viewer.registry?.getPathForNode(anchor) ?? '',
    reason: anchor === reference ? 'reference' : anchor === placement ? 'placement' : 'node',
  };
}

interface SignalStructure {
  name: string;
  nodePath?: string;
  usages: NodeSignalUsage[];
  unresolved?: true;
}

// Cache only structure. An index invalidation replaces the key even before its
// coalesced revision notification. Weak keys release old models and anchor nodes.
const structures = new WeakMap<SignalUsageIndex, WeakMap<Object3D, SignalStructure[]>>();

function usageKind(usage: SignalUsage): NodeSignalUsage['kind'] {
  if (usage.kind === 'plc-program') return 'plc';
  if (usage.kind === 'logic-step') return 'logic';
  if (usage.kind === 'operator-panel') return 'panel';
  if (usage.kind === 'binding' || usage.componentType && usage.field && isSignalSlotField(usage.componentType, usage.field)) return 'slot';
  return 'field';
}

function collectStructure(viewer: SignalsViewer, anchor: SignalAnchor, index: SignalUsageIndex): SignalStructure[] {
  const registry = viewer.registry;
  const store = viewer.signalStore;
  const entries = new Map<string, SignalStructure>();
  const add = (name: string, unresolved: boolean, nodePath?: string, usage?: NodeSignalUsage) => {
    const key = `${unresolved ? 'unresolved' : 'signal'}\u0000${name}`;
    let entry = entries.get(key);
    if (!entry) {
      entry = { name, usages: [], ...(unresolved ? { unresolved: true } : {}) };
      entries.set(key, entry);
    }
    if (nodePath) entry.nodePath = nodePath;
    if (usage) entry.usages.push(usage);
  };
  anchor.node.traverse(node => {
    const rv = node.userData?.realvirtual as Record<string, unknown> | undefined;
    if (!rv || !Object.keys(rv).some(type => isSignalComponentTypeKey(stripComponentNamespace(type)))) return;
    const path = registry?.getPathForNode(node);
    if (path === undefined || path === null) return;
    const name = store?.exactNameForPath(path);
    // A node not registered in the store must never attach to a global namesake.
    add(name ?? resolveSignalAccessName(node, node.name), name === undefined, path);
  });
  for (const usage of anchor.path ? usagesUnder(index, anchor.path) : []) {
    const carrierPath = usage.kind === 'plc-program' ? usage.plcProgramPath : usage.nodePath;
    if (carrierPath === undefined) continue;
    const carrier = registry?.getNodeExact(carrierPath);
    const data = carrier?.userData?.realvirtual?.[usage.componentType ?? ''];
    const fieldValue: unknown = data?.[usage.field ?? ''];
    const reference = (usage.kind === 'component-field' || usage.kind === 'logic-step')
      && typeof fieldValue !== 'string' && usage.signalPath !== undefined;
    let name = usage.signal;
    let unresolved = !usage.resolved;
    if (usage.kind === 'plc-program') {
      // PlcRuntime.getSignalUsages already uses the PLC binding resolver
      // (including @signal/@local/system names). Never scope that result twice.
      unresolved = !carrier;
    } else if (reference) {
      // Even a legacy name match of a ComponentReference has an exact resolved
      // target path in the index. Its store key is already scoped by construction.
      const exact = store?.exactNameForPath(usage.signalPath!);
      name = exact ?? usage.signal;
      unresolved ||= exact === undefined;
    } else if (usage.byName) {
      // The recorded name, never the raw field text: a panel's field is its whole Config JSON.
      // Resolved like the runtime does; a name that resolves to no store entry stays unresolved
      // (a missing local signal never falls back to a global namesake, signals amendment 2026-12-09).
      const scoped = usage.kind === 'operator-panel' || usage.kind === 'component-field' || usage.kind === 'logic-step';
      // Bindings, metadata, historian and CONNECT already record the store name.
      if (scoped && carrier) name = resolveSignalAccessName(carrier, usage.signal);
      unresolved = (scoped && !carrier) || store?.get(name) === undefined;
    } else if (usage.signalPath) {
      name = store?.exactNameForPath(usage.signalPath) ?? usage.signal;
      unresolved ||= store?.exactNameForPath(usage.signalPath) === undefined;
    }
    add(name, unresolved, undefined, {
      kind: usageKind(usage), carrierPath,
      ...(usage.componentType ? { component: usage.componentType } : {}),
      ...(usage.field ? { field: usage.field } : {}),
      ...(usage.line !== undefined ? { line: usage.line } : {}),
      ...(usage.written !== undefined ? { written: usage.written } : {}),
    });
  }
  return [...entries.values()];
}

/** Read-only snapshot for hierarchy and query; store values/forces are never cached. */
export function collectNodeSignals(viewer: SignalsViewer, anchor: SignalAnchor): NodeSignalsResult {
  const index = viewer.signalUsage.index;
  let byAnchor = structures.get(index);
  if (!byAnchor) structures.set(index, byAnchor = new WeakMap());
  let rows = byAnchor.get(anchor.node);
  if (!rows) {
    rows = collectStructure(viewer, anchor, index);
    byAnchor.set(anchor.node, rows);
  }
  const store = viewer.signalStore;
  return {
    anchor: { path: anchor.path, reason: anchor.reason },
    entries: rows.map(row => {
      const value = row.unresolved ? undefined : store?.get(row.name);
      const type = row.unresolved ? undefined : store?.getType(row.name);
      const direction = type?.startsWith('PLCOutput') ? 'PLCOutput' : type?.startsWith('PLCInput') ? 'PLCInput' : undefined;
      const suffix = direction ? type!.slice(direction.length).toLowerCase() : undefined;
      const plcType = suffix === 'bool' || suffix === 'int' || suffix === 'float' ? suffix
        : suffix === 'text' || suffix === 'string' ? 'text' : undefined;
      const unresolved = row.unresolved || value === undefined;
      return {
        name: row.name, nodePath: row.nodePath, usages: row.usages.map(usage => ({ ...usage })),
        ...(direction ? { direction } : {}), ...(plcType ? { plcType } : {}),
        ...(unresolved ? { unresolved: true as const } : { value }),
        forced: !unresolved && (store?.isForced(row.name) ?? false),
      };
    }),
  };
}
