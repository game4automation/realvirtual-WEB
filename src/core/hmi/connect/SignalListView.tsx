// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import { MappingChip } from './MappingChip';
import { plantInternalWriterFor } from '../../import/rv-plc-automap';
import { useState, useCallback, useRef, useMemo, useEffect, lazy, Suspense } from 'react';
import { getViewLockPolicy } from '../../rv-view-lock-policy';
import { Box, Typography, IconButton, Button, TextField, MenuItem, Menu, CircularProgress, InputAdornment, Tooltip, Snackbar, Alert, Popover, ToggleButton, ToggleButtonGroup } from '@mui/material';
import { Delete, Edit, ExpandMore, ExpandLess, Search, FilterList, Check, SwapHoriz, MoreVert, Settings, FiberManualRecord, StopCircle } from '@mui/icons-material';
import { useVirtualizer } from '@tanstack/react-virtual';
import { useViewer } from '../../../hooks/use-viewer';
import { SignalUsageButton } from '../rv-signal-usage-list';
import { RV_SCROLL_CLASS, ACCENT, ACCENT_TINT, ACCENT_TINT_HOVER, CODE_SX, FIELD_BORDER_HOVER, FS, FS_PX, ICON_SIZE, INK_HIGH, INK_LOW, INK_MID, NUMERIC_SX, ON_ACCENT, PANEL_SURFACE, ROW_HOVER } from '../shared-sx';
import { setActiveInterface, getSignalSchema, getConnectSnapshot, isModelManagedInterfaceType } from '../connect-state';
import { updateInterface } from '../connect-config-ops';
import { startDiscovery, removeSignal, removeSignals, setSignalRecord } from '../connect-signal-ops';
import type { ConnectInterface, ConnectInterfaceSignal, MqttTopicMode } from '../connect-types';
import { ISA_RED, ISA_AMBER } from '../isa-colors';
import { SignalBadge } from '../rv-signal-badge';
const SignalEditDialog = lazy(() => import('../SignalEditDialog').then(m => ({ default: m.SignalEditDialog })));
import { buildTopicTree, flattenTopicTree, ancestorPathsOf, type TopicTreeEntry } from '../build-topic-tree';
import { armSignalDrag, consumeSignalDragClick } from '../signal-drag-store';
import { omitUndefined } from '../rv-omit-undefined';
import { applySelection, groupKeysByTopic, parseSelectionKey, pruneSelection, selectionIntent, selectionKey } from '../signal-selection';
import { navigateToRef } from '../rv-reference-display';
import { getViewerMode, isSourceConnectedLive } from '../connect-state';
import { historianStore } from '../historian-store';
import { requestWindow } from '../register-window';
import { HISTORIAN_WINDOW } from '../HistorianTrendPanel';
import { type SignalActivity, activityOpacity, activityStatusMarker, activityStatusHint } from '../../engine/rv-signal-activity';
import { type SignalFilterState, type SignalBindingKind, type PlcTypeKind, emptySignalFilterState, matchesSignalFilter, plcTypeKind, activeFilterCount, isSignalFilterActive, filterNeedsActivity } from '../signal-list-filter';
import { useSignalActivityIndicator, setSignalActivityIndicator } from '../signal-activity-indicator-store';
import { useThrottledSignalValue } from '../../../hooks/use-throttled-signal';
import { useSignalActivityValue } from '../../../hooks/use-signal-activity';
import { WarningAmber, RemoveCircleOutline, Link as LinkIcon, Hub } from '@mui/icons-material';
import { memo } from 'react';
import { ConfirmActionDialog, type ConfirmAction } from '../ConfirmActionDialog';
import { isSewUdpInterface, isSparkplugInterface } from '../connect-interface-kind';
import { loadSignalFilter, loadCollapsedGroups, saveSignalFilter, saveCollapsedGroups, topicKey, treeKey, loadSignalScroll, saveSignalScroll } from './connect-panel-hooks';
import { interfaceSignals, canBrowseInterface } from './connect-panel-parts';
import { MqttTopicEditDialog } from './MqttTopicEditDialog';
import { AddActionButton } from '../rv-add-action-button';


// ── Signal List View (tree: Interface > Topic > Signals, shared SignalBadge chips) ──

/** Stable empty map so the links-lookup fallback never re-allocates per render. */
const EMPTY_LINKS: ReadonlyMap<string, { path: string; slot: string; placedId: string }[]> = new Map();

const SIGNAL_ROW_HEIGHT = 34;
// (plan-422 F4) The 24/32-character caps that used to sit here are gone: both
// signal-row lines ellipsise in CSS against the column's real width.
// One label line plus the settings icon's padding; keep the virtualizer in sync.
const GROUP_ROW_HEIGHT = Math.ceil(FS_PX.label * 1.4) + 4;
const COMPACT_ACTION_SX = { fontSize: FS.label, lineHeight: 1.4, py: 0 } as const;
/** Touch press duration that stands in for a right-click on a signal row. */
const LONG_PRESS_MS = 500;

type SignalListRow =
  /** `mode` is the topic's payload mode — it drives the topic editor and, for
   *  'Json', the address-less rendering of the signals below (plan-457). */
  | { kind: 'group'; topic: string; total: number; mode?: MqttTopicMode }
  /** A level of the derived MQTT topic tree (plan-352 F1). `path` is its collapse identity,
   *  `count` the number of signals in its subtree. */
  | { kind: 'treeNode'; path: string; label: string; depth: number; count: number }
  /** `flat` = an interface-level signal (not topic-nested) — these are the manually editable ones
   *  and, for MQTT, the leaves of the derived topic tree; MQTT ProcessImage topic signals carry
   *  import-owned byte offsets and stay import-only.
   *  `depth` is set for tree leaves and drives their indentation (undefined = flat rendering). */
  | { kind: 'signal'; sig: ConnectInterfaceSignal; flat?: boolean; topic?: string; depth?: number;
      /** Signal of a Json topic — rendered without an address column (plan-457). */
      jsonMode?: boolean;
      /** plan-589: payload mode of `topic` — part of the signal's PLACE, which the edit dialog needs. */
      mode?: MqttTopicMode };

/**
 * Derive the transient set of topics opened by the active signal filter.
 * Criteria changes open every current match; live filter ticks only add newly matching topics
 * and prune topics that stopped matching.
 */
export function computeFilterAutoOpen(
  existing: Set<string>,
  prevMatches: Set<string> | null,
  currentMatches: Set<string>,
  criteriaChanged: boolean,
): Set<string> {
  let next: Set<string>;
  if (criteriaChanged || prevMatches === null) {
    next = new Set(currentMatches);
  } else {
    next = new Set<string>();
    for (const topic of existing) if (currentMatches.has(topic)) next.add(topic);
    for (const topic of currentMatches) if (!prevMatches.has(topic)) next.add(topic);
  }

  if (next.size === existing.size) {
    let same = true;
    for (const topic of next) {
      if (!existing.has(topic)) {
        same = false;
        break;
      }
    }
    if (same) return existing;
  }
  return next;
}

// ── Memoized signal row (plan-234 §10-F6) ──────────────────────────────────

interface SignalRowItemProps {
  sig: ConnectInterfaceSignal;
  direction: 'input' | 'output';
  plcType: string;
  /** True when a model signal with this symbol name exists (auto coupling). */
  inModel: boolean;
  hasTopics: boolean;
  /** Tree depth of this leaf in the derived MQTT topic tree; undefined = not in a tree
   *  (flat list / topic group), which keeps the previous single-step indentation. */
  depth?: number;
  viewer: ReturnType<typeof useViewer>;
  /**
   * Activity-indicator feature gate (plan-344 Phase 1). The activity ENUM itself
   * is no longer a prop: the row derives it in a leaf hook coupled to the shared
   * 200-ms UI ticker, so a value change anywhere in the interface no longer
   * invalidates the whole list body just to keep this indicator fresh.
   * `false` → exactly the pre-indicator rendering (no opacity / status icon).
   */
  indicatorOn: boolean;
  /** Json-mode topic signal (plan-457): the JSON key IS the name, so there is no
   *  address to show — the second line falls back to the data type / comment. */
  hideAddress?: boolean;
  /** Linked-target label (e.g. "Turntable · Destination"), or undefined if unlinked. */
  linkedLabel?: string;
  /** Node path of the linked target, to navigate to on click. */
  linkedPath?: string;
  /**
   * Manual-edit callbacks (stable refs so memo keeps working) — undefined hides the hover icons.
   * plan-589: both pass the row's own PLACE (`topic` + `mode`) so the dialog edits the right
   * container — two topics may carry the same signal name.
   */
  onEdit?: (sig: ConnectInterfaceSignal, topic?: string, mode?: MqttTopicMode) => void;
  onDelete?: (sig: ConnectInterfaceSignal, topic?: string) => void;
  /** Bridge this signal 1:1 to a signal of another interface (plan-257) — undefined hides the icon. */
  onBridge?: (sig: ConnectInterfaceSignal) => void;
  /** Toggle CONNECT's persisted historian Record flag. */
  onRecordChange?: (sig: ConnectInterfaceSignal, record: boolean, topic?: string) => void;
  topic?: string;
  /** plan-589: payload mode of `topic` — part of the row's place, handed to the edit dialog. */
  mode?: MqttTopicMode;
  interfaceId: string;
  recordPending?: boolean;
  /** This configured signal was rejected by the current license budget. */
  limitExceeded?: boolean;
  /** Part of the current multi-selection (bulk delete). */
  selected?: boolean;
  /** Click selection. The row passes its own `topic` so the selection key stays unambiguous. */
  onSelect?: (sig: ConnectInterfaceSignal, e: React.MouseEvent, topic?: string) => void;
  /** Right-click / long-press at viewport coordinates — opens the row's action menu. */
  onContextMenu?: (sig: ConnectInterfaceSignal, x: number, y: number, topic?: string) => void;
}

/**
 * One signal row. Wrapped in `React.memo` (§10-F6): re-renders only when a
 * structural prop changes — the two time-variant pieces are owned by the row
 * itself (plan-344 Phase 1):
 *   • the live VALUE via `useThrottledSignalValue` (per-signal subscription,
 *     coalesced onto the shared 200-ms flush), and
 *   • the derived ACTIVITY enum via `useSignalActivityValue` (pull consumer on
 *     the same shared ticker, `setState` skipped on an unchanged enum).
 * Only rows the virtualizer has actually mounted therefore subscribe, and the
 * parent list body no longer re-renders on the value bus at all.
 *
 * When `activity` is inactive (stale / no-source) the row is dimmed and shows a
 * status icon + short text hint (ISA-101 gray-first + A11y — never color alone).
 * Active/local rows render neutrally at full opacity.
 */
const SignalRowItem = memo(function SignalRowItem({
  sig, direction, plcType, inModel, hasTopics, depth, viewer, indicatorOn, hideAddress,
  linkedLabel, linkedPath,
  onEdit, onDelete, onBridge, onRecordChange, topic, mode, interfaceId, recordPending, limitExceeded,
  selected, onSelect, onContextMenu,
}: SignalRowItemProps) {
  const signalStore = viewer.signalStore ?? null;
  // Live value — the row owns the subscription (plan-344 F1). `undefined` while
  // the store has never seen this symbol; SignalBadge renders that as "—".
  const raw = useThrottledSignalValue(signalStore, sig.name);
  // Derived activity — connection-based and therefore NOT refreshed by the value
  // bus; the leaf hook pulls it off the shared 5-Hz tick instead.
  const activity = useSignalActivityValue(signalStore, sig.name, indicatorOn, getViewerMode);
  const opacity = activity !== undefined ? activityOpacity(activity) : 1;
  const marker = activity !== undefined ? activityStatusMarker(activity) : 'none';
  const hint = activity !== undefined ? activityStatusHint(activity) : '';
  const StatusIcon = marker === 'warn' ? WarningAmber : marker === 'empty' ? RemoveCircleOutline : null;
  const statusColor = marker === 'warn' ? ISA_AMBER : INK_MID;
  // Inactive state (stale / no-source) is shown as a bare icon only — the text
  // hint stays as a hover tooltip so the row stays compact (no inline label).

  // The WHOLE row is a drag source (plan-246 F8) — the chip alone is too small
  // a grab handle. Same payload as the chip.
  //
  // Since plan-422 F6 the mouse needs no Shift: a plain press arms the drag and
  // the movement threshold decides, with `clickOnRelease` keeping a press that
  // never moved as the ordinary row click (selection). Shift+press keeps its
  // historical meaning — armed, and inert on release.
  //
  // TOUCH deliberately does NOT arm a drag here: the row's long press is
  // already the context menu (below), and one hold cannot mean two things. The
  // chip inside the row is the touch drag handle.
  // Long-press = the touch equivalent of right-click (there is no contextmenu event worth relying
  // on across mobile browsers). Armed on a touch/pen press and cancelled by movement, release or a
  // cancelled pointer, so a scroll fling never opens the menu.
  const longPressRef = useRef<number | null>(null);
  const cancelLongPress = useCallback(() => {
    if (longPressRef.current !== null) {
      window.clearTimeout(longPressRef.current);
      longPressRef.current = null;
    }
  }, []);
  useEffect(() => cancelLongPress, [cancelLongPress]);

  const onRowPointerDown = useCallback((e: React.PointerEvent<HTMLElement>) => {
    if (getViewLockPolicy().disableForce) return;
    if (onContextMenu && e.pointerType !== 'mouse') {
      const { clientX, clientY } = e;
      cancelLongPress();
      longPressRef.current = window.setTimeout(() => {
        longPressRef.current = null;
        onContextMenu(sig, clientX, clientY, topic);
      }, LONG_PRESS_MS);
    }
    if (e.button !== 0 || e.pointerType === 'touch') return;
    if (e.shiftKey) {
      e.preventDefault();
      e.stopPropagation();
    }
    const source = viewer.signalStore?.getSignalMeta(sig.name)?.source;
    armSignalDrag(
      // A CONNECT row knows its own interface — origin is never guessed here.
      omitUndefined({ name: sig.name, direction, plcType, address: sig.protocolAddress, comment: sig.comment, source, interfaceId, topic, origin: 'connect' as const, plantInternalWriter: plantInternalWriterFor(viewer, sig.name) }),
      e.clientX,
      e.clientY,
      e.shiftKey ? {} : { clickOnRelease: true },
    );
  }, [viewer, sig, sig.name, sig.protocolAddress, sig.comment, direction, plcType, interfaceId, topic,
      onContextMenu, cancelLongPress]);

  // Second row line: address · dataType · comment. Json topic signals (plan-457)
  // drop the address part — the JSON key is the name on the line above.
  // `?? ''`: a gateway config may carry `protocolAddress: null` (plan-2022 P0); one null field
  // must not throw out of a row and take the whole HMI root down with it.
  const subLine = [
    hideAddress ? '' : (sig.protocolAddress ?? ''),
    sig.dataType ?? '',
    sig.comment ?? '',
  ].filter(part => part.length > 0).join(' · ');

  return (
    <Box
      onPointerDown={onRowPointerDown}
      onPointerUp={cancelLongPress}
      onPointerMove={cancelLongPress}
      onPointerCancel={cancelLongPress}
      onClick={onSelect ? (e) => onSelect(sig, e, topic) : undefined}
      onContextMenu={onContextMenu
        ? (e) => { e.preventDefault(); e.stopPropagation(); onContextMenu(sig, e.clientX, e.clientY, topic); }
        : undefined}
      aria-selected={onSelect ? selected === true : undefined}
      title={onSelect ? 'Shift/Ctrl+click to select several' : undefined}
      data-rv-selected={selected ? '1' : undefined}
      data-rv-depth={depth}
      sx={{
        // Only actual tree depth adds indentation inside the section's shared inset.
        height: SIGNAL_ROW_HEIGHT, gap: 0.5, pr: 0.5,
        pl: depth ?? (hasTopics ? 1 : 0),
        display: 'flex', alignItems: 'center', width: '100%',
        opacity,
        cursor: onSelect ? 'default' : undefined,
        // Selection wins over the license-limit tint: while picking rows for a bulk action, what is
        // picked must stay unambiguous. The amber limit marker keeps its own left border below.
        bgcolor: selected ? ACCENT_TINT : limitExceeded ? `${ISA_AMBER}14` : undefined,
        borderLeft: selected
          ? `2px solid ${ACCENT}`
          : limitExceeded ? `2px solid ${ISA_AMBER}` : '2px solid transparent',
        '&:hover': { bgcolor: selected ? ACCENT_TINT : ROW_HOVER },
        // Reveal the action icons on keyboard focus too — they are in the tab
        // order, so they must never be invisible while focused.
        '&:hover .rv-sig-actions, &:focus-within .rv-sig-actions': { opacity: 1 },
        // Keep the chip's touch-drag/force actions, but let its repeated name
        // give way to the row label. The flex label keeps type + value visible.
        '& > .MuiChip-root': {
          flexShrink: 1, minWidth: 0, maxWidth: '50%',
          '& .MuiChip-label': { display: 'flex', minWidth: 0 },
        },
      }}
    >
      {inModel && (
        <Tooltip title="Used by the model — a component (drive / cylinder / sensor) references this signal, coupled by name" placement="left" disableInteractive>
          <Hub sx={{ fontSize: ICON_SIZE.xs, color: ACCENT, flexShrink: 0 }} />
        </Tooltip>
      )}
      {limitExceeded && (
        <Tooltip title="Signal limit - this signal is not being served" placement="left" disableInteractive>
          <WarningAmber role="img" aria-label="Signal limit" sx={{ fontSize: ICON_SIZE.xs, color: ISA_AMBER, flexShrink: 0 }} />
        </Tooltip>
      )}
      <Box sx={{ flex: '1 1 auto', minWidth: '45%' }}>
        {/* plan-422 F4: both lines already ellipsise in CSS against the real
            column width. The character pre-cut that used to run first simply
            got there before CSS could and produced "PLC_ExitCon…" in a panel
            with room to spare. The full text stays reachable via `title`. */}
        <Typography title={sig.name} sx={{ fontSize: FS.label, color: limitExceeded ? ISA_AMBER : INK_HIGH, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
          {sig.name}
        </Typography>
        <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.5, minWidth: 0 }}>
          {/* plan-457: a Json topic signal has no address (its name IS the JSON
              key), so the address column is dropped rather than rendered empty. */}
          <Typography
            noWrap
            title={subLine}
            sx={{ fontSize: FS.micro, color: INK_MID, ...CODE_SX, overflow: 'hidden', textOverflow: 'ellipsis', flex: 1, minWidth: 0 }}
          >
            {subLine}
          </Typography>
          {StatusIcon && (
            <Tooltip title={hint} placement="left" disableInteractive>
              <StatusIcon sx={{ fontSize: ICON_SIZE.xs, color: statusColor, flexShrink: 0 }} />
            </Tooltip>
          )}
        </Box>
      </Box>
      {linkedLabel && (
        <LinkIcon
          // consumeSignalDragClick: a Shift+press/drag that ends on this icon must not navigate.
          onClick={(e) => { e.stopPropagation(); if (consumeSignalDragClick()) return; if (linkedPath) navigateToRef(viewer, linkedPath); }}
          sx={{ fontSize: ICON_SIZE.xs, color: ACCENT, flexShrink: 0, cursor: linkedPath ? 'pointer' : 'default', '&:hover': { color: 'text.primary' } }}
        />
      )}
      {/* Historian REC dot — persistent state indicator for recorded signals.
          Click = view history (opens the trend panel with this signal preselected);
          stopping the recording lives in the hover action cluster below. */}
      {onRecordChange && sig.record === true && (
        <Tooltip title="Recording to historian — click to view history" disableInteractive>
          <IconButton
            size="small"
            aria-label={`Show historian trend for ${sig.name}`}
            disabled={recordPending}
            onClick={(event) => { event.stopPropagation(); void requestWindow('open', HISTORIAN_WINDOW, sig.name, viewer); }}
            sx={{ p: 0.25, flexShrink: 0, opacity: recordPending ? 0.4 : 1 }}
          >
            <FiberManualRecord sx={{ fontSize: ICON_SIZE.dot, color: ACCENT }} />
          </IconButton>
        </Tooltip>
      )}
      {(onEdit || onDelete || onBridge || onRecordChange) && (
        <Box className="rv-sig-actions" sx={{ display: 'flex', flexShrink: 0, opacity: 0, transition: 'opacity 0.15s' }}>
          {onRecordChange && (
            <Tooltip title={sig.record ? 'Stop recording this signal in the historian' : 'Record this signal in the historian'} disableInteractive>
              <IconButton
                size="small"
                aria-label={`${sig.record ? 'Disable' : 'Enable'} historian recording for ${sig.name}`}
                disabled={recordPending}
                onClick={(e) => { e.stopPropagation(); onRecordChange(sig, sig.record !== true, topic); }}
                sx={{ p: 0.25 }}
              >
                {/* Record/Stop pair (camera-app metaphor): the stop action is a square-in-circle,
                    visually distinct from the persistent REC status dot — never two look-alike dots. */}
                {sig.record
                  ? <StopCircle sx={{ fontSize: ICON_SIZE.xs, color: INK_MID, '&:hover': { color: ISA_RED } }} />
                  : <FiberManualRecord sx={{ fontSize: ICON_SIZE.xs, color: INK_MID }} />}
              </IconButton>
            </Tooltip>
          )}
          {onBridge && (
            <Tooltip title="Bridge to another interface (1:1 signal mapping)" disableInteractive>
              <IconButton size="small" aria-label={`Bridge signal '${sig.name}'`} onClick={(e) => { e.stopPropagation(); onBridge(sig); }} sx={{ p: 0.25 }}>
                <SwapHoriz sx={{ fontSize: ICON_SIZE.xs, color: INK_MID }} />
              </IconButton>
            </Tooltip>
          )}
          {onEdit && (
            <Tooltip title="Edit signal" disableInteractive>
              <IconButton size="small" aria-label={`Edit signal '${sig.name}'`} onClick={(e) => { e.stopPropagation(); onEdit(sig, topic, mode); }} sx={{ p: 0.25 }}>
                <Edit sx={{ fontSize: ICON_SIZE.xs, color: INK_MID }} />
              </IconButton>
            </Tooltip>
          )}
          {onDelete && (
            <Tooltip title="Delete signal" disableInteractive>
              <IconButton size="small" aria-label={`Delete signal '${sig.name}'`} onClick={(e) => { e.stopPropagation(); onDelete(sig, topic); }} sx={{ p: 0.25, '&:hover': { color: ISA_RED } }}>
                <Delete sx={{ fontSize: ICON_SIZE.xs, color: INK_MID }} />
              </IconButton>
            </Tooltip>
          )}
        </Box>
      )}
      {/* plan-566 R1: "Used by N" — also for process-image signals without a scene node. */}
      <SignalUsageButton viewer={viewer} name={sig.name} />
      {/* Full drag payload (address/comment; source comes from the mirrored store
          meta) so a Shift+Drag from the CONNECT list carries everything (F11). */}
      <SignalBadge
        direction={direction}
        plcType={plcType}
        raw={raw}
        viewer={viewer}
        signalName={sig.name}
        address={sig.protocolAddress}
        comment={sig.comment}
        dragSource={{ interfaceId, topic }}
      />
    </Box>
  );
});

// ── Filter popover (plan-234 §3.4 / F8) ─────────────────────────────────────

const FILTER_TYPES: PlcTypeKind[] = ['Bool', 'Int', 'Float'];

/**
 * Compact filter panel opened from the list-header trigger. Bundles the text
 * search and the three facets (Active, Type, Connected) that used to be a
 * permanent text field; matches the dark ConnectPanel theme. Reset clears all.
 */
function SignalFilterPopover({
  anchorEl,
  onClose,
  filterState,
  setFilterState,
  toggleType,
  onReset,
}: {
  anchorEl: HTMLElement | null;
  onClose: () => void;
  filterState: SignalFilterState;
  setFilterState: React.Dispatch<React.SetStateAction<SignalFilterState>>;
  toggleType: (k: PlcTypeKind) => void;
  onReset: () => void;
}) {
  const labelSx = { fontSize: FS.micro, color: INK_MID, textTransform: 'uppercase', letterSpacing: 0.4 } as const;
  const groupSx = {
    '& .MuiToggleButton-root': {
      fontSize: FS.micro, textTransform: 'none', py: 0.25, px: 0.75, color: INK_MID,
      borderColor: FIELD_BORDER_HOVER,
      '&.Mui-selected': { color: ON_ACCENT, bgcolor: ACCENT_TINT, '&:hover': { bgcolor: ACCENT_TINT_HOVER } },
    },
  } as const;

  // Active and Connected are identical single-choice facets; render both from one
  // helper. (Type stays separate below — it is multi-select with per-button toggles.)
  const exclusiveFacet = (
    label: string,
    value: string,
    options: ReadonlyArray<readonly [string, string]>,
    onChange: (v: string) => void,
  ) => (
    <Box>
      <Typography sx={labelSx}>{label}</Typography>
      <ToggleButtonGroup
        size="small"
        exclusive
        fullWidth
        value={value}
        onChange={(_, v) => { if (v) onChange(v); }}
        sx={{ mt: 0.25, ...groupSx }}
      >
        {options.map(([v, lbl]) => <ToggleButton key={v} value={v}>{lbl}</ToggleButton>)}
      </ToggleButtonGroup>
    </Box>
  );

  return (
    <Popover
      open={!!anchorEl}
      anchorEl={anchorEl}
      onClose={onClose}
      anchorOrigin={{ vertical: 'bottom', horizontal: 'right' }}
      transformOrigin={{ vertical: 'top', horizontal: 'right' }}
      slotProps={{ paper: { role: 'dialog', 'aria-label': 'Signal filters', sx: { p: 1, width: 260, bgcolor: PANEL_SURFACE, backdropFilter: 'blur(calc(16px * var(--rv-ui-blur-scale, 1)))', backgroundImage: 'none' } } }}
    >
      <Box sx={{ display: 'flex', flexDirection: 'column', gap: 1 }}>
        {/* Text search */}
        <TextField
          autoFocus
          size="small"
          fullWidth
          value={filterState.text}
          onChange={(e) => setFilterState((prev) => ({ ...prev, text: e.target.value }))}
          placeholder="Filter signals..."
          inputProps={{ 'aria-label': 'Filter signals' }}
          InputProps={{
            startAdornment: (
              <InputAdornment position="start">
                <Search sx={{ fontSize: ICON_SIZE.sm, color: INK_LOW }} />
              </InputAdornment>
            ),
          }}
          sx={{ '& .MuiInputBase-input': { fontSize: FS.label, py: 0.5 } }}
        />

        {/* Active facet */}
        {exclusiveFacet(
          'Active',
          filterState.active,
          [['all', 'All'], ['active', 'Active'], ['inactive', 'Inactive']],
          (v) => setFilterState((prev) => ({ ...prev, active: v as SignalFilterState['active'] })),
        )}

        {/* Type facet (multi-select) */}
        <Box>
          <Typography sx={labelSx}>Type</Typography>
          <ToggleButtonGroup
            size="small"
            fullWidth
            value={FILTER_TYPES.filter((k) => filterState.types.has(k))}
            sx={{ mt: 0.25, ...groupSx }}
          >
            {FILTER_TYPES.map((k) => (
              <ToggleButton key={k} value={k} onClick={() => toggleType(k)}>{k}</ToggleButton>
            ))}
          </ToggleButtonGroup>
        </Box>

        {/* Connected facet */}
        {exclusiveFacet(
          'Connected',
          filterState.connected,
          [['all', 'All'], ['connected', 'Connected'], ['disconnected', 'Disconnected']],
          (v) => setFilterState((prev) => ({ ...prev, connected: v as SignalFilterState['connected'] })),
        )}

        {/* Model-coupling facet — Auto (matching signal name) vs. Linked (manual
            Planner link) vs. Unbound (not used by the model). */}
        {exclusiveFacet(
          'In Model',
          filterState.binding,
          [['all', 'All'], ['auto', 'Auto'], ['manual', 'Linked'], ['none', 'Unbound']],
          (v) => setFilterState((prev) => ({ ...prev, binding: v as SignalFilterState['binding'] })),
        )}

        {/* Historian facet — signals with the persisted Record flag (plan-209). */}
        {exclusiveFacet(
          'Historian',
          filterState.recorded,
          [['all', 'All'], ['recorded', 'Recorded']],
          (v) => setFilterState((prev) => ({ ...prev, recorded: v as SignalFilterState['recorded'] })),
        )}

        <Box sx={{ display: 'flex', justifyContent: 'flex-end' }}>
          <Button
            size="small"
            onClick={onReset}
            disabled={activeFilterCount(filterState) === 0}
            sx={{ fontSize: FS.micro, textTransform: 'none', minWidth: 0, color: INK_MID }}
          >
            Reset
          </Button>
        </Box>
      </Box>
    </Popover>
  );
}

/**
 * Searchable, virtualized signal view grouped as Interface > Topic > Signals (topic-bundled MQTT
 * ProcessImage) or Interface > Signals (flat, other protocols). Each signal renders with the shared
 * SignalBadge chip; live values stream in from the viewer SignalStore.
 */
interface AddSignalWay { label: string; run: () => void }

/**
 * "Add signal…" (R-ADD, plan-2701): one add button; with several ways (SEW import,
 * Browse, manual) it opens a menu, with one it runs it. Filled in the empty list.
 */
function AddSignalAction({ ways, empty = false }: { ways: readonly AddSignalWay[]; empty?: boolean }) {
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  const single = ways.length === 1 ? ways[0] : null;
  return <>
    <AddActionButton label="Add signal…" variant={empty ? 'primary' : 'outline'} data-testid="connect-add-signal"
      {...(single ? {} : { menuOpen: !!anchor })}
      onClick={e => { if (single) single.run(); else setAnchor(e.currentTarget); }} />
    {!single && <Menu anchorEl={anchor} open={!!anchor} onClose={() => setAnchor(null)}>
      {ways.map(w => <MenuItem key={w.label} onClick={() => { setAnchor(null); w.run(); }} sx={{ fontSize: FS.body }}>{w.label}</MenuItem>)}
    </Menu>}
  </>;
}

export function SignalListView({ iface, overLimitSignals, onBridgeSignal, onBrowse, onImport, compact = false, focus = false, onToggleFocus, loading = false }: {
  iface: ConnectInterface;
  overLimitSignals: readonly string[];
  /** Bridge a signal 1:1 into another interface (plan-257) — undefined hides the hover action. */
  onBridgeSignal?: (signalName: string) => void;
  onBrowse?: (groupFilter?: string) => void;
  onImport?: () => void;
  loading?: boolean;
  compact?: boolean;
  focus?: boolean;
  onToggleFocus?: () => void;
}) {
  const viewer = useViewer();
  const signalStore = viewer.signalStore ?? null;
  const scrollRef = useRef<HTMLDivElement | null>(null);
  // Filter panel state (plan-234 §3.4 / F8): the permanent text field is gone;
  // text + facets live in a popover behind a filter trigger.
  const [filterState, setFilterState] = useState<SignalFilterState>(() => loadSignalFilter(iface.id));
  const [filterAnchor, setFilterAnchor] = useState<HTMLElement | null>(null);
  const [optionsAnchor, setOptionsAnchor] = useState<HTMLElement | null>(null);
  const [collapsed, setCollapsed] = useState<Set<string>>(() => loadCollapsedGroups(iface.id));
  // Transient filter override only. Auto-expand never mutates the persisted user collapse state.
  const [filterAutoOpen, setFilterAutoOpen] = useState<Set<string>>(new Set());
  const [recordPending, setRecordPending] = useState<Set<string>>(new Set());
  const [recordError, setRecordError] = useState<string | null>(null);
  /** Topic whose transport settings are being edited (plan-457), or null. */
  const [topicEditor, setTopicEditor] = useState<string | null>(null);
  const [createSparkplug, setCreateSparkplug] = useState(false);
  const [groupMenu, setGroupMenu] = useState<{ anchor: HTMLElement; topic: string } | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const sparkplug = isSparkplugInterface(iface);
  const legacySparkplug = iface.type === 'MQTT' && !sparkplug && iface.topics?.some(t => t.mode === 'SparkplugB');

  // Persist filter + collapsed groups per interface so they survive a browser reload.
  useEffect(() => { saveSignalFilter(iface.id, filterState); }, [iface.id, filterState]);
  useEffect(() => { saveCollapsedGroups(iface.id, collapsed); }, [iface.id, collapsed]);
  // NOTE (plan-344 Phase 1): there is deliberately NO list-level value tick here
  // any more. Subscribing to every signal of the interface and bumping a counter
  // re-rendered the ENTIRE component body (header chips, filter row, virtualizer,
  // ~30 wrapper Boxes with fresh `sx` literals) up to 60×/s. Value and activity
  // are now owned by the mounted virtual row (`SignalRowItem`), so only visible
  // rows react and this body re-renders on structural change only.
  // Coarse (200 ms) tick used ONLY to re-run the activity/connected facet
  // filtering — never on the 60-Hz value bus (§5.2 / §10-F). Static text/type
  // filtering ignores it entirely.
  const [filterTick, setFilterTick] = useState(0);
  // Feature flag (§10-H): OFF → exactly the previous rendering (no opacity/icons).
  const indicatorOn = useSignalActivityIndicator();

  const allSignals = useMemo(() => interfaceSignals(iface), [iface]);
  const overLimitSignalNames = useMemo(() => new Set(overLimitSignals), [overLimitSignals]);
  const hasTopics = (iface.topics?.length ?? 0) > 0;

  // Manual signal editing (gateway signal schema): add/edit/delete of a signal in ITS container.
  // `{ sig: null }` = add mode on the interface-level list. plan-589: a topic's own signals are
  // editable too — the dialog gets the place (`topic` + `mode`), which decides whether an address
  // is mandatory and how it is validated, and writes back into that same container.
  const schema = getSignalSchema(iface.type);
  // Keep protocol syntax help at the address input instead of in the list's empty state.
  const editorSchema = useMemo(() => {
    if (!schema || !schema.addressExamples || schema.addressExamples.length === 0) return schema;
    return {
      ...schema,
      addressHint: [schema.addressHint, `Examples: ${schema.addressExamples.join(', ')}`].filter(Boolean).join(' '),
    };
  }, [schema]);
  const [signalDialog, setSignalDialog] =
    useState<{ sig: ConnectInterfaceSignal | null; topic?: string; mode?: MqttTopicMode } | null>(null);
  const handleEditSignal = useCallback(
    (sig: ConnectInterfaceSignal, topic?: string, mode?: MqttTopicMode) => setSignalDialog({ sig, topic, mode }),
    []);
  // Stable ref (memo rows): maps the row's signal to the parent's bridge-dialog opener.
  const handleBridgeSignal = useMemo(
    () => (onBridgeSignal ? (sig: ConnectInterfaceSignal) => onBridgeSignal(sig.name) : undefined),
    [onBridgeSignal]);
  // Signal delete confirms via the shared product dialog (same pattern as
  // interface and profile delete — one delete flow everywhere).
  const [confirmAction, setConfirmAction] = useState<ConfirmAction | null>(null);
  const handleDeleteSignal = useCallback((sig: ConnectInterfaceSignal, topic?: string) => {
    const where = topic === undefined ? `interface '${iface.id}'` : `topic '${topic}' of '${iface.id}'`;
    setConfirmAction({
      title: `Delete signal '${sig.name}'?`,
      message: `Removes '${sig.name}'${sig.protocolAddress ? ` (${sig.protocolAddress})` : ''} from ${where}. This can't be undone.`,
      confirmLabel: 'Delete signal',
      // plan-589: out of the signal's OWN container — a same-named signal in another topic stays.
      onConfirm: () => removeSignal(iface.id, sig.name, topic).catch((err) =>
        console.error('[ConnectPanel] Failed to delete signal:', err)),
    });
  }, [iface.id]);
  // plan-498: an FMI interface's signals ARE the model's FMU children — read-only here.
  const manualEdit = !!schema?.supportsManualAdd && !isModelManagedInterfaceType(iface.type);
  const canRemoveSignals = manualEdit || sparkplug;

  // CODESYS NVL is cyclic and connectionless: nothing to browse, its lists come from the .gvl import.
  const canBrowse = canBrowseInterface(iface.type) && iface.udp?.framing !== 'CodesysNvl';
  const canImportSew = isSewUdpInterface(iface) && !!onImport;
  const browse = (groupFilter?: string) => {
    if (onBrowse) onBrowse(groupFilter);
    else { setActiveInterface(iface.id); void startDiscovery(iface.id, groupFilter === undefined ? undefined : { groupFilter }); }
  };
  // The ways to add signals, per protocol as before (plan-2701): most common first.
  const addSignalWays: AddSignalWay[] = [
    ...(canImportSew && onImport ? [{ label: 'Import SEW symbol table...', run: onImport }] : []),
    ...(canBrowse ? [{ label: 'Browse signals...', run: () => browse() }] : []),
    ...(manualEdit ? [{ label: 'Add signal', run: () => setSignalDialog({ sig: null }) }] : []),
  ];

  /** Patch flat and MQTT ProcessImage signals through their distinct CONNECT containers. */
  const handleRecordChange = useCallback(async (
    sig: ConnectInterfaceSignal,
    record: boolean,
    topic?: string,
  ) => {
    const key = `${topic ?? '__flat__'}\u0000${sig.name}\u0000${sig.protocolAddress}`;
    setRecordPending((current) => new Set(current).add(key));
    setRecordError(null);
    try {
      // plan-2025 F10: one `signal.upsert{record}` — only the flag travels, nothing else of the
      // container is rewritten from this tab's snapshot (an older CONNECT gets the container PUT).
      await setSignalRecord(iface.id, sig.name, record, topic);
    } catch (error) {
      setRecordError(error instanceof Error ? error.message : String(error));
    } finally {
      setRecordPending((current) => {
        const next = new Set(current);
        next.delete(key);
        return next;
      });
    }
  }, [iface]);

  // Facets that depend on live state (Active / Connected). Only when one of these
  // is engaged does the row list need periodic re-filtering.
  const activityFacetsActive = indicatorOn && filterNeedsActivity(filterState);

  // Drive a 200-ms filter tick ONLY while an activity/connected facet is active.
  // When the filter is purely static (text/type) or the indicator is off, no
  // interval runs and filtering re-evaluates only on filter-/data-change — so we
  // never re-filter hundreds/thousands of signals at 60 Hz (§5.2 performance rule).
  useEffect(() => {
    if (!activityFacetsActive) return;
    const id = window.setInterval(() => setFilterTick((t) => t + 1), 200);
    return () => window.clearInterval(id);
  }, [activityFacetsActive]);

  // Static signal→model coupling, resolved ONCE per signal name (bindings are
  // static per loaded model) — never per 60-Hz tick. Distinguishes the two
  // coupling mechanisms an operator must be able to tell apart:
  //   • auto   — a model component actually CONSUMES this signal (drives a
  //              cylinder / drive / sensor). Coupling is by SYMBOL NAME, not scene
  //              path. Two reference forms, both covered:
  //                – ComponentReference slot (`Drive_Cylinder.In` → the signal's
  //                  node), resolved back to the signal name via the reverse-ref
  //                  index (`getComponentReferencedSignalNames`), and
  //                – a plain string field holding the signal name
  //                  (`WebSensor.SignalBool = "..."`, via `getComponentsForSignal`).
  //              NOTE: mere EXISTENCE as a PLC node is deliberately NOT enough. The
  //              interface registers every process-image symbol in the store (and
  //              the GLB embeds ~300 signal nodes), so an "exists" test would count
  //              almost all 1300+ signals. Only signals a component references count.
  //   • manual — the user linked a placed element's slot to this signal in the
  //              Planner (`signalBindingManager.getLinkedSourceNames`).
  // `none` (not in `kind`) = a process-image symbol the model does not consume.
  // Auto wins over manual for classification; a manual link still shows its own
  // trailing LinkIcon. Live planner link edits refresh on the next model change.
  const binding = useMemo(() => {
    const kind = new Map<string, SignalBindingKind>();
    const reg = viewer.registry;
    const linked = viewer.signalBindingManager?.getLinkedSourceNames();
    // Signals referenced via ComponentReference slots — precise, resolved by name.
    const crefNames = reg && signalStore
      ? reg.getComponentReferencedSignalNames((p) => signalStore.nameForPath(p))
      : new Set<string>();
    let autoCount = 0;
    let manualCount = 0;
    for (const s of allSignals) {
      if (kind.has(s.name)) continue;
      // Consumed by a component = ComponentReference slot OR string-field reference.
      const usedByModel = crefNames.has(s.name)
        || (reg?.getComponentsForSignal(s.name).length ?? 0) > 0;
      if (usedByModel) {
        kind.set(s.name, 'auto');
        autoCount++;
      } else if (linked?.has(s.name)) {
        kind.set(s.name, 'manual');
        manualCount++;
      }
    }
    return { kind, autoCount, manualCount };
  }, [viewer, allSignals, signalStore]);

  const filterActive = isSignalFilterActive(filterState);

  // `key` is a TYPED collapse identity (`topic:…` / `tree:…`), never a bare topic name.
  const isGroupOpen = useCallback(
    (key: string) => !collapsed.has(key) || (filterActive && filterAutoOpen.has(key)),
    [collapsed, filterActive, filterAutoOpen],
  );

  const toggleGroup = useCallback((key: string) => {
    if (isGroupOpen(key)) {
      // Manual collapse removes any transient override and persists the user's intent.
      setFilterAutoOpen((prev) => {
        if (!prev.has(key)) return prev;
        const next = new Set(prev);
        next.delete(key);
        return next;
      });
      setCollapsed((prev) => {
        if (prev.has(key)) return prev;
        const next = new Set(prev);
        next.add(key);
        return next;
      });
    } else {
      // Manual expand changes only the persisted user state.
      setCollapsed((prev) => {
        if (!prev.has(key)) return prev;
        const next = new Set(prev);
        next.delete(key);
        return next;
      });
    }
  }, [collapsed, filterAutoOpen, isGroupOpen]);

  const filteredSignals = useMemo(() => {
    // Static facets (text, type) are cheap and always evaluated. The time-variant
    // facets (active / connected) only run when engaged — and this useMemo is only
    // rescheduled for them via `filterTick` (200 ms), NEVER on the 60-Hz value bus.
    void filterTick;
    void filterActive;
    const needActivity = activityFacetsActive;
    const now = needActivity ? Date.now() : 0;
    const evalMode = needActivity ? getViewerMode() : 'standalone';

    const match = (s: ConnectInterfaceSignal): boolean => {
      // For static-only filters, skip the getActivity/isSourceConnected calls
      // entirely (they are the expensive, time-variant part).
      let activity: SignalActivity = 'local';
      let connected = false;
      if (needActivity && signalStore) {
        activity = signalStore.getActivity(s.name, now, evalMode);
        const source = signalStore.getSignalMeta(s.name)?.source;
        connected = source ? isSourceConnectedLive(source) : false;
      }
      return matchesSignalFilter(
        {
          name: s.name ?? '',
          protocolAddress: s.protocolAddress ?? '',
          plcTypeKind: plcTypeKind(s.type),
          activity,
          connected,
          // Static coupling kind (auto / manual / none) — cheap Map lookup, no
          // per-tick work, so it is evaluated for every filter (not gated on needActivity).
          binding: binding.kind.get(s.name) ?? 'none',
          recorded: s.record === true,
        },
        filterState,
      );
    };

    const filteredTopicSignals = new Map<string, ConnectInterfaceSignal[]>();
    for (const topic of iface.topics ?? []) {
      filteredTopicSignals.set(topic.topic, (topic.signals ?? []).filter(match));
    }
    const filteredFlatSignals = (iface.signals ?? []).filter(match);
    return { filteredTopicSignals, filteredFlatSignals };
  }, [iface, filterState, filterActive, activityFacetsActive, filterTick, signalStore, binding]);

  const { filteredTopicSignals, filteredFlatSignals } = filteredSignals;

  // Derived MQTT topic tree over the FLAT signals (plan-352 F1). Built once from the UNFILTERED
  // list so node identity — and with it the collapse state — is stable while the filter changes;
  // pruning happens at flatten time. Only MQTT interfaces get a tree; every other protocol keeps
  // the previous flat rendering, and addresses without `/` stay top-level leaves.
  const flatTree = useMemo<ReadonlyArray<TopicTreeEntry<ConnectInterfaceSignal>> | null>(() => {
    if (iface.type !== 'MQTT') return null;
    const flat = iface.signals ?? [];
    if (flat.length === 0) return null;
    if (!flat.some(s => (s.protocolAddress ?? '').includes('/'))) return null;
    return buildTopicTree(flat, s => s.protocolAddress);
  }, [iface]);

  // Cheap group-level derivation from the shared signal filter pass. Never re-evaluate matches here.
  // Keys are typed; for a matching tree LEAF every ancestor level is added, so the filter opens the
  // whole path down to the hit (F4) instead of only its direct parent.
  const matchedTopics = useMemo(() => {
    const matches = new Set<string>();
    if (!filterActive) return matches;
    for (const [topic, signals] of filteredTopicSignals) {
      if (signals.length > 0) matches.add(topicKey(topic));
    }
    if (flatTree) {
      for (const s of filteredFlatSignals) {
        for (const path of ancestorPathsOf(s.protocolAddress)) matches.add(treeKey(path));
      }
    }
    return matches;
  }, [filteredTopicSignals, filteredFlatSignals, flatTree, filterActive]);

  const prevMatchesRef = useRef<Set<string> | null>(null);
  const prevCriteriaRef = useRef<SignalFilterState | null>(null);

  useEffect(() => {
    if (!filterActive) {
      prevMatchesRef.current = null;
      prevCriteriaRef.current = null;
      // State hygiene only: the filterActive gate already makes the override invisible this render.
      setFilterAutoOpen((prev) => (prev.size === 0 ? prev : new Set()));
      return;
    }

    const criteriaChanged = prevCriteriaRef.current !== filterState;
    const prevMatches = prevMatchesRef.current;
    prevMatchesRef.current = matchedTopics;
    prevCriteriaRef.current = filterState;
    setFilterAutoOpen((existing) =>
      computeFilterAutoOpen(existing, prevMatches, matchedTopics, criteriaChanged));
  }, [filterActive, filterState, matchedTopics]);

  const rows = useMemo<SignalListRow[]>(() => {
    const out: SignalListRow[] = [];
    // Pass 1 — configured topic entries (ProcessImage AND Single) stay single-level groups (F5).
    for (const t of iface.topics ?? []) {
      const sigs = filteredTopicSignals.get(t.topic) ?? [];
      if (filterActive && sigs.length === 0) continue;   // hide empty groups while filtering
      out.push({ kind: 'group', topic: t.topic, total: t.signals?.length ?? 0, mode: t.mode });
      const open = isGroupOpen(topicKey(t.topic));
      const jsonMode = t.mode === 'Json';
      if (open) for (const s of sigs) out.push({ kind: 'signal', sig: s, topic: t.topic, jsonMode, mode: t.mode });
    }
    // Pass 2 — flat (interface-level) signals: the manually editable ones. For MQTT they are
    // emitted as the derived topic tree; every other protocol keeps the plain flat list.
    if (flatTree) {
      const visible = filterActive ? new Set(filteredFlatSignals) : null;
      const treeRows = flattenTopicTree(flatTree, {
        isOpen: (path) => isGroupOpen(treeKey(path)),
        isLeafVisible: visible ? (s) => visible.has(s) : undefined,
      });
      for (const r of treeRows) {
        out.push(r.kind === 'node'
          ? { kind: 'treeNode', path: r.path, label: r.label, depth: r.depth, count: r.count }
          : { kind: 'signal', sig: r.item, flat: true, depth: r.depth });
      }
    } else {
      for (const s of filteredFlatSignals) out.push({ kind: 'signal', sig: s, flat: true });
    }
    return out;
  }, [iface, filteredTopicSignals, filteredFlatSignals, filterActive, isGroupOpen, flatTree]);

  // ── Multi-selection over signals (bulk delete) ───────────────────────────
  // No checkboxes: plain click selects, Ctrl/Meta toggles, Shift spans a range. Shift+CLICK is
  // free to mean "range" because the row's Shift+DRAG only promotes to a drag past
  // SIGNAL_DRAG_THRESHOLD_PX — a stationary Shift+click never starts one. The trailing click of a
  // real drag is suppressed by the drag store and consumed here before it can alter the selection.
  const [selectedSignals, setSelectedSignals] = useState<ReadonlySet<string>>(() => new Set());
  const [selectionAnchor, setSelectionAnchor] = useState<string | null>(null);
  const [signalMenu, setSignalMenu] = useState<{ x: number; y: number; sig: ConnectInterfaceSignal } | null>(null);

  // Rendered order is what a range walks; keep it in a ref so the click handler stays stable and
  // the memoized rows do not re-render on every selection change.
  const rowsRef = useRef(rows);
  rowsRef.current = rows;

  // Drop keys the list no longer offers (delete, discovery, interface switch) so a bulk delete can
  // never act on a phantom. Same-instance return keeps this a no-op when nothing changed. The key
  // set spans BOTH containers — flat signals and every topic's signals.
  const liveSelectionKeys = useMemo(() => {
    const keys = (iface.signals ?? []).map(s => selectionKey(undefined, s.name));
    for (const t of iface.topics ?? []) {
      for (const s of t.signals ?? []) keys.push(selectionKey(t.topic, s.name));
    }
    return keys;
  }, [iface.signals, iface.topics]);
  useEffect(() => {
    setSelectedSignals((current) => pruneSelection(current, liveSelectionKeys) as ReadonlySet<string>);
  }, [liveSelectionKeys]);

  // Current selection + anchor in refs: the click handler must read them without becoming a new
  // function on every selection change (that would re-render every memoized row), and the two
  // state updates must happen SIDE BY SIDE. Setting the anchor from inside the selection updater
  // would be a side effect in a reducer — React may run it twice and drop the nested update.
  const selectedRef = useRef(selectedSignals);
  selectedRef.current = selectedSignals;
  const anchorRef = useRef(selectionAnchor);
  anchorRef.current = selectionAnchor;

  const handleSignalSelect = useCallback((
    sig: ConnectInterfaceSignal, e: React.MouseEvent, topic?: string,
  ) => {
    // A completed Shift+drag ends in a click on this row — that must not move the selection.
    if (consumeSignalDragClick()) return;
    e.currentTarget.closest<HTMLElement>('[data-rv-signal-list]')?.focus({ preventScroll: true });
    const result = applySelection(
      rowsRef.current, selectedRef.current, anchorRef.current,
      selectionKey(topic, sig.name), selectionIntent(e));
    setSelectedSignals(result.selected);
    setSelectionAnchor(result.anchor);
  }, []);

  // Right-click / long-press entry point. Opening the menu on a row OUTSIDE the current selection
  // reduces the selection to that row, so the confirm dialog can never name a count the user did
  // not mean to act on.
  const handleSignalContextMenu = useCallback((
    sig: ConnectInterfaceSignal, x: number, y: number, topic?: string,
  ) => {
    const key = selectionKey(topic, sig.name);
    if (!selectedRef.current.has(key)) {
      setSelectedSignals(new Set([key]));
      setSelectionAnchor(key);
    }
    setSignalMenu({ x, y, sig });
  }, []);

  /**
   * Delete every selected signal in ONE config write, across both containers.
   *
   * Deliberately not a loop over removeSignal(): N sequential REST round-trips would leave the
   * interface half-deleted if one fails midway, and each rewrites the whole config anyway. Flat
   * signals and topic-nested ProcessImage signals live in separate arrays, so both are patched in
   * the same request.
   *
   * Deleting inside a ProcessImage topic leaves the remaining byte offsets untouched — the image
   * keeps its holes. That is intentional: offsets come from the imported tag table and silently
   * repacking them would decode every following signal at the wrong address.
   */
  const handleBulkDelete = useCallback((keys: ReadonlySet<string>) => {
    const count = keys.size;
    const { flat, byTopic } = groupKeysByTopic(keys);
    const only = count === 1 ? parseSelectionKey([...keys][0]).name : null;
    const nested = count - flat.size;
    setConfirmAction({
      title: only ? `Delete signal '${only}'?` : `Delete ${count} signals?`,
      message: only
        ? `Removes '${only}' from interface '${iface.id}'. This can't be undone.`
        : `Removes ${count} selected signals from interface '${iface.id}'`
          + (nested > 0
            ? `, ${nested} of them from imported process-image topics — the remaining byte offsets stay as they are.`
            : '.')
          + " This can't be undone.",
      confirmLabel: only ? 'Delete signal' : `Delete ${count} signals`,
      onConfirm: () => {
        // plan-2025 F10: one atomic batch of `signal.remove` across both containers.
        const entries: Array<{ name: string; topic?: string }> = [...flat].map(name => ({ name }));
        for (const [topic, names] of byTopic) for (const name of names) entries.push({ name, topic });
        return removeSignals(iface.id, entries)
          .then(() => { setSelectedSignals(new Set()); setSelectionAnchor(null); })
          .catch((err) => console.error('[ConnectPanel] Failed to delete signals:', err));
      },
    });
  }, [iface]);

  const clearSelection = () => { setSelectedSignals(new Set()); setSelectionAnchor(null); };
  const handleListKeyDown = (e: React.KeyboardEvent<HTMLElement>) => {
    // React portal events bubble through this component too. Only keys from the
    // list's own DOM belong here; dialogs and menus retain their keyboard handling.
    const target = e.target as HTMLElement;
    if (e.defaultPrevented || !e.currentTarget.contains(target)
      || target.closest('input, textarea, select, [contenteditable]:not([contenteditable="false"]), [role="textbox"]')) return;
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'a') {
      e.preventDefault(); e.stopPropagation();
      const keys = rows.flatMap(row => row.kind === 'signal' ? [selectionKey(row.topic, row.sig.name)] : []);
      setSelectedSignals(new Set(keys)); setSelectionAnchor(keys[0] ?? null);
    } else if (e.key === 'Escape' && selectedSignals.size > 0) {
      e.preventDefault(); e.stopPropagation(); clearSelection();
    } else if ((e.key === 'Delete' || e.key === 'Backspace') && canRemoveSignals && selectedSignals.size > 0) {
      e.preventDefault(); e.stopPropagation(); handleBulkDelete(selectedSignals);
    }
  };
  const groupLabel = (topic: string) => {
    const settings = iface.topics?.find(t => t.topic === topic)?.sparkplug;
    const group = settings?.groupId || topic.split('/')[1] || topic;
    const edge = settings?.edgeNodeId || topic.split('/')[3];
    return edge && edge !== '+' ? `${group} / ${edge}` : group;
  };
  const removeGroup = (topic: string) => {
    const label = groupLabel(topic);
    const count = iface.topics?.find(t => t.topic === topic)?.signals?.length ?? 0;
    setConfirmAction({
      title: `Remove group '${label}'?`,
      message: `Remove group '${label}'? ${count} bound signals are removed with it.`,
      confirmLabel: 'Remove group',
      onConfirm: async () => {
        setActionError(null);
        try {
          // Same interface patch as deleting a topic in EditInterfaceDialog. Read the
          // latest list at confirmation so unrelated groups are preserved.
          const current = getConnectSnapshot().interfaces.find(i => i.id === iface.id);
          if (!current) throw new Error(`Interface '${iface.id}' is no longer available.`);
          await updateInterface(iface.id, { topics: (current.topics ?? []).filter(t => t.topic !== topic) });
        } catch (error) {
          setActionError(error instanceof Error ? error.message : String(error));
        }
      },
    });
  };

  const rowVirtualizer = useVirtualizer({
    count: rows.length,
    getScrollElement: () => scrollRef.current,
    // Group AND tree-node rows share GROUP_ROW_HEIGHT — the virtualizer's height assumption must
    // hold for every non-signal row.
    estimateSize: (i) => (rows[i].kind === 'signal' ? SIGNAL_ROW_HEIGHT : GROUP_ROW_HEIGHT),
    overscan: 12,
  });

  // Scroll-offset persistence (plan-344 Phase 3.4). Closing the ConnectPanel
  // unmounts this view including the scroll container, so without this the list
  // silently jumped back to the top on every reopen while filter and collapse
  // state were restored — an inconsistency the user reads as a bug.
  // Restore once per interface, after the virtualizer has laid out its rows.
  const scrollRestoredRef = useRef<string | null>(null);
  useEffect(() => {
    const el = scrollRef.current;
    if (!el || scrollRestoredRef.current === iface.id) return;
    scrollRestoredRef.current = iface.id;
    const offset = loadSignalScroll(iface.id);
    if (offset > 0) el.scrollTop = offset;
  }, [iface.id, rows.length]);

  const handleListScroll = useCallback(
    (e: React.UIEvent<HTMLDivElement>) => saveSignalScroll(iface.id, e.currentTarget.scrollTop),
    [iface.id],
  );

  // CONNECT signals linked to model components (planner signal linking) → node path
  // + slot per source. The manager rebuilds the full Map and all row arrays on every
  // call, so keep it on the same structural/model-change cadence as `binding` above
  // instead of repeating it on the 200-ms live-value render tick.
  const linksBySource = useMemo(
    () => viewer.signalBindingManager?.getLinksForSource() ?? EMPTY_LINKS,
    [viewer, allSignals, signalStore],
  );

  const facetCount = activeFilterCount(filterState);
  const toggleType = useCallback((k: PlcTypeKind) => {
    setFilterState((prev) => {
      const types = new Set(prev.types);
      if (types.has(k)) types.delete(k); else types.add(k);
      return { ...prev, types };
    });
  }, []);
  const resetFilter = useCallback(() => setFilterState(emptySignalFilterState()), []);

  // Historian overview: how many signals of this interface carry the Record flag.
  // Rendered as a header counter (same vocabulary as Auto/Linked) that toggles the
  // `recorded` facet — one glance answers "what are we actually recording?".
  const recordedCount = useMemo(() => {
    let n = 0;
    for (const t of iface.topics ?? []) for (const s of t.signals ?? []) if (s.record === true) n++;
    for (const s of iface.signals ?? []) if (s.record === true) n++;
    return n;
  }, [iface]);

  const couplingCounter = (kind: 'auto' | 'manual', count: number, tip: string) => (
    <Tooltip title={tip}>
      <Button size="small" aria-pressed={filterState.binding === kind}
        onClick={() => setFilterState(p => ({ ...p, binding: p.binding === kind ? 'all' : kind }))}
        sx={{ fontSize: FS.label, textTransform: 'none', py: 0.25, px: 0.5,
          color: filterState.binding === kind ? ACCENT : INK_MID,
          bgcolor: filterState.binding === kind ? ACCENT_TINT : 'transparent' }}>
        {kind === 'auto' ? 'Used by model' : 'Linked in Planner'}: {count}
      </Button>
    </Tooltip>
  );

  const activeFilters = [
    filterState.text && `Search: ${filterState.text}`,
    filterState.types.size > 0 && `Type: ${[...filterState.types].join(', ')}`,
    filterState.active !== 'all' && `Activity: ${filterState.active}`,
    filterState.connected !== 'all' && `Connection: ${filterState.connected}`,
    filterState.binding !== 'all' && `Model: ${filterState.binding === 'auto' ? 'Used by model' : filterState.binding === 'manual' ? 'Linked in Planner' : 'Unbound'}`,
    filterState.recorded !== 'all' && 'Historian: Recorded',
  ].filter(Boolean).join(' \u00b7 ');
  const showSparkplugEmpty = sparkplug && !loading && !filterActive && allSignals.length === 0;
  // Empty configured topics still contribute group rows. They must not suppress the
  // general empty hint and its primary action on non-Sparkplug interfaces.
  const showSignalHint = !showSparkplugEmpty && (rows.length === 0 || (!sparkplug && allSignals.length === 0));

  return (
    // flex-basis auto (not 0%): the wrapper is content-sized with a maxHeight cap,
    // so this list must contribute its natural height — basis 0% would collapse it.
    // minHeight 0 keeps it shrinkable when the wrapper's cap kicks in.
    <Box data-rv-signal-list tabIndex={0} role="region" aria-label="Signal list" onKeyDown={handleListKeyDown}
      sx={{ px: 0, pb: compact ? 0 : 1, flex: '1 1 auto', minHeight: 0, minWidth: 0, display: 'flex', flexDirection: 'column' }}>
      <Box data-testid="connect-signals-header" sx={{ display: 'flex', flexDirection: 'column', minWidth: 0, gap: 0.5, py: compact ? 0 : 0.5, flexShrink: 0 }}>
        <Box data-testid="connect-signals-toolbar" sx={{ display: 'flex', alignItems: 'center', flexWrap: compact ? 'nowrap' : 'wrap', minWidth: 0, gap: 0.5 }}>
          <Typography noWrap={compact} title={focus ? `${iface.id} · Signals (${allSignals.length})` : `Signals (${allSignals.length})`}
            sx={{ fontSize: FS.body, color: INK_MID, flex: compact ? '0 1 auto' : 1, minWidth: 0 }}>{focus && `${iface.id} · `}Signals ({allSignals.length})</Typography>
          <MappingChip iface={iface} />
          {onToggleFocus && <Button size="small" aria-label="Focus signals" aria-pressed={focus} onClick={onToggleFocus}
            sx={{ minWidth: 0, flexShrink: 0, px: 0.5, fontSize: FS.label, ...(compact ? COMPACT_ACTION_SX : {}) }}>&#10530;</Button>}
          <Button size="small" aria-label={facetCount > 0 ? `Filter signals (${facetCount} active)` : 'Filter signals'}
            aria-haspopup="dialog" aria-expanded={!!filterAnchor}
            onClick={(e) => setFilterAnchor(e.currentTarget)} startIcon={<FilterList sx={{ fontSize: ICON_SIZE.sm }} />}
            sx={{ fontSize: FS.label, textTransform: 'none', whiteSpace: 'nowrap', minWidth: 0, flexShrink: 0,
              px: compact ? 0.5 : undefined, color: facetCount > 0 ? ACCENT : INK_MID, ...(compact ? COMPACT_ACTION_SX : {}) }}>
            Filters{facetCount > 0 ? ` (${facetCount})` : ''}
          </Button>
          <IconButton size="small" aria-label={`Signal options for '${iface.id}'`} aria-haspopup="menu" aria-expanded={!!optionsAnchor}
            onClick={e => setOptionsAnchor(e.currentTarget)} sx={compact ? { p: 0.25 } : undefined}>
            <MoreVert sx={{ fontSize: ICON_SIZE.md }} />
          </IconButton>
        </Box>
        {compact && <TextField size="small" placeholder="Search signals" value={filterState.text}
          onChange={event => setFilterState(previous => ({ ...previous, text: event.target.value }))}
          slotProps={{ htmlInput: { 'aria-label': 'Search signals' } }}
          sx={{ width: '100%', minWidth: 120, '& .MuiInputBase-input': { fontSize: FS.label, py: 0.5 } }} />}
      </Box>
      {selectedSignals.size >= 2 && (
        <Box role="toolbar" aria-label="Signal selection" sx={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 0.5, py: compact ? 0 : 0.25, flexShrink: 0 }}>
          <Typography sx={{ fontSize: FS.label, color: INK_MID }}>{selectedSignals.size} selected ·</Typography>
          <Button size="small" variant="text" disabled={!canRemoveSignals} onClick={() => handleBulkDelete(selectedSignals)} sx={{ ...COMPACT_ACTION_SX, minWidth: 0, textTransform: 'none', color: INK_HIGH }}>Delete…</Button>
          <Typography sx={{ fontSize: FS.label, color: INK_MID }}>·</Typography>
          <Button size="small" variant="text" onClick={clearSelection} sx={{ ...COMPACT_ACTION_SX, minWidth: 0, textTransform: 'none', color: INK_HIGH }}>Clear</Button>
          <Typography sx={{ fontSize: FS.label, color: INK_MID }}>Shift/Ctrl+click to select several</Typography>
        </Box>
      )}
      {actionError && <Alert severity="error" onClose={() => setActionError(null)}>{actionError}</Alert>}
      {legacySparkplug && <Typography role="note" sx={{ fontSize: FS.label, color: INK_MID }}>Move to a Sparkplug B interface</Typography>}
      {!compact && allSignals.length > 0 && (
        <Box sx={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 0.5, pb: 0.5, flexShrink: 0 }}>
          {couplingCounter('auto', binding.autoCount, 'Signals used by a model component, coupled by signal name.')}
          {couplingCounter('manual', binding.manualCount, 'Signals manually linked to a placed element in the Planner.')}
        </Box>
      )}
      {filterActive && (
        <Box sx={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 0.5, pb: 0.5, flexShrink: 0 }}>
          <Typography sx={{ fontSize: FS.label, color: INK_MID, overflowWrap: 'anywhere', flex: 1 }}>{activeFilters}</Typography>
          <Button size="small" onClick={resetFilter} sx={{ fontSize: FS.label, textTransform: 'none' }}>Clear filters</Button>
        </Box>
      )}
      <Menu anchorEl={optionsAnchor} open={!!optionsAnchor} onClose={() => setOptionsAnchor(null)}>
        {canBrowse && <MenuItem onClick={() => { setOptionsAnchor(null); browse(); }} sx={{ fontSize: FS.body }}>Browse signals…</MenuItem>}
        <MenuItem role="menuitemcheckbox" aria-checked={indicatorOn}
          aria-label={indicatorOn ? 'Hide active/stale indicators' : 'Show active/stale indicators'}
          onClick={() => { setOptionsAnchor(null); setSignalActivityIndicator(!indicatorOn); }} sx={{ fontSize: FS.body }}>
          <Check sx={{ fontSize: ICON_SIZE.sm, visibility: indicatorOn ? 'visible' : 'hidden', mr: 1 }} />
          Activity indicators
        </MenuItem>
        {recordedCount > 0 && (
          <MenuItem role="menuitemcheckbox" aria-checked={filterState.recorded === 'recorded'}
            onClick={() => { setOptionsAnchor(null); setFilterState(p => ({ ...p, recorded: p.recorded === 'recorded' ? 'all' : 'recorded' })); }} sx={{ fontSize: FS.body }}>
            Recorded in historian: {recordedCount}
          </MenuItem>
        )}
      </Menu>

      <SignalFilterPopover
        anchorEl={filterAnchor}
        onClose={() => setFilterAnchor(null)}
        filterState={filterState}
        setFilterState={setFilterState}
        toggleType={toggleType}
        onReset={resetFilter}
      />

      <Box
        ref={scrollRef}
        className={RV_SCROLL_CLASS}
        onScroll={handleListScroll}
        // basis auto: contributes the virtualized total height so the expanded
        // wrapper can content-size; shrinks (and scrolls) when the cap applies.
        sx={{ flex: '1 1 auto', minHeight: 0, overflow: 'auto', position: 'relative' }}
      >
        {showSparkplugEmpty && (
          <Box sx={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-start', gap: 0.5, py: compact ? 0.5 : 1, px: 0 }}>
            <Button size="small" variant="contained" onClick={() => browse()} sx={{ fontSize: FS.label, textTransform: 'none' }}>Browse signals…</Button>
            <Typography sx={{ fontSize: FS.label, color: INK_MID }}>
              Lists every Sparkplug group on this broker from its BIRTH messages. A group is created when you add signals.
            </Typography>
            <AddActionButton label="Add Sparkplug B group…" align="center" variant="primary" onClick={() => setCreateSparkplug(true)} />
          </Box>
        )}
        {showSignalHint && (
          <Box sx={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-start', gap: 0.5, py: compact ? 0.5 : 1, px: 0 }}>
            {loading && <CircularProgress size={ICON_SIZE.md} aria-label="Loading signals" />}
            <Typography role="status" sx={{ fontSize: FS.body, color: INK_MID }}>
              {loading ? 'Loading signals...' : allSignals.length > 0 || filterActive ? 'No matching signals.' : 'No signals configured.'}
            </Typography>
            {/* Filled only when the interface really has no signals (plan-2701 review fix 5). */}
            {!sparkplug && !loading && allSignals.length === 0 && addSignalWays.length > 0 && (
              <AddSignalAction ways={addSignalWays} empty />
            )}
          </Box>
        )}
        {rows.length > 0 && (
          <Box sx={{ height: rowVirtualizer.getTotalSize(), width: '100%', position: 'relative' }}>
            {rowVirtualizer.getVirtualItems().map((vRow) => {
              const row = rows[vRow.index];
              const base = {
                position: 'absolute' as const,
                top: 0,
                left: 0,
                width: '100%',
                transform: `translateY(${vRow.start}px)`,
                display: 'flex',
                alignItems: 'center',
              };

              if (row.kind === 'group') {
                const open = isGroupOpen(topicKey(row.topic));
                const sparkplugGroup = sparkplug && row.mode === 'SparkplugB';
                return (
                  <Box
                    key={vRow.key}
                    role={sparkplugGroup ? 'group' : undefined}
                    aria-label={sparkplugGroup ? groupLabel(row.topic) : undefined}
                    onClick={() => toggleGroup(topicKey(row.topic))}
                    sx={{ ...base, height: GROUP_ROW_HEIGHT, gap: 0.25, px: 0, cursor: 'pointer', '&:hover': { bgcolor: ROW_HOVER } }}
                  >
                    {open ? <ExpandLess sx={{ fontSize: ICON_SIZE.sm }} /> : <ExpandMore sx={{ fontSize: ICON_SIZE.sm }} />}
                    <Typography title={row.topic} sx={{ fontSize: FS.label, lineHeight: 1.4, color: INK_MID, ...(row.topic.includes('/') ? CODE_SX : {}), flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                      {sparkplugGroup ? groupLabel(row.topic) : row.topic}
                    </Typography>
                    {row.mode && (
                      <Typography sx={{ fontSize: FS.label, lineHeight: 1.4, color: INK_LOW, whiteSpace: 'nowrap', flexShrink: 0 }}>
                        {sparkplugGroup ? 'read-only' : row.mode === 'SparkplugB' ? 'Sparkplug B' : row.mode}
                      </Typography>
                    )}
                    {/* plan-457: transport settings of the topic (mode / encoding /
                        publish interval) — signals stay untouched by this editor. */}
                    <Tooltip title="Topic settings (mode, encoding, publish interval)" disableInteractive>
                      <IconButton
                        size="small"
                        aria-label={`Topic settings for '${row.topic}'`}
                        aria-haspopup={sparkplugGroup ? 'menu' : undefined}
                        aria-expanded={sparkplugGroup ? groupMenu?.topic === row.topic : undefined}
                        onClick={(e) => { e.stopPropagation(); if (sparkplugGroup) setGroupMenu({ anchor: e.currentTarget, topic: row.topic }); else setTopicEditor(row.topic); }}
                        sx={{ p: 0.25 }}
                      >
                        <Settings sx={{ fontSize: ICON_SIZE.xs, color: INK_MID }} />
                      </IconButton>
                    </Tooltip>
                    <Typography sx={{ fontSize: FS.label, color: INK_LOW, ...NUMERIC_SX, whiteSpace: 'nowrap' }}>{sparkplugGroup ? `${row.total} ${row.total === 1 ? 'signal' : 'signals'}` : row.total}</Typography>
                  </Box>
                );
              }

              // Derived MQTT topic level — same row as a topic group plus depth indentation, so the
              // virtualizer keeps one height for every non-signal row.
              if (row.kind === 'treeNode') {
                const open = isGroupOpen(treeKey(row.path));
                return (
                  <Box
                    key={vRow.key}
                    data-rv-depth={row.depth}
                    onClick={() => toggleGroup(treeKey(row.path))}
                    sx={{ ...base, height: GROUP_ROW_HEIGHT, gap: 0.25, pr: 0, pl: row.depth, cursor: 'pointer', '&:hover': { bgcolor: ROW_HOVER } }}
                  >
                    {open ? <ExpandLess sx={{ fontSize: ICON_SIZE.sm }} /> : <ExpandMore sx={{ fontSize: ICON_SIZE.sm }} />}
                    <Typography title={row.path} sx={{ fontSize: FS.label, lineHeight: 1.4, color: INK_MID, ...(row.path.includes('/') ? CODE_SX : {}), flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                      {row.label}
                    </Typography>
                    <Typography sx={{ fontSize: FS.label, color: INK_LOW, ...NUMERIC_SX }}>{row.count}</Typography>
                  </Box>
                );
              }

              const sig = row.sig;
              const plcType = sig.type;
              const direction: 'input' | 'output' = plcType.startsWith('PLCOutput') ? 'output' : 'input';
              // Leading "in model" icon when a model signal shares this symbol name
              // (auto coupling). No icon otherwise (manual links show the trailing
              // LinkIcon instead; pure interface symbols show neither).
              const inModel = binding.kind.get(sig.name) === 'auto';
              // Live value and activity are NOT derived here any more (plan-344
              // Phase 1) — the row owns both, so this body stays off the value bus.
              // Linked target(s): nearest owner's leaf name · slot (+N), plus the
              // path to navigate to on click. Undefined when the signal is unlinked.
              const links = linksBySource.get(sig.name);
              const firstLink = links?.[0];
              const linkedLabel = firstLink
                ? `${firstLink.path.split('/').filter(Boolean).pop() ?? firstLink.path} · ${firstLink.slot}${links!.length > 1 ? ` (+${links!.length - 1})` : ''}`
                : undefined;
              return (
                <Box
                  key={vRow.key}
                  sx={{ ...base, height: SIGNAL_ROW_HEIGHT }}
                >
                  <SignalRowItem
                    sig={sig}
                    direction={direction}
                    plcType={plcType}
                    inModel={inModel}
                    hasTopics={hasTopics}
                    depth={row.depth}
                    viewer={viewer}
                    indicatorOn={indicatorOn}
                    hideAddress={row.jsonMode}
                    linkedLabel={linkedLabel}
                    linkedPath={firstLink?.path}
                    onEdit={manualEdit ? handleEditSignal : undefined}
                    onDelete={canRemoveSignals ? handleDeleteSignal : undefined}
                    selected={selectedSignals.has(selectionKey(row.topic, sig.name))}
                    onSelect={handleSignalSelect}
                    onContextMenu={canRemoveSignals ? handleSignalContextMenu : undefined}
                    onBridge={handleBridgeSignal}
                    onRecordChange={handleRecordChange}
                    topic={row.topic}
                    mode={row.mode}
                    interfaceId={iface.id}
                    recordPending={recordPending.has(`${row.topic ?? '__flat__'}\u0000${sig.name}\u0000${sig.protocolAddress}`)}
                    limitExceeded={overLimitSignalNames.has(sig.name)}
                  />
                </Box>
              );
            })}
          </Box>
        )}
        {/* R-ADD (a), plan-2701: the signals' add sits at the end of their list. It follows the
            interface's signals, not the rows a filter leaves visible (review fix 5). */}
        {sparkplug && !showSparkplugEmpty && <AddActionButton label="Add Sparkplug B group…" align="center"
          variant={allSignals.length === 0 ? 'primary' : 'outline'} onClick={() => setCreateSparkplug(true)} />}
        {!sparkplug && allSignals.length > 0 && addSignalWays.length > 0 && <AddSignalAction ways={addSignalWays} />}
      </Box>

      <Menu anchorEl={groupMenu?.anchor ?? null} open={groupMenu !== null} onClose={() => setGroupMenu(null)}>
        <MenuItem sx={{ fontSize: FS.body }} onClick={() => {
          const topic = groupMenu!.topic;
          setGroupMenu(null);
          browse(iface.topics?.find(t => t.topic === topic)?.sparkplug?.groupId || topic.split('/')[1]);
        }}>Browse this group…</MenuItem>
        <MenuItem sx={{ fontSize: FS.body }} onClick={() => { setTopicEditor(groupMenu!.topic); setGroupMenu(null); }}>Topic settings…</MenuItem>
        <MenuItem sx={{ fontSize: FS.body }} onClick={() => {
          const topic = groupMenu!.topic;
          const keys = (iface.topics?.find(t => t.topic === topic)?.signals ?? []).map(s => selectionKey(topic, s.name));
          setSelectedSignals(new Set(keys)); setSelectionAnchor(keys[0] ?? null); setGroupMenu(null);
        }}>Select all signals in this group</MenuItem>
        <MenuItem sx={{ fontSize: FS.body, color: ISA_RED }} onClick={() => { removeGroup(groupMenu!.topic); setGroupMenu(null); }}>Remove group…</MenuItem>
      </Menu>
      {createSparkplug && <MqttTopicEditDialog open interfaceId={iface.id} topic={null} createSparkplug onClose={() => setCreateSparkplug(false)} />}

      {/* Topic transport settings: mode / encoding / publish interval (plan-457). */}
      {topicEditor !== null && (
        <MqttTopicEditDialog
          open
          interfaceId={iface.id}
          topic={(iface.topics ?? []).find(t => t.topic === topicEditor) ?? null}
          onClose={() => setTopicEditor(null)}
        />
      )}


      {/* Manual add/edit-signal dialog (generic — rendered from the gateway's per-type schema). */}
      {signalDialog && (
        <Suspense fallback={null}>
          <SignalEditDialog
            open
            onClose={() => setSignalDialog(null)}
            iface={iface}
            schema={signalDialog.topic === undefined ? editorSchema : schema}
            editSignal={signalDialog.sig}
            isBound={signalDialog.sig ? binding.kind.has(signalDialog.sig.name) : false}
            topic={signalDialog.topic}
            mode={signalDialog.mode}
          />
        </Suspense>
      )}

      <Snackbar open={recordError !== null} autoHideDuration={6000} onClose={() => setRecordError(null)}>
        <Alert severity="error" variant="filled" onClose={() => setRecordError(null)}>
          Historian recording could not be updated: {recordError}
        </Alert>
      </Snackbar>

      {/* Row action menu — right-click on the desktop, long-press on touch. Anchored to the
          pointer, not to the row, so it also works for a long-press in a virtualized list. */}
      <Menu
        open={signalMenu !== null}
        onClose={() => setSignalMenu(null)}
        anchorReference="anchorPosition"
        anchorPosition={signalMenu ? { top: signalMenu.y, left: signalMenu.x } : undefined}
        slotProps={{ list: { dense: true, sx: { py: 0.5 } } }}
      >
        <MenuItem
          sx={{ fontSize: FS.body, gap: 1, color: ISA_RED }}
          onClick={() => {
            // handleSignalContextMenu already guarantees the clicked row is IN the selection, so
            // the current selection is exactly what the menu label promised.
            const keys = selectedSignals;
            setSignalMenu(null);
            if (keys.size > 0) handleBulkDelete(keys);
          }}
        >
          <Delete sx={{ fontSize: ICON_SIZE.sm }} />
          {selectedSignals.size > 1 ? `Delete ${selectedSignals.size} signals…` : 'Delete signal…'}
        </MenuItem>
        {selectedSignals.size > 1 && (
          <MenuItem
            sx={{ fontSize: FS.body, gap: 1 }}
            onClick={() => { setSignalMenu(null); setSelectedSignals(new Set()); setSelectionAnchor(null); }}
          >
            Clear selection ({selectedSignals.size})
          </MenuItem>
        )}
      </Menu>

      {/* Signal-delete confirmation. */}
      <ConfirmActionDialog action={confirmAction} onClose={() => setConfirmAction(null)} />
    </Box>
  );
}
