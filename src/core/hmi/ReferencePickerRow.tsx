// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import { lazy, Suspense, useEffect, useId, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { Box, Button, IconButton, Tooltip, Typography } from '@mui/material';
import { ArrowUpward, ArrowDownward, Search } from '@mui/icons-material';
import type { Object3D } from 'three';
import type { RVViewer } from '../rv-viewer';
import { storedReadOptions } from '../engine/rv-carried-root-keys';
import { storedReferenceValue } from '../engine/rv-node-path-rewrite.mjs';
import { RV_PLACEMENT_DISABLED_KEY } from '../engine/rv-authored-keys';
import { normalizeRefTypes } from '../engine/rv-ref-types';
import { resolveIKPathTarget } from '../engine/rv-ik-path-target';
import { addressedForStoringDocument, reportReferenceNotAddressed } from '../engine/rv-reference-live-writer';
import { getActiveEditTarget, getActivePersistenceTarget, subscribeEditTarget, getEditTargetVersion } from './rv-edit-target';
import { InspectorRow } from './rv-inspector-row';
import { AddActionButton } from './rv-add-action-button';
import { ReferenceChip, type ReferenceChipState } from './reference-chip';
import { navigateToRef } from './rv-reference-display';
import { referenceEditRefusal } from './rv-reference-edit-result';
import { getViewLockPolicy, subscribeViewLockPolicy } from '../rv-view-lock-policy';
import { DROP_TARGET_SX } from './drop-target-registry';
import { parseNodeAddress } from '../engine/rv-node-id';
import { getNodeLinkDragPayload, subscribeNodeLinkDropTransitions, useNodeLinkDropTarget, type NodeLinkDragPayload } from './node-link-drag-store';
import { ambiguousReason, authoredAssetRelativePath, listReferenceCandidates, makeComponentReference, referenceCandidateForNode, referencePathOf,
  type ReferenceCandidate, type ReferenceTarget } from './rv-reference-field';
import { ACCENT, CHIP_BORDER, CHIP_RADIUS, ERROR, FS, ICON_SIZE, INK_LOW } from './shared-sx';

// Candidate highlighting belongs to reference fields; Connections only highlights on hover.
const REFERENCE_DROP_SX = {
  ...DROP_TARGET_SX,
  '&[data-rv-drop-state="candidate"]': DROP_TARGET_SX['&[data-rv-drop-state="valid"]'],
} as const;

const SearchPopover = lazy(() => import('./reference-search-popover').then(m => ({ default: m.ReferenceSearchPopover })));

export interface ReferencePickerRowProps {
  fieldName: string;
  /** Owning schema for whole-list edits in the document that stores an override. */
  componentType?: string;
  label?: ReactNode;
  /** Row-owned override/reset affordance; the picker still only commits through onEdit. */
  dot?: ReactNode;
  /** Refusal supplied by the owning inspector, including awaited document failures. */
  error?: string;
  value: unknown;
  target: ReferenceTarget;
  viewer: RVViewer | null;
  /** Path of the node carrying the reference — excluded from its own candidates. */
  nodePath: string;
  onEdit: (value: unknown) => unknown;
  /** Shared schema/field rules are checked before an authored reference commits. */
  validate?: (value: unknown) => string | null;
  /**
   * plan-522: the field holds a LIST of references — chips with a remove cross
   * plus an "Add" select over the same candidates. Only fields that declare it.
   */
  array?: boolean;
  /** Ordered reference arrays retain their exact stored order, with keyboard controls. */
  ordered?: boolean;
  /** Number only resolved component references, preserving missing entries. */
  numberResolved?: boolean;
  disabled?: boolean;
  /** Visible document/field refusal, also exposed to assistive technology. */
  disabledReason?: string;
  /** Shared section notice; keeps each disabled picker described without repeating its text. */
  disabledReasonId?: string;
  /** Meaning of an empty reference, when the component inherits a target. */
  emptyLabel?: string;
  candidateFilter?: (node: Object3D) => boolean;
  referenceForCandidate?: (candidate: ReferenceCandidate) => unknown;
}

/** The existing resolver's verdict is final; displaying it never writes. */
function readChip(viewer: RVViewer | null, owner: Object3D | null, value: unknown, componentType?: string, fieldName = '') {
  const registry = viewer?.registry, stored = storedReferenceValue(value);
  const label = referencePathOf(value);
  let node: Object3D | null = null, state: ReferenceChipState = 'missing';
  if (registry && owner && stored !== null && typeof registry.readStoredRef === 'function') {
    const options = storedReadOptions(owner, componentType, fieldName, value);
    const read = registry.readStoredRef(options?.scope ? null : owner, stored, options);
    const disabled = (target: Object3D) => {
      for (let at: Object3D | null = target; at; at = at.parent) {
        if (at.userData[RV_PLACEMENT_DISABLED_KEY] || at.userData.realvirtual?.AssetReference?.enabled === false) return true;
      }
      return false;
    };
    if (read.status === 'resolved') { node = read.node; state = disabled(node) ? 'disabled' : 'resolved'; }
    else if (read.status === 'pending') state = disabled(read.blocking) ? 'disabled' : 'pending';
    // Legacy trees have no file verdict. Only accept one EXACT authored path,
    // never a name, suffix, or best-effort match (node-identity 4).
    else if (read.status === 'legacy') {
      const matches = new Set<Object3D>();
      registry.forEachNode((path, candidate) => {
        if (path === read.path || authoredAssetRelativePath(candidate, viewer?.currentModelRoot) === read.path) matches.add(candidate);
      });
      if (matches.size === 1) { node = [...matches][0]; state = disabled(node) ? 'disabled' : 'resolved'; }
    }
  }
  const path = node && registry ? registry.getPathForNode(node) ?? label : label;
  const name = (node && authoredAssetRelativePath(node, viewer?.currentModelRoot)?.split('/').pop())
    || node?.name || label.split('/').pop() || '(invalid reference)';
  const planner = viewer?.getPlugin?.('layout-planner') as { findPlacedAncestor?(node: Object3D): { root: Object3D } | null } | undefined;
  const placed = node ? planner?.findPlacedAncestor?.(node) : null;
  const breadcrumb = placed && node !== placed.root
    // F7: only the placement's name - internal asset structure (_Generated, snap points) stays in the tooltip path.
    ? placed.root.name
    : undefined;
  const type = value && typeof value === 'object' && 'componentType' in value && typeof value.componentType === 'string'
    ? value.componentType.split('.').pop() ?? '' : '';
  return { node, state, path, name, breadcrumb, type };
}

export function ReferencePickerRow({ fieldName, componentType, value, target, viewer, nodePath, onEdit, validate,
  array, ordered, numberResolved, label, dot, error: fieldError, emptyLabel = '— none —', candidateFilter,
  referenceForCandidate = makeComponentReference, disabled = false, disabledReason, disabledReasonId }: ReferencePickerRowProps) {
  const version = useSyncExternalStore(subscribeEditTarget, getEditTargetVersion);
  const viewPolicy = useSyncExternalStore(subscribeViewLockPolicy, getViewLockPolicy);
  const root = viewer?.currentModelRoot ?? null, owner = viewer?.registry?.getNode(nodePath) ?? null;
  const editTarget = getActiveEditTarget();
  const documentKey = editTarget.documentKey;
  const openId = viewer?.documentOpenId;
  const targetKey = JSON.stringify(target);
  const valueKey = JSON.stringify(value);
  const scope = useMemo(() => ({}), [viewer, root, owner, documentKey, openId, version, nodePath, componentType, fieldName, targetKey, disabled]);
  const live = useRef(scope); live.current = scope;
  const latestValue = useRef(valueKey); latestValue.current = valueKey;
  useEffect(() => () => { if (live.current === scope) live.current = {}; }, [scope]);
  const [menu, setMenu] = useState<{ scope: object; value: string | undefined; anchor: HTMLElement; candidates: ReferenceCandidate[] } | null>(null);
  const liveMenu = useRef<object | null>(null);
  const closeMenu = () => { liveMenu.current = null; setMenu(null); };
  const [, refreshResolution] = useState(0);
  const [refusal, setRefusal] = useState<{ scope: object; message: string } | null>(null);
  const [pending, setPending] = useState<{ scope: object } | null>(null);
  // A ref closes the same-tick gap before React can disable the row controls.
  const pendingEdit = useRef<typeof pending>(null);
  const busy = pending?.scope === scope;
  const [announcement, setAnnouncement] = useState('');
  const focusAt = useRef<number | null>(null);
  const buttons = useRef<Array<HTMLButtonElement | null>>([]);
  const hover = useRef<ReturnType<typeof setTimeout> | null>(null);
  const highlighted = useRef(false);
  const clearHover = () => {
    if (hover.current !== null) clearTimeout(hover.current);
    hover.current = null;
    if (highlighted.current) viewer?.highlighter?.clear();
    highlighted.current = false;
  };
  useEffect(() => { clearHover(); return clearHover; }, [scope, valueKey]);
  useEffect(() => {
    if (menu && (menu.scope !== scope || menu.value !== valueKey)) closeMenu();
  }, [menu, scope, valueKey]);
  useEffect(() => {
    if (focusAt.current !== null) { buttons.current[focusAt.current]?.focus(); focusAt.current = null; }
  }, [valueKey]);
  useEffect(() => {
    if (!viewer) return;
    const refresh = () => { closeMenu(); clearHover(); refreshResolution(revision => revision + 1); };
    const offs: Array<() => void> = [];
    if (typeof viewer.on === 'function') for (const event of [
      'document-opened', 'model-loaded', 'model-cleared', 'placements-materialized',
      'placements-state-changed', 'layout-content-added', 'layout-content-removed',
      'component-reloaded', 'editor-structure-changed',
    ] as const) offs.push(viewer.on(event, refresh));
    if (viewer.selectionManager?.subscribe) offs.push(viewer.selectionManager.subscribe(refresh));
    return () => { liveMenu.current = null; offs.forEach(off => off()); };
  }, [viewer]);
  const errorId = useId();
  const error = fieldError ?? (refusal?.scope === scope ? refusal.message : null);
  const describedBy = [disabledReason ? disabledReasonId ?? `${errorId}-readonly` : '', error ? errorId : ''].filter(Boolean).join(' ') || undefined;
  const targetName = target.kind === 'component' ? normalizeRefTypes(target.componentType).join(' or ') : target.kind === 'node' ? 'node' : 'signal';
  const list = array ? Array.isArray(value) ? value : [] : value == null ? [] : [value];
  const collect = () => {
    const registry = viewer?.registry;
    if (!registry) return [];
    return listReferenceCandidates(cb => registry.forEachNode(cb), target, root, owner, candidateFilter);
  };
  const commit = async (next: unknown): Promise<boolean> => {
    if (disabled || live.current !== scope || pendingEdit.current?.scope === scope) return false;
    const operation = { scope };
    pendingEdit.current = operation; setPending(operation);
    const report = (message: string | null) => { if (live.current === scope) setRefusal(message ? { scope, message } : null); };
    try {
      const message = validate?.(next); report(message ?? null);
      if (message) return false;
      if (array && componentType && viewer?.registry && owner && getActivePersistenceTarget() !== 'asset') {
        const addressed = addressedForStoringDocument(viewer.registry, owner, componentType, fieldName, next, root);
        if (addressed.notRehomed.length) {
          report(reportReferenceNotAddressed({ nodePath, componentType, fieldName, written: addressed.notRehomed.map(ref => ref.address) }));
          return false;
        }
        next = addressed.value;
      }
      // Synchronous callbacks have already settled. Keep the lock across actual
      // async writes, without blocking the next action on a needless microtask.
      const edit = onEdit(next);
      const result = edit && typeof (edit as PromiseLike<unknown>).then === 'function' ? await edit : edit;
      const reason = referenceEditRefusal(result); report(reason);
      if (reason) return false;
      if (result && typeof result === 'object' && 'done' in result && result.done instanceof Promise) await result.done;
      return live.current === scope;
    } catch (error) { report(error instanceof Error ? error.message : String(error)); return false; }
    finally {
      if (pendingEdit.current === operation) {
        pendingEdit.current = null;
        setPending(current => current === operation ? null : current);
      }
    }
  };
  const pathOf = (ref: unknown) => {
    const chip = readChip(viewer, owner, ref, componentType, fieldName);
    return chip.node ? authoredAssetRelativePath(chip.node, root) ?? chip.path : referencePathOf(ref);
  };
  const open = (anchor: HTMLElement) => {
    if (disabled || pendingEdit.current?.scope === scope) return;
    const candidates = collect();
    const present = new Set(list.map(pathOf));
    const filtered = array ? candidates.filter(c => !present.has(c.path)) : candidates;
    if (!array && list.length && !filtered.some(c => c.path === pathOf(value))) {
      const chip = readChip(viewer, owner, value, componentType, fieldName);
      filtered.unshift({ path: pathOf(value), label: chip.name, componentType: chip.type,
        disabledReason: 'The stored target does not fit this field or is unavailable.' });
    }
    const opening = { scope, value: valueKey, anchor, candidates: filtered };
    liveMenu.current = opening; setMenu(opening);
  };
  const pick = (candidate: ReferenceCandidate, opening: NonNullable<typeof menu>) => {
    // Covers late lazy imports and queued clicks after selection/document/variant
    // changes, including a field that still has the same displayed spelling.
    if (disabled || pendingEdit.current?.scope === scope || liveMenu.current !== opening || live.current !== opening.scope || latestValue.current !== opening.value) return;
    const fresh = collect().find(c => c.path === candidate.path && c.componentType === candidate.componentType && !c.ambiguous);
    if (!fresh) return;
    commitCandidate(fresh);
  };
  const commitCandidate = (candidate: ReferenceCandidate) => {
    closeMenu(); clearHover();
    void commit(array ? [...list, referenceForCandidate(candidate)] : referenceForCandidate(candidate));
  };
  const dropCandidate = (payload: NodeLinkDragPayload) => {
    const refused = (reason: string) => ({ candidate: null, reason });
    if (payload.purpose !== 'reference') return refused('A reference drag is required');
    if (disabled) return refused(disabledReason ?? 'Field is read-only');
    if (viewPolicy.readOnlyInspector || getViewLockPolicy().readOnlyInspector) return refused(disabledReason ?? 'Field is read-only');
    if (!getActiveEditTarget().available) return refused(disabledReason ?? 'No editable document is available');
    if (live.current !== scope || getEditTargetVersion() !== version || viewer?.currentModelRoot !== root || viewer?.documentOpenId !== openId) return refused('Target belongs to another document');
    if (!payload.sourceNode || payload.editTarget !== getActiveEditTarget() || payload.editTarget !== editTarget
      || payload.editTargetVersion !== getEditTargetVersion() || payload.editTargetVersion !== version
      || payload.documentKey !== getActiveEditTarget().documentKey || payload.documentKey !== documentKey) return refused('Target belongs to another document');
    if (pendingEdit.current?.scope === scope) return refused('A field edit is pending');
    if (!viewer?.registry || !owner) return refused('Reference owner is unavailable');
    const node = payload.sourceNode;
    // Resolve from the live node identity, never from the payload's old path.
    const path = viewer.registry.getPathForNode(node);
    if (!path || viewer.registry.getNodeExact(path) !== node) return refused('Target belongs to another document');
    const address = viewer.registry.getAddressForNode(node);
    if (address) {
      const { nodeId, occurrence } = parseNodeAddress(address);
      if (viewer.registry.getNodeByAddress(nodeId, occurrence) !== node) return refused('Target belongs to another document');
    }
    if (node === owner) return refused('Own node');
    const result = referenceCandidateForNode(node, target, root, owner, candidateFilter);
    const candidate = result.candidate;
    if (!candidate) return result;
    if (candidate.ambiguous) return refused(ambiguousReason(candidate));
    if (array && list.some(ref => pathOf(ref) === candidate.path)) return refused('Reference is already in this list');
    return result;
  };
  const [dropHovered, setDropHovered] = useState(false);
  useEffect(() => subscribeNodeLinkDropTransitions(transition => {
    if (transition.phase === 'enter') setDropHovered(transition.targetId === errorId);
    else if (transition.phase === 'outcome' || transition.targetId === errorId) setDropHovered(false);
  }), [errorId]);
  const dropPayload = getNodeLinkDragPayload();
  const dropReason = dropHovered && dropPayload ? dropCandidate(dropPayload).reason : null;
  const dropRef = useNodeLinkDropTarget({
    purpose: 'reference',
    reject: payload => dropCandidate(payload).reason,
    describe: () => ({ targetId: errorId, accessibleLabel: `${fieldName}: ${targetName}` }),
    onDrop: payload => {
      const { candidate } = dropCandidate(payload);
      if (candidate) commitCandidate(candidate);
    },
  });
  const move = async (i: number, delta: number) => {
    const to = i + delta;
    if (disabled || pendingEdit.current?.scope === scope || !ordered || to < 0 || to >= list.length) return;
    const next = [...list]; [next[i], next[to]] = [next[to], next[i]];
    focusAt.current = to;
    if (await commit(next)) setAnnouncement(`Moved ${readChip(viewer, owner, list[i], componentType, fieldName).name} to position ${to + 1} of ${list.length}`);
    else focusAt.current = null;
  };
  let ordinal = 0;
  return <>
    <InspectorRow label={label ?? fieldName} dot={dot} labelTitle={`${fieldName} — choose the ${targetName} this field refers to`}>
      <Tooltip title={dropReason ?? ''} open={!!dropReason} placement="left" disableInteractive>
      <Box ref={dropRef} aria-busy={busy} onKeyDown={event => {
        if (menu && event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); closeMenu(); menu.anchor.focus(); }
      }} sx={{ display: 'flex', flexWrap: array ? 'wrap' : 'nowrap', gap: 0.5, width: '100%', minWidth: 0, alignItems: 'center', ...REFERENCE_DROP_SX }}>
        {list.map((ref, i) => {
          const chip = readChip(viewer, owner, ref, componentType, fieldName);
          const numbered = numberResolved ? viewer?.registry && owner && resolveIKPathTarget(viewer.registry, owner, ref) ? String(++ordinal) : '–' : i + 1;
          return <Box key={`${referencePathOf(ref)}:${i}`} sx={{ display: 'flex', alignItems: 'center', minWidth: 0, maxWidth: '100%' }}>
            <ReferenceChip {...chip} title={chip.path} ordinal={array ? numbered : undefined} describedBy={describedBy}
              description={array ? numberResolved ? (numbered === '–' ? 'not resolved' : `Point ${numbered}`) : `Position ${i + 1} of ${list.length}` : undefined}
              buttonRef={button => { buttons.current[i] = button; }}
              onActivate={chip.state === 'resolved' ? () => { clearHover(); navigateToRef(viewer, chip.path); } : undefined}
              onRemove={disabled ? undefined : () => { void commit(array ? list.filter((_, at) => at !== i) : null); }}
              removeDisabled={busy}
              onHover={() => {
                clearHover();
                if (chip.state === 'resolved' && chip.node) hover.current = setTimeout(() => {
                  if (live.current !== scope) return;
                  viewer?.highlighter?.highlight(chip.node!, true, { includeChildDrives: false }); highlighted.current = true;
                }, 80);
              }} onLeave={clearHover}
              onKeyDown={event => {
                if (array && ordered && event.altKey && (event.key === 'ArrowUp' || event.key === 'ArrowDown')) {
                  event.preventDefault(); event.stopPropagation(); void move(i, event.key === 'ArrowUp' ? -1 : 1);
                }
              }} />
            {array && ordered && <>
              <IconButton size="small" aria-label={`${fieldName}: move ${i + 1} up`} disabled={disabled || busy || i === 0} onClick={() => { void move(i, -1); }}><ArrowUpward sx={{ fontSize: ICON_SIZE.sm }} /></IconButton>
              <IconButton size="small" aria-label={`${fieldName}: move ${i + 1} down`} disabled={disabled || busy || i === list.length - 1} onClick={() => { void move(i, 1); }}><ArrowDownward sx={{ fontSize: ICON_SIZE.sm }} /></IconButton>
            </>}
          </Box>;
        })}
        {array ? <AddActionButton label="Add reference" align="start" disabled={disabled || busy}
          disabledReason={disabledReason} aria-describedby={describedBy} aria-label={`${fieldName}: add ${targetName}`}
          menuOpen={!!menu && menu.scope === scope && menu.value === valueKey} popupRole="listbox"
          onClick={event => open(event.currentTarget)} /> : <Button size="small" disabled={disabled || busy}
          aria-disabled={disabled || busy} aria-describedby={describedBy} aria-label={`${fieldName}: choose ${targetName}`}
          aria-haspopup="listbox" aria-expanded={!!menu && menu.scope === scope && menu.value === valueKey}
          onClick={event => open(event.currentTarget)} startIcon={list.length ? undefined : <Search sx={{ fontSize: ICON_SIZE.sm }} />}
          sx={{ minWidth: 0, flex: list.length ? '0 0 auto' : 1, fontSize: FS.label, justifyContent: 'flex-start',
            color: INK_LOW, border: `1px dashed ${CHIP_BORDER}`, borderRadius: CHIP_RADIUS,
            '&:focus-visible': { outline: `1px solid ${ACCENT}` }, '@media (pointer: coarse)': { minHeight: 44, minWidth: 44 } }}>
          {list.length ? <Search sx={{ fontSize: ICON_SIZE.sm }} /> : emptyLabel}
        </Button>}
      </Box>
      </Tooltip>
    </InspectorRow>
    {disabledReason && !disabledReasonId && <InspectorRow label=""><Typography id={`${errorId}-readonly`} role="note" sx={{ fontSize: FS.micro, color: INK_LOW }}>{disabledReason}</Typography></InspectorRow>}
    {error && <InspectorRow label=""><Typography id={errorId} role="alert" sx={{ fontSize: FS.micro, color: ERROR }}>{error}</Typography></InspectorRow>}
    {announcement && <Typography role="status" sx={{ fontSize: FS.micro, color: INK_LOW }}>{announcement}</Typography>}
    {menu && menu.scope === scope && menu.value === valueKey && <Suspense fallback={<Typography role="status" sx={{ fontSize: FS.label }}>Loading reference search…</Typography>}>
      <SearchPopover anchor={menu.anchor} candidates={menu.candidates} title={`Search ${targetName}`} nodeTarget={target.kind === 'node'}
        onClose={closeMenu} onPick={candidate => pick(candidate, menu)} />
    </Suspense>}
  </>;
}
