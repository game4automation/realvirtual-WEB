// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { useEffect, useState, useSyncExternalStore } from 'react';
import { commandRegistry } from './rv-command-registry';
import { Button, Typography } from '@mui/material';
import type { Object3D } from 'three';
import { socketAccepts } from '../engine/rv-asset-socket';
import type { RVRobotIK } from '../engine/rv-robot-ik';
import { identityIdOf } from '../engine/rv-decode-identity';
import { getFieldDescriptor, type FieldWriteContext } from '../engine/rv-component-registry';
import { getActiveAssetContext, getActiveAssetVersion, subscribeActiveAsset } from '../editor/active-asset-store';
import { FieldRow } from './rv-field-row';
import type { FieldRendererProps } from './rv-field-renderer-types';
import { LazyReferencePickerRow } from './LazyReferencePickerRow';
import { authoredAssetRelativePath, listReferenceCandidates } from './rv-reference-field';
import { robotToolTcpProvider } from '../engine/rv-robot-tool-tcp-port';
import { isReleased } from '../rv-release-gate';
import { activeTcpCandidates, activeTcpRefusal, activeTcpShapeRefusal, toolSocketPlaced, toolSocketRefusal } from './rv-robot-tool-socket-rule';
import { storedReadOptions } from '../engine/rv-carried-root-keys';
import { storedReferenceValue } from '../engine/rv-node-path-rewrite.mjs';
import { FS, INK_LOW } from './shared-sx';

const SOCKET_TARGET = { kind: 'component', componentType: 'AssetSocket' } as const;

function sameFileTarget({ registry, node }: FieldWriteContext, target: Object3D): boolean {
  return registry.docOccurrenceOf(target) === registry.docOccurrenceOf(node) && !!identityIdOf(target);
}

/** A compatible socket may also be a storage seat. Only the author chooses the flange. */
export function compatibleToolSockets(context: FieldWriteContext, root: Object3D | null | undefined) {
  return listReferenceCandidates(cb => context.registry.forEachNode((p, n) => {
    if (n.userData?.realvirtual?.AssetSocket) cb(p, n);
  }), SOCKET_TARGET, root, context.node,
    target => socketAccepts(target).includes('robotflange') && sameFileTarget(context, target))
    .filter(candidate => !candidate.ambiguous);
}

/** Standard picker, with file-local candidates and address-only commits. */
export function RobotToolSocketField({ viewer, nodePath, value, onEdit, signalStore }: FieldRendererProps) {
  useSyncExternalStore(subscribeActiveAsset, getActiveAssetVersion);
  const registry = viewer?.registry, node = registry?.getNode(nodePath);
  const context = registry && node ? { registry, node } : undefined;
  const disabled = !onEdit || !context || getActiveAssetContext()?.viewer !== viewer || toolSocketPlaced(context);
  const options = node ? storedReadOptions(node, 'RobotIK', 'ToolSocket', value) : undefined;
  const stored = storedReferenceValue(value);
  const read = registry && node && stored && typeof stored === 'object' && 'address' in stored
    && typeof stored.address === 'string' && stored.address.startsWith('#') && stored.address.length > 1
    ? registry.readStoredRef(options?.scope ? null : node, stored, options) : null;
  const socket = read?.status === 'resolved' ? read.node.userData?.realvirtual?.AssetSocket : null;
  const resolved = socket !== null && typeof socket === 'object' && !Array.isArray(socket);
  let status = value == null ? 'Empty' : resolved ? 'Set' : 'Unresolved: tool-socket-unresolved';
  if (value == null && !disabled && context) {
    const candidates = compatibleToolSockets(context, viewer?.currentModelRoot);
    if (candidates.length === 1) status = `Empty · 1 compatible socket in this asset: ${candidates[0].label}`;
    else if (candidates.length > 1) status = `Empty · ${candidates.length} compatible sockets in this asset`;
  }
  return <>
    {disabled ? <FieldRow fieldName="ToolSocket" componentType="RobotIK" value={value}
      viewer={viewer} nodePath={nodePath} signalStore={signalStore} status="consumed" isOverridden={false}
      descriptor={{ type: 'componentRef', ...getFieldDescriptor('RobotIK', 'ToolSocket'), readonly: true }}
      onEdit={() => {}} onReset={() => {}} /> : <LazyReferencePickerRow fieldName="ToolSocket" componentType="RobotIK" value={value} target={SOCKET_TARGET}
      viewer={viewer} nodePath={nodePath} disabled={disabled} emptyLabel="Empty"
      candidateFilter={target => !!context && sameFileTarget(context, target)}
      referenceForCandidate={candidate => {
        let address: string | undefined;
        registry?.forEachNode((_path, target) => {
          if (authoredAssetRelativePath(target, viewer?.currentModelRoot) === candidate.path
            && context && sameFileTarget(context, target)) address = `#${identityIdOf(target)}`;
        });
        return { type: 'ComponentReference', componentType: 'AssetSocket', address };
      }}
      onEdit={next => {
        const reason = disabled ? 'Field is read-only' : toolSocketRefusal(next, context);
        return reason ? { ok: false, reason } : onEdit?.(next);
      }} />}
    <Typography role="status" sx={{ fontSize: FS.micro, color: INK_LOW }}>
      {status}
    </Typography>
    <ActiveTcpReadout viewer={viewer} nodePath={nodePath} />
  </>;
}

export function ToolTcpField({ viewer, nodePath, value, fieldName, onEdit, signalStore, ruleCheck }: FieldRendererProps) {
  const descriptor = getFieldDescriptor('ToolTcp', fieldName)!;
  const registry = viewer?.registry, node = registry?.getNode(nodePath);
  const readonly = !onEdit || !node || !!registry?.docOccurrenceOf(node);
  const validate = (next: unknown): string | null => {
    if (fieldName !== 'Name' || !node || !registry) return null;
    if (typeof next !== 'string') return 'Enter a TCP name.';
    let error: string | null = null;
    registry.forEachNode((_path, other) => {
      const marker = other.userData.realvirtual?.ToolTcp;
      if (!marker || other === node || registry.docOccurrenceOf(other) !== registry.docOccurrenceOf(node)) return;
      if (!next.trim()) error = 'Name each TCP in a tool with several tips.';
      else if (marker.Name === next) error = 'TCP names must be unique within the tool.';
    });
    return error;
  };
  return <FieldRow fieldName={fieldName} componentType="ToolTcp" value={value ?? descriptor.default}
    viewer={viewer} nodePath={nodePath} signalStore={signalStore} status="consumed" isOverridden={false}
    descriptor={{ ...descriptor, readonly }} validate={validate} ruleCheck={ruleCheck}
    onEdit={next => {
      const reason = validate(next);
      return reason ? { ok: false, reason } : onEdit?.(next);
    }} onReset={() => onEdit?.(descriptor.default)} />;
}

const TCP_TARGET = { kind: 'component', componentType: 'ToolTcp' } as const;

export function ActiveTcpField({ viewer, nodePath, value, onEdit, signalStore }: FieldRendererProps) {
  useSyncExternalStore(subscribeActiveAsset, getActiveAssetVersion);
  const registry = viewer?.registry, node = registry?.getNode(nodePath);
  const context = registry && node ? { node, registry } : undefined;
  const refusal = activeTcpRefusal(null, context);
  const disabled = !context || !onEdit || !!refusal || getActiveAssetContext()?.viewer !== viewer;
  const reference = (address: string | null) => ({ type: 'ComponentReference', componentType: 'ToolTcp', address } as const);
  const problem = value == null ? null : activeTcpRefusal(value, context);
  const offered = disabled ? null : activeTcpCandidates(context);
  const selectable = (address: string | null) => !!address && (offered
    ? offered.has(address) && !activeTcpShapeRefusal(reference(address), context)
    : !activeTcpRefusal(reference(address), context));
  return <>
    {disabled ? <FieldRow fieldName="ActiveTcp" componentType="AssetSocket" value={value}
      viewer={viewer} nodePath={nodePath} signalStore={signalStore} status="consumed" isOverridden={false}
      descriptor={{ type: 'componentRef', ...getFieldDescriptor('AssetSocket', 'ActiveTcp'), readonly: true }}
      onEdit={() => {}} onReset={() => {}} /> :
      <LazyReferencePickerRow fieldName="ActiveTcp" componentType="AssetSocket" value={value} target={TCP_TARGET}
        viewer={viewer} nodePath={nodePath} disabled={disabled} emptyLabel="Use tool default"
        candidateFilter={target => selectable(registry!.getAddressForNode(target))}
        referenceForCandidate={candidate => {
          const matches: string[] = [];
          registry?.forEachNode((_path, target) => {
            if (authoredAssetRelativePath(target, viewer?.currentModelRoot) !== candidate.path) return;
            const key = registry.getAddressForNode(target);
            if (key && selectable(key)) matches.push(key);
          });
          return reference(matches.length === 1 ? matches[0] : null);
        }}
        onEdit={next => {
          const reason = activeTcpRefusal(next, context);
          return reason ? { ok: false, reason } : onEdit?.(next);
        }} />}
    {(refusal || problem) && <Typography role="status" sx={{ fontSize: FS.micro, color: INK_LOW }}>
      {refusal ?? problem}
    </Typography>}
  </>;
}

/** The runtime button's tooltip IS the provider's refusal (code + cause), the same
 *  string `ik.robot.selectTcp` returns from enabled() (commands-mcp 1, plan-2807 F7). */
export function tcpChoiceRefusal(provider: NonNullable<ReturnType<typeof robotToolTcpProvider>>,
  robot: Object3D, registry: FieldWriteContext['registry'], address: string): string | null {
  return provider.canSelectTcp ? provider.canSelectTcp(robot, registry, address) : 'tcp-no-tool';
}

/** Read the effective component source; no provider means the authored/flange baseline. */
function ActiveTcpReadout({ viewer, nodePath }: Pick<FieldRendererProps, 'viewer' | 'nodePath'>) {
  const [choices, setChoices] = useState<{ address: string; label: string; reason: string | null; selected: boolean }[]>([]);
  const refresh = () => {
    const registry = viewer?.registry, node = registry?.getNode(nodePath);
    const provider = isReleased('robot.namedTcps') && robotToolTcpProvider();
    const active = provider && node && registry ? provider.active?.(node, registry) : null;
    const next = provider && node && registry && active ? active.availableTcps.flatMap(({ address, name, node: tcp }) => {
      if (!address) return [];
      const unique = name && active.availableTcps.filter(c => c.name === name).length === 1;
      const reason = tcpChoiceRefusal(provider, node, registry, address);
      return [{ address, label: unique ? name : address, reason, selected: tcp === active.node }];
    }) : [];
    setChoices(previous => previous.length === next.length && previous.every((item, i) =>
      item.address === next[i].address && item.label === next[i].label && item.reason === next[i].reason
      && item.selected === next[i].selected) ? previous : next);
    setSource(read());
  };
  const read = () => {
    const node = viewer?.registry?.getNode(nodePath);
    const robot = node && viewer?.registry?.componentOn<RVRobotIK>(node, 'RobotIK');
    if (node && viewer?.registry && isReleased('robot.namedTcps')) {
      const active = robotToolTcpProvider()?.active?.(node, viewer.registry);
      if (active) {
        const label = active.name || (active.node && viewer.registry.getAddressForNode(active.node)) || active.selection;
        return [label, active.changePending ? 'Change pending' : null, ...active.findings].filter(Boolean).join(' / ');
      }
    }
    return robot?.hasToolTcp() ? 'tool' : robot?.getTcpNode() ? 'authored' : 'flange';
  };
  const [source, setSource] = useState(read);
  useEffect(() => {
    refresh();
    const timer = setInterval(refresh, 200);
    return () => clearInterval(timer);
  }, [viewer, nodePath]);
  return <Typography component="div" role="status" sx={{ fontSize: FS.micro, color: INK_LOW }}>
    Active TCP: {source}
    {viewer && choices.map(({ address, label, reason, selected }) =>
      <span key={address} title={reason ?? address}>
        <Button size="small" disabled={!!reason} aria-pressed={selected} sx={{ overflowWrap: 'anywhere', maxWidth: '100%' }}
          onClick={() => { void commandRegistry.execute('ik.robot.selectTcp', { path: nodePath, tcp: address },
            { origin: 'ui', viewer }).then(refresh); }}>{label}</Button>
      </span>)}
  </Typography>;
}
