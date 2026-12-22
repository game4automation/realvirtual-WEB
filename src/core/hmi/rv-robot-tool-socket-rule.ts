// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { FieldWriteContext } from '../engine/rv-component-registry';
import type { registerFieldCandidateCheck as CandidateRegistrar } from '../engine/rv-field-candidate-checks';
import { carriedRootKeysOf } from '../engine/rv-carried-root-keys';
import { activeTcpShapeRefusal } from '../engine/rv-placement-sockets';
import { RV_ORIG_NAME_KEY } from '../engine/rv-authored-keys';
import { parseSnapName } from '../connect/snap-name-parser';
import { isReleased } from '../rv-release-gate';
import { robotToolTcpProvider } from '../engine/rv-robot-tool-tcp-port';
import type { RVRobotIK } from '../engine/rv-robot-ik';

export const TOOL_SOCKET_OWN_DOCUMENT = 'tool-socket-own-document: Edit RobotIK.ToolSocket in the robot’s own document.';

export function toolSocketPlaced({ registry, node }: FieldWriteContext): boolean {
  return !!registry.docOccurrenceOf(node) || carriedRootKeysOf(node).some(key => key.replace(/_\d+$/, '') === 'RobotIK');
}

/** A declaration belongs to the robot file, including an explicit clear or reset. */
export function toolSocketRefusal(value: unknown, context?: FieldWriteContext): string | undefined {
  if (!context) return 'tool-socket-context-unavailable: The robot document is unavailable.';
  if (toolSocketPlaced(context)) return TOOL_SOCKET_OWN_DOCUMENT;
  if (value == null) return;
  const ref = value as { address?: unknown; type?: unknown; componentType?: unknown };
  if (typeof value !== 'object' || Array.isArray(value) || ref.type !== 'ComponentReference' || ref.componentType !== 'AssetSocket' || typeof ref.address !== 'string')
    return 'tool-socket-address-required: ToolSocket requires a same-file ComponentReference to AssetSocket, never a path.';
  if (!/^#[^/#]+$/.test(ref.address)) return 'tool-socket-same-file: ToolSocket must address the robot’s own file.';
  const target = context.registry.resolveAddressIn(context.node, ref.address);
  if (!target) return 'tool-socket-unresolved: The ToolSocket address does not resolve.';
  if (context.registry.docOccurrenceOf(target) !== context.registry.docOccurrenceOf(context.node))
    return 'tool-socket-same-file: ToolSocket must address the robot’s own file.';
  const socket = target.userData.realvirtual?.AssetSocket;
  if (!socket || typeof socket !== 'object' || Array.isArray(socket)) return 'tool-socket-target-required: ToolSocket must target a node with AssetSocket.';
}

// Owner and value shape: one rule, next to socketToolOwnership so the op-level placement
// guard reaches it without this module (embed graph, fix-3 #6).
export { activeTcpShapeRefusal };

/** The write rule: shape and owner, then the stored address must resolve now (node-identity 4). */
export function activeTcpRefusal(value: unknown, context?: FieldWriteContext, suppliesTool = false): string | undefined {
  const shape = activeTcpShapeRefusal(value, context, suppliesTool);
  if (shape || value == null || !context) return shape;
  const { node, registry } = context;
  const ref = value as { address: string };
  const read = registry.resolveRefInOccurrence('', ref as { address: string }, node);
  if (read.status !== 'resolved' || !read.node.userData.realvirtual?.ToolTcp
      || registry.docOccurrenceOf(read.node) !== registry.contentOccurrenceOf(node))
    return 'tool-tcp-selection-unresolved: Select a TCP in the socket content.';
  const original = read.node.userData[RV_ORIG_NAME_KEY];
  if (parseSnapName(typeof original === 'string' ? original : read.node.name)?.typeId !== 'robottcp')
    return 'tool-tcp-not-on-snap: Select a robottcp snap.';
}

/**
 * fix-2 #8: one candidate rule. With the provider installed, the TCPs a socket offers are
 * the `availableTcps` of the robot that mounts it (derivation in one place, the Private
 * provider). Null without the port or without a mounting robot: the write rule decides.
 */
export function activeTcpCandidates(context: FieldWriteContext | undefined): ReadonlySet<string> | null {
  const provider = isReleased('robot.namedTcps') ? robotToolTcpProvider() : null;
  if (!context || !provider?.active) return null;
  const { registry, node } = context;
  const socket = registry.getAddressForNode(node);
  if (!socket) return null;
  for (const { instance } of registry.getAll<RVRobotIK>('RobotIK')) {
    const active = provider.active(instance.node, registry);
    if (active.toolAddress === socket)
      return new Set(active.availableTcps.flatMap(candidate => candidate.address ? [candidate.address] : []));
  }
  return null;
}

function overrideTarget(context: FieldWriteContext | undefined, address: string): FieldWriteContext | undefined {
  if (!context) return;
  const { registry, node } = context;
  const occurrence = registry.contentOccurrenceOf(node);
  if (!occurrence) return;
  const read = registry.resolveRefInOccurrence(occurrence, { address }, node);
  if (read.status === 'resolved') return { registry, node: read.node };
}

/** Stored reference values compare by their fields; key order is irrelevant. */
function sameStoredValue(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object' || Array.isArray(a) || Array.isArray(b)) return false;
  const left = a as Record<string, unknown>, right = b as Record<string, unknown>;
  const keys = Object.keys(left);
  return keys.length === Object.keys(right).length && keys.every(key => Object.hasOwn(right, key) && left[key] === right[key]);
}

type OverrideBag = Record<string, Record<string, Record<string, unknown>> | undefined>;

/**
 * Inspect component patches only; arbitrary component payloads are not override bags.
 * `previous` is the stored bag before the write: only a new or changed ActiveTcp is
 * checked. An unchanged choice (resolved or not) stays verbatim, and a null clear is
 * never refused for a missing context or resolution (node-identity 4/14).
 */
export function toolSocketOverrideRefusal(changes: Record<string, unknown>, context?: FieldWriteContext,
  previous?: Readonly<Record<string, unknown>>): string | undefined {
  const bag = changes.byAddress;
  if (!bag || typeof bag !== 'object') return;
  const before = (previous?.byAddress && typeof previous.byAddress === 'object' ? previous.byAddress : {}) as OverrideBag;
  for (const [address, patch] of Object.entries(bag)) {
    if (!patch || typeof patch !== 'object') continue;
    const old = before[address];
    for (const [type, data] of Object.entries(patch)) {
      if (!data || typeof data !== 'object') continue;
      const base = type.replace(/_\d+$/, '');
      if (base === 'RobotIK' && Object.hasOwn(data, 'ToolSocket')) return TOOL_SOCKET_OWN_DOCUMENT;
      if (isReleased('robot.namedTcps') && base === 'AssetSocket' && Object.hasOwn(data, 'ActiveTcp')) {
        const value = (data as Record<string, unknown>).ActiveTcp;
        const stored = old?.[type];
        if (stored && Object.hasOwn(stored, 'ActiveTcp') && sameStoredValue(stored.ActiveTcp, value)) continue;
        const target = overrideTarget(context, address);
        if (!target && value == null) continue;
        const ref = (patch as { AssetReference?: { assetId?: unknown; path?: unknown } }).AssetReference;
        const reason = activeTcpRefusal(value, target, !!(ref?.assetId || ref?.path));
        if (reason) return reason;
      }
      if (base === 'AssetOverrides') {
        const reason = toolSocketOverrideRefusal(data as Record<string, unknown>,
          isReleased('robot.namedTcps') ? overrideTarget(context, address) : undefined, old?.[type]);
        if (reason) return reason;
      }
    }
  }
}

// plan-2461: an IKTarget tool change point is a stop of its own, never a grip action.
// Registered by command admission and the robot-tool-change feature, not by the eager
// IKTarget component module, so the candidate-check composer stays off startup.
let toolChangeInstalled = false;
export function registerToolChangeWriteRules(registerFieldCandidateCheck: typeof CandidateRegistrar): void {
  if (toolChangeInstalled) return;
  toolChangeInstalled = true;
  registerFieldCandidateCheck('IKTarget', (data): Record<string, string> => data.ToolChange != null && data.ToolChange !== 'None'
    && (data.Pick === true || data.Place === true || data.PickAndPlace === true)
    ? { ToolChange: 'Tool change cannot be combined with Pick, Place or PickAndPlace.' } : {}, { before: true });
}

// Command/editor admission owns this rule in Community too. The precheck keeps
// its refusal priority without importing the placement/load admission graph.
let installed = false;
export function registerToolSocketWriteRules(registerFieldCandidateCheck: typeof CandidateRegistrar): void {
  if (!isReleased('robot.toolSocket')) return;
  if (installed) return;
  installed = true;
  registerFieldCandidateCheck('RobotIK', (_data, changes, _address, context): Record<string, string> => {
    if (!Object.hasOwn(changes, 'ToolSocket')) return {};
    const reason = toolSocketRefusal(changes.ToolSocket, context);
    return reason ? { ToolSocket: reason } : {};
  }, { before: true });
  registerFieldCandidateCheck('AssetSocket', (data, changes, _address, context): Record<string, string> => {
    if (!isReleased('robot.namedTcps') || !Object.hasOwn(changes, 'ActiveTcp')) return {};
    if (Object.hasOwn(data, 'ActiveTcp') && sameStoredValue(data.ActiveTcp, changes.ActiveTcp)) return {};
    const reason = activeTcpRefusal(changes.ActiveTcp, context);
    return reason ? { ActiveTcp: reason } : {};
  }, { before: true });
  registerFieldCandidateCheck('AssetOverrides', (data, changes, _address, context): Record<string, string> => {
    const reason = toolSocketOverrideRefusal(changes, context, data);
    return reason ? { byAddress: reason } : {};
  }, { before: true });
}
