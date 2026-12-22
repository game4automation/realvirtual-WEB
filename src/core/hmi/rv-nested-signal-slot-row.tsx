// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * rv-nested-signal-slot-row.tsx — authored nested signal slot (plan-2688).
 *
 * Loaded lazily from the struct-list renderer (`lazy(() => import(...))`) so the
 * reference / live-writer / search-overlay imports stay out of the eager startup
 * graph. The shared row itself (SignalSlotRow, SlotRow, ...) stays in
 * `rv-signal-slot-row.tsx`.
 */

import { useState, useSyncExternalStore } from 'react';
import type { RVViewer } from '../rv-viewer';
import { SignalSlotRow, linkDirToSignalDir, type PickerSignal, type SlotRow } from './rv-signal-slot-row';
import type { SignalDragPayload } from './signal-drag-store';
import { dropRejectText, slotRejectReason, type DropRejectReason } from '../../plugins/signal-bind/drop-accept';
import { SignalSearchOverlay, type SignalSearchItem } from './SignalSearchOverlay';
import { listReferenceCandidates, makeComponentReference, type ReferenceCandidate } from './rv-reference-field';
import { exactInputNode } from '../engine/rv-reference-live-writer';
import { fieldReferenceContext } from '../engine/rv-reference-context';
import { storedReferenceLabel, storedReferenceValue } from '../engine/rv-node-path-rewrite.mjs';
import { describeChannelAuthority, isSignalLiveControlled, makeSignalChannelId } from '../engine/rv-slot-authority';
import { subscribeTick } from '../../hooks/shared-ui-ticker';

/** Additional gate for authored reference slots (including nested list paths).
 * They store a model-node reference, so a CONNECT-only signal has no target.
 * The caller resolves the name exactly; missing/ambiguous targets stay unwritten.
 * Lives here (not in the eager signal-drop-target) because only this lazy row uses it. */
export function referenceSignalRejectReason(
  payload: Pick<SignalDragPayload, 'name' | 'origin'>,
  hasReference: (name: string) => boolean,
): DropRejectReason | null {
  return payload.origin === 'internal' && hasReference(payload.name) ? null
    : { kind: 'unavailable', detail: 'Choose an addressable model signal for this reference' };
}

/** Authored nested slot adapter. Picks and drops yield a reference INPUT;
 * the containing editor addresses it and commits the whole list once. No
 * SignalMapping is persisted and no top-level binding-manager write occurs. */
export function NestedSignalSlotRow({
  value, signalType, slot, label, listFieldName, componentType, nodePath, viewer, readOnly, onEdit,
}: {
  value: unknown;
  signalType: string;
  slot: string;
  label: string;
  listFieldName: string;
  componentType: string;
  nodePath: string;
  viewer: RVViewer | null;
  readOnly?: boolean;
  /** Returns a visible refusal, or null after the supplied list commit. */
  onEdit: (reference: unknown) => string | null;
}) {
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  const [refusal, setRefusal] = useState<string | null>(null);
  const registry = viewer?.registry;
  const owner = registry?.getNode(nodePath);
  const store = viewer?.signalStore;
  const type = signalType.includes('Bool') ? 'bool' : signalType.includes('Int') ? 'int'
    : signalType.includes('Text') ? 'text' : 'float';
  const direction = signalType.startsWith('PLCOutput') ? 'plcOutput' : 'plcInput';

  const resolvedName = (): string | undefined => {
    const stored = storedReferenceValue(value);
    if (!registry || !owner || stored === null) return undefined;
    const context = fieldReferenceContext(owner, componentType, listFieldName);
    const result = registry.readStoredRef(owner, stored, context ? { context } : undefined);
    const path = result.status === 'resolved' ? registry.getPathForNode(result.node) : null;
    return path ? store?.exactNameForPath(path) : undefined;
  };
  // Authority/renames can change without a value edge. Poll on the shared UI
  // ticker and re-render only when the resolved signal's display state changes.
  useSyncExternalStore(subscribeTick, () => {
    const name = resolvedName();
    return name ? JSON.stringify([
      name, store?.isForced(name), isSignalLiveControlled(name),
      describeChannelAuthority(makeSignalChannelId(name)),
      viewer?.signalBindingManager?.getConnectSourceForTarget(name),
      viewer?.signalBindingManager?.getConnectLivenessForTarget(name),
    ]) : '';
  });
  const name = resolvedName();
  const forced = !!name && !!store?.isForced(name);
  const live = !!name && isSignalLiveControlled(name);
  const channel = name ? describeChannelAuthority(makeSignalChannelId(name)) : null;
  const row: SlotRow = {
    kind: 'mapped-signal', componentPath: nodePath, componentType, slot, label, type, direction,
    targetName: name,
    // Display projection only. The stored value remains a ComponentReference.
    mapping: value == null ? undefined : {
      slot, signal: name ?? storedReferenceLabel(value) ?? 'Unresolved reference',
      sourceKind: 'internal', direction, enabled: true,
    },
    authority: forced ? 'forced' : live ? 'bound' : channel?.authority === 'bound' ? 'bound' : 'component',
    remoteOwned: channel?.remoteOwned,
    liveness: name ? viewer?.signalBindingManager?.getConnectLivenessForTarget(name)
      ?? (live ? 'live' : undefined) : undefined,
    chainSource: name ? viewer?.signalBindingManager?.getConnectSourceForTarget(name) : undefined,
    issue: refusal ?? (value != null && !name ? 'The signal reference is not resolved.' : undefined),
  };

  const collect = (): Array<{ reference: ReferenceCandidate; signal: SignalSearchItem }> => {
    if (!registry || !owner || !store) return [];
    const root = viewer?.currentModelRoot;
    // Let the shared slot rule select model types, including Int -> Float.
    const signalTypes = [...new Set([...store.getAll().keys()].map(name => store.getType(name) ?? ''))]
      .filter(plcType => slotRejectReason({ type, direction }, {
        plcType, origin: 'internal',
        direction: plcType.startsWith('PLCOutput') ? 'output' : plcType.startsWith('PLCInput') ? 'input' : 'unknown',
      }) === null);
    return listReferenceCandidates(cb => registry.forEachNode(cb),
      { kind: 'signal', signalTypes }, root, owner).flatMap(reference => {
      if (reference.ambiguous) return [];
      const target = exactInputNode(registry, reference.path, root);
      const path = target && registry.getPathForNode(target);
      const name = path ? store.exactNameForPath(path) : undefined;
      if (!name) return [];
      return [{ reference, signal: {
        name, direction: linkDirToSignalDir(direction), plcType: reference.componentType, origin: 'internal' as const,
      } }];
    });
  };
  // Resolve the catalog at most once per render/drag payload evaluation, not
  // on every pointermove or for every option in the shared picker.
  let referenceCandidates: ReturnType<typeof collect> | undefined;
  const candidateFor = (signalName: string) => {
    const matches = (referenceCandidates ??= collect()).filter(candidate => candidate.signal.name === signalName);
    return matches.length === 1 ? matches[0] : undefined;
  };
  const rejectReference = (payload: Pick<SignalDragPayload, 'name' | 'origin'>) =>
    referenceSignalRejectReason(payload, signalName => !!candidateFor(signalName));
  // Picker/search candidates come exclusively from the internal model catalog.
  // Drops still validate the origin on their actual drag payload above.
  const rejectReferenceName = (name: string) => rejectReference({ name, origin: 'internal' });
  const pick = (source: PickerSignal): void => {
    if (readOnly) return;
    // Recheck the live scene at the write boundary, even if the drag/picker's
    // candidate snapshot predates a placement removal or signal rename.
    referenceCandidates = collect();
    const reason = slotRejectReason({ type, direction }, {
      ...source, plcType: source.dataType,
    }) ?? rejectReferenceName(source.name);
    if (reason) { setRefusal(dropRejectText(reason)); return; }
    const candidate = candidateFor(source.name);
    if (candidate) setRefusal(onEdit(makeComponentReference(candidate.reference)));
  };
  const candidates = anchor ? (referenceCandidates ??= collect()) : [];
  return <>
    <SignalSlotRow row={row} viewer={viewer ?? undefined} readOnly={readOnly}
      disabledReason={!registry || !owner || !store ? 'The signal target is unavailable' : undefined}
      rejectSignal={rejectReference}
      onOpenPicker={(_row, element) => { setRefusal(null); setAnchor(element); }}
      onUnbind={() => { if (!readOnly) setRefusal(onEdit(null)); }}
      onDropSignal={(_row, signal) => pick(signal)} />
    <SignalSearchOverlay open={!!anchor && !readOnly} anchorEl={anchor} onClose={() => setAnchor(null)}
      signals={candidates.map(candidate => candidate.signal)} viewer={viewer ?? undefined}
      title={`Link ${label}`}
      getRejectReason={signal => slotRejectReason({ type, direction }, signal) ?? rejectReferenceName(signal.name)}
      onPick={(_name, signal) => {
        if (signal) pick({ ...signal, dataType: signal.plcType });
        setAnchor(null);
      }} />
  </>;
}
