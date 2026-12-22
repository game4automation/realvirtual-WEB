// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/** Stored-document inventory/planner. No scene mutation, name matching or solver. */
import type { Object3D } from 'three';
import type { NodeRegistry } from './rv-node-registry';
import { childOccurrence, occurrenceSegments, fullNodeAddress, parseNodeAddress, ROOT_OCCURRENCE } from './rv-node-id';
import { relativeAddress } from './rv-reference-writer';
import { visitReferences } from './rv-node-path-rewrite.mjs';
import type { ProblemInput } from '../hmi/problems-store';
import { carriedRootKeysOf } from './rv-carried-root-keys';

export type JsonRecord = Record<string, unknown>;
export const isRecord = (v: unknown): v is JsonRecord => !!v && typeof v === 'object' && !Array.isArray(v);
export const cloneStored = <T>(v: T): T => v === undefined ? v : structuredClone(v);
export const absoluteIn = (scope: string, address: string): string => {
  const p = parseNodeAddress(address);
  return fullNodeAddress(occurrenceSegments(p.occurrence).reduce(childOccurrence, scope), p.nodeId);
};

export interface RobotSwapRoles {
  occurrence: string;
  /** Full addresses, including occurrence even for a RobotIK carried on a socket root. */
  addresses: ReadonlyMap<string, string>;
  /** The SAME tool file moves: only its occurrence prefix changes. */
  tool?: { old: string; next: string };
  missingToolSocket?: string;
  /** Destination component types for role-keyed override patches. */
  components: ReadonlyMap<string, ReadonlySet<string>>;
}
export interface RobotSwapField {
  owner: Object3D;
  component: string;
  field: string;
  prev: unknown;
  value: unknown;
}
export interface RobotSwapRelations { fields: RobotSwapField[]; problems: ProblemInput[] }

export function inRobotOccurrence(occurrence: string, robot: string): boolean {
  return occurrence === robot || occurrence.startsWith(robot + '/');
}

export function mapRobotSwapAddress(address: string, roles: RobotSwapRoles): string | null {
  const exact = roles.addresses.get(address);
  if (exact) return exact;
  const { occurrence, nodeId } = parseNodeAddress(address);
  if (roles.tool && inRobotOccurrence(occurrence, roles.tool.old)) {
    return fullNodeAddress(roles.tool.next + occurrence.slice(roles.tool.old.length), nodeId);
  }
  return inRobotOccurrence(occurrence, roles.occurrence) ? null : address;
}

/** All four storage classes in rv-retarget-inventory, plus panel JSON and names. */
export function planRobotSwapRelations(registry: NodeRegistry, roles: RobotSwapRoles, signalPath?: (name: string) => string | undefined): RobotSwapRelations {
  const fields: RobotSwapField[] = [], problems: ProblemInput[] = [];
  const diagnosed = new Set<string>();
  const root = registry.rootOfOccurrence(ROOT_OCCURRENCE);
  if (!root) throw new Error('robot-swap-binding-missing: The storing document is unavailable');
  function diagnose(owner: Object3D, label: string, written: string, code = 'robot-swap-binding-missing') {
    const path = registry.getPathForNode(owner) ?? owner.name;
    const id = `${code}:${roles.occurrence}:${registry.getAddressForNode(owner)}:${label}:${written}`;
    if (diagnosed.has(id)) return;
    diagnosed.add(id);
    problems.push({ id, code, severity: 'warning', nodePath: path,
      title: code === 'robot-swap-tool-socket-missing' ? 'Replacement robot has no declared tool socket' : 'Robot swap binding needs repair',
      detail: `${label} on "${path}": kept ${written}; no deterministic replacement is declared.` });
  }
  function mapped(owner: Object3D, label: string, value: string, scope: string, nextScope = scope, expected?: string): string {
    const absolute = absoluteIn(scope, value), next = mapRobotSwapAddress(absolute, roles);
    if (next === null) { diagnose(owner, label, value); return value; }
    const types = roles.components.get(next);
    if (expected && next !== absolute && types && !types.has(expected.replace(/_\d+$/, ''))) {
      diagnose(owner, label, value); return value;
    }
    const relative = relativeAddress(nextScope, next);
    if (relative === null) { diagnose(owner, label, value); return value; }
    return relative;
  }
  function movedScope(scope: string): string {
    return roles.tool && inRobotOccurrence(scope, roles.tool.old)
      ? roles.tool.next + scope.slice(roles.tool.old.length) : scope;
  }
  function rewriteMappings(owner: Object3D, component: string, data: JsonRecord, scope: string, label: string): void {
    const field = component === 'PlacementMeta' ? 'signalMappings' : component.replace(/_\d+$/, '') === 'SignalLinks' ? 'Mappings' : null;
    if (!field || !Array.isArray(data[field])) return;
    for (const m of data[field]) {
      if (!isRecord(m)) continue;
      if (typeof m.componentAddress === 'string') {
        const next = mapped(owner, `${label}.${field}.componentAddress`, m.componentAddress, scope, movedScope(scope), typeof m.componentType === 'string' ? m.componentType : undefined);
        if (next !== m.componentAddress) delete m.componentPath; // cached runtime path must not defeat the new address
        m.componentAddress = next;
      }
      else if (typeof m.componentPath === 'string') diagnose(owner, `${label}.${field}`, m.componentPath);
      if (m.sourceKind === 'internal' && typeof m.sourceAddress === 'string') {
        m.sourceAddress = mapped(owner, `${label}.${field}.sourceAddress`, m.sourceAddress, ROOT_OCCURRENCE);
      }
    }
  }
  function panel(owner: Object3D, data: JsonRecord, label: string): void {
    if (typeof data.Config !== 'string' && !isRecord(data.Config)) return;
    let config: unknown;
    try { config = typeof data.Config === 'string' ? JSON.parse(data.Config) : cloneStored(data.Config); }
    catch { diagnose(owner, label, 'unparseable operator-panel Config'); return; }
    const names = new Set<string>();
    // Names are a legacy signal contract, not node addresses. Diagnose signals
    // owned by A; never search B for a matching name.
    for (const address of registry.getRegisteredAddresses()) {
      const p = parseNodeAddress(address);
      if (!inRobotOccurrence(p.occurrence, roles.occurrence)) continue;
      const node = registry.getNodeByAddress(p.nodeId, p.occurrence);
      for (const [type, raw] of Object.entries(node?.userData?.realvirtual ?? {})) {
        if (/^PLC(?:Input|Output)/.test(type) && isRecord(raw)) names.add(typeof raw.Name === 'string' && raw.Name ? raw.Name : node!.name);
      }
    }
    const ownedSignal = (name: string): boolean => {
      if (names.has(name)) return true;
      const path = signalPath?.(name), node = path ? registry.getNodeExact(path) : null;
      const occurrence = node ? registry.docOccurrenceOf(node) : null;
      return occurrence != null && inRobotOccurrence(occurrence, roles.occurrence);
    };
    function walk(value: unknown) {
      if (Array.isArray(value)) { value.forEach(walk); return; }
      if (!isRecord(value)) return;
      for (const [key, child] of Object.entries(value)) {
        if (key === 'signal' && typeof child === 'string' && ownedSignal(child)) diagnose(owner, `${label}.signal`, child);
        if (key === 'signals' && Array.isArray(child)) for (const name of child) if (typeof name === 'string' && ownedSignal(name)) diagnose(owner, `${label}.signals`, name);
        walk(child);
      }
    }
    if (isRecord(config) && Array.isArray(config.links)) {
      for (const link of config.links) {
        if (isRecord(link) && typeof link.target === 'string' && link.target.includes('#')) {
          link.target = mapped(owner, `${label}.links.target`, link.target, ROOT_OCCURRENCE);
        }
      }
    }
    walk(config);
    // Keep the author's JSON bytes when no address changed.
    const before = typeof data.Config === 'string' ? JSON.parse(data.Config) : data.Config;
    if (JSON.stringify(config) !== JSON.stringify(before)) data.Config = typeof data.Config === 'string' ? JSON.stringify(config) : config;
  }
  function values(owner: Object3D, extras: JsonRecord, bindScope: string, label: string): void {
    visitReferences(extras, ref => {
      if (ref.form === 'address' && ref.address) {
        const address = mapped(owner, `${label}.${ref.componentKey}.${ref.field}`, ref.address, ROOT_OCCURRENCE, ROOT_OCCURRENCE, ref.refComponentType);
        if (address !== ref.address) ref.set(isRecord(ref.value) ? { ...ref.value, address } : { address });
      } else if (ref.form === 'path' && ref.path.trim()) {
        // Only a proven relation into A belongs in this swap's diagnosis. Other
        // legacy/unresolved paths retain their normal reference-audit verdict.
        const target = registry.getNodeExact(ref.path);
        const scope = target ? registry.docOccurrenceOf(target) : null;
        if (scope !== null && inRobotOccurrence(scope, roles.occurrence)
          || target && ref.refComponentType === 'RobotIK' && registry.contentOccurrenceOf(target) === roles.occurrence) {
          diagnose(owner, `${label}.${ref.componentKey}.${ref.field}`, ref.path);
        }
      }
    }, { skipComponent: key => key === 'AssetOverrides' });
    for (const [component, data] of Object.entries(extras)) {
      if (!isRecord(data)) continue;
      rewriteMappings(owner, component, data, bindScope, label);
      if (component.replace(/_\d+$/, '') === 'WebOperatorPanel') panel(owner, data, label);
    }
  }
  function overrides(owner: Object3D, data: JsonRecord, scope: string): void {
    if (!isRecord(data.byAddress)) return;
    const entries = data.byAddress, out: JsonRecord = {};
    for (const [key, raw] of Object.entries(entries)) {
      if (!isRecord(raw)) { out[key] = raw; continue; }
      const absolute = absoluteIn(scope, key), next = mapRobotSwapAddress(absolute, roles);
      const oldNode = registry.resolveRefInOccurrence(scope, { address: key });
      const bindScope = oldNode.status === 'resolved' && registry.isReferenceNode(oldNode.node)
        ? registry.contentOccurrenceOf(oldNode.node) ?? scope : absoluteIn(scope, key).split('#')[0] || scope;
      values(owner, raw, bindScope, `AssetOverrides[${key}]`);
      if (isRecord(raw.AssetOverrides)) overrides(owner, raw.AssetOverrides, bindScope);
      let newKey = next === null ? key : relativeAddress(movedScope(scope), next) ?? key;
      const missingTool = roles.missingToolSocket && (absolute === roles.missingToolSocket
        || inRobotOccurrence(parseNodeAddress(absolute).occurrence, `${roles.occurrence}/${parseNodeAddress(roles.missingToolSocket).nodeId}`));
      if (missingTool) {
        newKey = key;
        diagnose(owner, `AssetOverrides[${key}]`, key, 'robot-swap-tool-socket-missing');
      } else if (next === null) diagnose(owner, `AssetOverrides[${key}]`, key);
      // Only compatible patches follow a declared role. Tool content retains its
      // own schema. Never carry a derived TCP/declaration override to B.
      const allowed = roles.components.get(next ?? '');
      if (newKey === key && allowed && roles.addresses.has(absolute)) {
        for (const [type, patch] of Object.entries(raw)) {
          const base = type.replace(/_\d+$/, '');
          if (!allowed.has(base) && !(base === 'Drive_FollowPosition' && allowed.has('Drive'))
            || base === 'RobotIK' && isRecord(patch) && ('TCP' in patch || 'ToolSocket' in patch)) {
            diagnose(owner, `AssetOverrides[${key}].${type}`, key);
          }
        }
      }
      if (newKey !== key && allowed) {
        const moving: JsonRecord = {}, staying: JsonRecord = {};
        for (const [type, patch] of Object.entries(raw)) {
          const base = type.replace(/_\d+$/, '');
          if (base === 'RobotIK' && isRecord(patch) && ('TCP' in patch || 'ToolSocket' in patch)) staying[type] = patch;
          else if (allowed.has(base) || (base === 'Drive_FollowPosition' && allowed.has('Drive'))) moving[type] = patch;
          else staying[type] = patch;
        }
        if (Object.keys(staying).length) { out[key] = staying; diagnose(owner, `AssetOverrides[${key}]`, key); }
        if (!Object.keys(moving).length) continue;
        if (Object.hasOwn(entries, newKey) || Object.hasOwn(out, newKey)) throw new Error(`robot-swap-binding-collision: ${newKey}`);
        out[newKey] = moving;
      } else {
        if (newKey !== key && (Object.hasOwn(entries, newKey) || Object.hasOwn(out, newKey))) throw new Error(`robot-swap-binding-collision: ${newKey}`);
        out[newKey] = raw;
      }
    }
    data.byAddress = out;
  }
  const walk = (owner: Object3D): void => {
    if (registry.docOccurrenceOf(owner) !== ROOT_OCCURRENCE) return;
    const prev: JsonRecord = owner.userData?.realvirtual ?? {}, next = cloneStored(prev);
    // A placement root carries source components at runtime; those declarations
    // belong to the source file, even though the socket itself is an owned node.
    for (const key of carriedRootKeysOf(owner)) delete next[key];
    const scope = (registry.isReferenceNode(owner) ? registry.contentOccurrenceOf(owner) : registry.docOccurrenceOf(owner)) ?? ROOT_OCCURRENCE;
    values(owner, next, scope, 'document');
    if (isRecord(next.AssetOverrides)) overrides(owner, next.AssetOverrides, scope);
    for (const [component, data] of Object.entries(next)) {
      if (!isRecord(data)) continue;
      const previous = isRecord(prev[component]) ? prev[component] : {};
      for (const [field, value] of Object.entries(data)) {
        if (JSON.stringify(value) !== JSON.stringify(previous[field])) fields.push({ owner, component, field, prev: cloneStored(previous[field]), value });
      }
    }
    if (!registry.isReferenceNode(owner)) for (const child of owner.children) walk(child);
  };
  walk(root);
  return { fields, problems };
}
