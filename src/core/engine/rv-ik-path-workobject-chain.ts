// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
/** Start-only provenance analysis. Never reads poses or controls another path. */
import type { Object3D } from 'three';
import type { RVIKPath } from './rv-ik-path';
import type { NodeRegistry } from './rv-node-registry';
import type { SignalStore } from './rv-signal-store';
import type { PlcVarMeta } from '../plc-control';
import { getPlcControl, getPlcRuntime } from '../plc-control';
import { channelForSlot, forEachSlotClaim } from './rv-slot-authority';
import { hasCarriedRootComponent, storedReadOptions } from './rv-carried-root-keys';
import { externalAxisOf } from './rv-external-axis-link';
import { toolTransformOf } from './rv-robot-tool-change-port';
import { isComponentReference } from './rv-node-path-rewrite.mjs';

export interface DirectSignalAssignment { input: string; output: string }
export interface WorkObjectChainTopology {
  inputs: readonly string[];
  sources: readonly { node: Object3D; signals: readonly string[] }[];
  movedByCoupledPaths: ReadonlySet<Object3D>;
  assignments: readonly DirectSignalAssignment[];
  parentOf?(node: Object3D): Object3D | null;
}

/** Small pure input surface: tests can feed the deployed assignment list directly. */
export function analyzeWorkObjectChain(topology: WorkObjectChainTopology): boolean {
  const upstream = new Map<string, Set<string>>();
  for (const { input, output } of topology.assignments) {
    const entries = upstream.get(output) ?? new Set<string>();
    entries.add(input); upstream.set(output, entries);
  }
  const unsafe = new Set<string>();
  for (const source of topology.sources) {
    const ancestors = new Set<Object3D>();
    for (let node: Object3D | null = source.node; node; node = topology.parentOf ? topology.parentOf(node) : node.parent) {
      if (ancestors.has(node) || topology.movedByCoupledPaths.has(node)) { source.signals.forEach(signal => unsafe.add(signal)); break; }
      ancestors.add(node);
    }
  }
  const visiting = new Set<string>(), safe = new Set<string>();
  const visit = (signal: string): boolean => {
    if (unsafe.has(signal) || visiting.has(signal)) return true;
    if (safe.has(signal)) return false;
    visiting.add(signal);
    for (const input of upstream.get(signal) ?? []) if (visit(input)) return true;
    visiting.delete(signal); safe.add(signal); return false;
  };
  return topology.inputs.some(visit);
}

/** Strip comments (including nested ST comments) and strings before matching statements. */
function executableSource(source: string): string {
  let clean = '', depth = 0, quote = '', lineComment = false;
  for (let i = 0; i < source.length; i++) {
    const c = source[i], next = source[i + 1];
    if (lineComment) { if (c === '\n') { lineComment = false; clean += '\n'; } continue; }
    if (depth) {
      if (c === '(' && next === '*') { depth++; i++; }
      else if (c === '*' && next === ')') { depth--; i++; }
      clean += ' '; continue;
    }
    if (quote) {
      if (c === '$') i++;
      else if (c === quote) { if (next === quote) i++; else quote = ''; }
      clean += ' '; continue;
    }
    if (c === '(' && next === '*') { depth = 1; i++; clean += ' '; }
    else if (c === '/' && next === '/') { lineComment = true; i++; clean += ' '; }
    else if (c === "'" || c === '"') { quote = c; clean += ' '; }
    else clean += c;
  }
  return clean.replace(/\bVAR(?:_[A-Z]+)?\b[\s\S]*?\bEND_VAR\b/gi, ' ');
}

/** Only exact variable copies count. Computed expressions remain RR1. */
export function deployedDirectAssignments(source: string, meta: PlcVarMeta, programKey = ''): DirectSignalAssignment[] {
  const signals = new Map(meta.externals?.map(v => [v.name.toUpperCase(), v.signalName ?? v.name]));
  const locals = new Set(meta.declarations.map(v => v.name.toUpperCase()));
  const key = (name: string): string | undefined => signals.get(name.toUpperCase())
    ?? (locals.has(name.toUpperCase()) ? `\u0000st:${programKey}:${name.toUpperCase()}` : undefined);
  const assignments: DirectSignalAssignment[] = [];
  const statements = executableSource(source);
  for (const match of statements.matchAll(/(?<![\w.])([A-Za-z_][A-Za-z0-9_]*)\s*:=\s*([A-Za-z_][A-Za-z0-9_]*)\s*;/g)) {
    const output = key(match[1]), input = key(match[2]);
    if (output && input) assignments.push({ input, output });
  }
  return assignments;
}

const POSE_FIELDS = ['X', 'Y', 'Z', 'A', 'B', 'C', 'Valid'] as const;
interface PoseSource { node: Object3D; Source: Object3D | null; Active: boolean }

export function workObjectChainUnsupported(path: RVIKPath, registry: NodeRegistry, store: SignalStore): boolean {
  const channels = new Map<Object3D, Map<string, Set<string>>>();
  forEachSlotClaim((_claim, id) => {
    const channel = channelForSlot(id), [, nodePath, type, field] = id.split('\u0000');
    if (!channel || !/^(IKPath|PoseSignals)(?:_\d+)?$/.test(type)) return;
    const node = registry.getNode(nodePath);
    if (!node) return;
    const fields = channels.get(node) ?? new Map<string, Set<string>>();
    const names = fields.get(`${type.replace(/_\d+$/, '')}.${field}`) ?? new Set<string>();
    names.add(channel); fields.set(`${type.replace(/_\d+$/, '')}.${field}`, names); channels.set(node, fields);
  });
  const names = (node: Object3D, type: string, field: string, value: unknown): string[] => {
    const found = new Set(channels.get(node)?.get(`${type}.${field}`));
    const ref: unknown = node.userData.realvirtual?.[type]?.[field];
    const options = storedReadOptions(node, type, field, ref)
      ?? (hasCarriedRootComponent(node, type) ? { scope: node } : undefined);
    const signal = isComponentReference(ref) ? registry.storedNode(options?.scope ? null : node, ref, options) : null;
    const address = signal ? registry.getPathForNode(signal) : typeof value === 'string' ? value : null;
    const name = address ? store.exactNameForPath(address) : undefined;
    if (name) found.add(name);
    return [...found];
  };
  const moved = new Set<Object3D>();
  const paths = registry.getAll<RVIKPath>('IKPath').map(entry => entry.instance);
  if (!paths.includes(path)) paths.push(path);
  for (const candidate of paths) if (candidate.workObjectBound && candidate.robot) {
    candidate.robot.getAxisDrives().forEach(drive => moved.add(drive.node));
    const rail = externalAxisOf(candidate.robot); if (rail) moved.add(rail.drive.node);
  }
  const sources = registry.getAll<PoseSource>('PoseSignals').flatMap(({ instance }) => {
    if (!instance.Active || !instance.Source && instance.node.userData.realvirtual?.PoseSignals?.Source != null) return [];
    return [{ node: instance.Source ?? instance.node,
      signals: POSE_FIELDS.flatMap(field => names(instance.node, 'PoseSignals', field, undefined)) }];
  });
  const runtime = getPlcRuntime();
  const programs = runtime ? runtime.programs().map(info => runtime.program(info.path)) : [getPlcControl()];
  const assignments = programs.flatMap((program, index) => program?.deployedSource && program.varMeta
    ? deployedDirectAssignments(program.deployedSource, program.varMeta, String(index)) : []);
  return analyzeWorkObjectChain({ inputs: POSE_FIELDS.flatMap(field =>
    names(path.node, 'IKPath', `WorkObject${field}`, path[`WorkObject${field}`])), sources, movedByCoupledPaths: moved, assignments,
    parentOf(node) { const transform = toolTransformOf(node); return transform ? transform.parent : node.parent; } });
}
