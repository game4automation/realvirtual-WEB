// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import { ActionSegment } from '../action-group';
import { connectWriteResyncResults } from '../connect-state';
import type { ConnectWriteHealth } from '../connect-types';
import { interfaceSignalCount } from './connect-panel-parts';
import { useState, useSyncExternalStore, useCallback, useEffect } from 'react';
import { Box, Typography, IconButton, Button, ButtonBase, TextField, Divider, Chip, MenuItem, Menu, Tooltip, Alert, Popover } from '@mui/material';
import { Delete, Edit, ExpandMore, ExpandLess, Search, Upload, SwapHoriz, MoreVert, PowerSettingsNew, WarningAmber } from '@mui/icons-material';
import { CODE_SX, DIVIDER, FS, ICON_SIZE, INK_LOW, INK_MID, MONO, NUMERIC_SX, ON_ACCENT, ROW_HOVER } from '../shared-sx';
import { getConnectSnapshot, subscribeConnectStore, isModelManagedInterfaceType, MODEL_MANAGED_INTERFACE_HINT, humanizeConnectError, humanizeConnectWorkerStatus } from '../connect-state';
import type { ConnectInterface, ConnectState, ConnectSignalIssue } from '../connect-types';
import { ISA_GREEN, ISA_RED, ISA_AMBER } from '../isa-colors';
import { interfaceEndpointLabel, interfaceTypeLabel } from '../connect-panel-shared';
import { clearWriteGateReadOnly } from '../connect-write-gate-store';
import { canBrowseInterface, MIRROR_BADGE_SX, SignalIssueBadge, SignalLimitNotice } from './connect-panel-parts';
import { parseNvlTelegramDetails } from './nvl-telegram-details';
import { NvlTelegrams } from './NvlTelegrams';


// ── Status helpers ─────────────────────────────────────────────────────

/**
 * Display state of the gateway connection. `unreachable` overrides a nominal
 * 'connected': the /status poll has been failing, so the panel must not keep
 * claiming a live link (status truthfulness — never a green lie).
 */
export function statusDisplay(
  state: ConnectState,
  unreachable: boolean,
  gatewaySetupNeeded: boolean,
): { color: string; label: string; warn: boolean } {
  if (state === 'connected' && unreachable) {
    return { color: ISA_AMBER, label: 'Gateway unreachable', warn: true };
  }
  if (state === 'error' && gatewaySetupNeeded) {
    // Never-linked is the CONNECT acquisition moment, not a fault — neutral
    // status; amber stays reserved for a live link that broke (unreachable).
    return { color: INK_MID, label: 'Not connected', warn: false };
  }
  switch (state) {
    case 'connected': return { color: INK_MID, label: 'Gateway connected', warn: false };
    case 'connecting': return { color: INK_MID, label: 'Connecting...', warn: false };
    case 'error': return { color: ISA_RED, label: 'Error', warn: true };
    default: return { color: INK_MID, label: 'Disconnected', warn: false };
  }
}

function isWorkerWarning(status: string | undefined): boolean {
  return status === 'Unreachable' || status === 'SignalLimitExceeded'
    || status === 'WaitingForDocument' || status === 'LicenseRequired';
}

/** Connection state belongs to the status cell, independently of enablement. */
export function interfaceStatusColor(status: string | undefined, enabled: boolean): string {
  if (!enabled) return INK_LOW;
  switch (status) {
    case 'Connected': return ISA_GREEN;
    case 'Error': return ISA_RED;
    default: return isWorkerWarning(status) ? ISA_AMBER : INK_MID;
  }
}

/** Filled toggle surface reflects the actual connection state and enablement. */
export function interfacePowerColor(status: string | undefined, enabled: boolean): string {
  if (!enabled) return ISA_RED;
  switch (status) {
    case 'Connected': return ISA_GREEN;
    case 'Connecting':
    case 'Reconnecting': return ISA_AMBER;
    default: return ISA_RED;
  }
}

/**
 * Visible per-interface enablement and worker status, independent of the gateway connection.
 */
export function interfaceStatusShort(status: string | undefined, enabled: boolean): string {
  if (!enabled) return 'Disabled';
  if (status === 'Connecting' || status === 'Reconnecting') return 'Connecting...';
  return status ? humanizeConnectWorkerStatus(status) : 'Unknown';
}

// ── InterfaceCard ──────────────────────────────────────────────────────

/**
 * One interface row of the panel. Exported since plan-562 so the "Writes
 * blocked" chip — the only way back from a "Read only, don't ask again" — can be
 * asserted without rendering the whole panel.
 */
export function InterfaceCard({
  iface,
  writeHealth,
  details,
  status,
  statusError,
  signalIssues,
  overLimitSignals,
  licenseLimit,
  expanded,
  onToggle,
  onSetEnabled,
  onBrowse,
  onImport,
  onEdit,
  onDelete,
  onMirror,
  mirrorRole,
  writesBlocked,
  dense = false,
  focusHidden = false,
  mappingInSignalList = false,
}: {
  dense?: boolean;
  focusHidden?: boolean;
  /** The signal list for this interface shows the same reconcile report in its MappingChip. */
  mappingInSignalList?: boolean;
  iface: ConnectInterface;
  writeHealth?: ConnectWriteHealth;
  details?: unknown;
  status?: string;
  statusError?: string;
  /** Per-signal gateway diagnostics — signals that can never receive values (see SignalIssueBadge). */
  signalIssues?: readonly ConnectSignalIssue[];
  overLimitSignals: readonly string[];
  licenseLimit?: number | null;
  expanded: boolean;
  onToggle: () => void;
  onSetEnabled: (enabled: boolean) => void;
  onBrowse: () => void;
  onImport: () => void;
  onEdit: () => void;
  onDelete: () => void;
  /** One-click mirror to a sink type (plan-257) — undefined hides the button (older gateway).
   *  `topicPrefix` is supplied for MQTT only (plan-353 F10); SHM ignores it. */
  onMirror?: (targetType: 'MQTT' | 'SHM', topicPrefix?: string) => void;
  /** Mirror rules referencing this interface (plan-353 F11) — drives the badges. */
  mirrorRole?: { isSource: boolean; isTarget: boolean };
  /**
   * The user answered "Read only, don't ask again" for this interface (plan-562
   * F8). The chip is the WAY BACK from that answer — a decision the overlay can
   * no longer ask about must stay visible and reversible somewhere.
   */
  writesBlocked?: boolean;
}) {
  // Per-interface actions share one menu beside the keyboard-operable identity row.
  const connectSnapshot = useSyncExternalStore(subscribeConnectStore, getConnectSnapshot);
  const reconcileProblemCount = connectSnapshot.reconcileReports?.[iface.id]?.entries.filter(entry => !['mapped', 'plc-only'].includes(entry.category)).length ?? 0;
  const writeResyncResults = useSyncExternalStore(connectWriteResyncResults.subscribe, connectWriteResyncResults.getSnapshot);
  const resyncResult = writeResyncResults[iface.id];
  const [holdNotice, setHoldNotice] = useState<string | null>(null);
  useEffect(() => {
    const outcome = writeHealth?.holdOutcome;
    if (writeHealth?.lastResyncReason === 'viewer-reconcile' || resyncResult === 'Resync triggered') {
      setHoldNotice(null);
      return;
    }
    setHoldNotice(outcome === 'timeout'
      ? 'Write reconciliation timed out; CONNECT released the held values.'
      : outcome === 'legacy-fallback'
        ? 'The viewer did not support write reconciliation; CONNECT released the held values after the legacy delay.' : null);
    const timer = setTimeout(() => setHoldNotice(null), 30_000);
    return () => clearTimeout(timer);
  }, [writeHealth?.holdOutcome, writeHealth?.lastResyncReason, resyncResult]);
  const [menuAnchor, setMenuAnchor] = useState<HTMLElement | null>(null);
  const closeMenu = useCallback(() => setMenuAnchor(null), []);

  // MQTT mirror prefix popover (plan-353 F10) — own state, unrelated to the
  // Excel-import prefix elsewhere in this file.
  const [prefixAnchor, setPrefixAnchor] = useState<HTMLElement | null>(null);
  const [topicPrefix, setTopicPrefix] = useState('');
  const closePrefix = useCallback(() => setPrefixAnchor(null), []);
  const confirmPrefixMirror = useCallback(() => {
    setPrefixAnchor(null);
    onMirror?.('MQTT', topicPrefix);
    setTopicPrefix('');
  }, [onMirror, topicPrefix]);

  /** A sink cannot mirror into itself, and an older gateway hides the action. */
  const canMirror = !!onMirror && iface.type !== 'MQTT' && iface.type !== 'SHM';
  /** FMI (plan-498): realvirtual WEB owns this interface — no edit, enable or browse here. */
  const modelManaged = isModelManagedInterfaceType(iface.type);
  const showMappingInCard = !mappingInSignalList || modelManaged;
  // Browse-action visibility: driven by the gateway's own signal schema (supportsDiscovery ⟺ the
  // worker implements IDiscoveryCapable). Older gateways without a schema fall back to the previous
  // hardcoded discovery-capable type list.
  // CODESYS NVL is cyclic and connectionless: nothing to browse, its lists come from the .gvl import.
  const canBrowse = canBrowseInterface(iface.type) && iface.udp?.framing !== 'CodesysNvl';

  // Extract display info based on interface type (shared, testable helper).
  const endpoint = interfaceEndpointLabel(iface);
  const statusErrorText = statusError ? humanizeConnectError(statusError) : undefined;
  const statusShort = interfaceStatusShort(status, iface.enabled);
  const statusColor = interfaceStatusColor(status, iface.enabled);
  const workerProblem = iface.enabled && (status === 'Error' || isWorkerWarning(status));
  const powerColor = interfacePowerColor(status, iface.enabled);
  const telegrams = expanded && iface.type === 'Udp' && iface.udp?.framing === 'CodesysNvl'
    ? parseNvlTelegramDetails(details) : undefined;

  const writeSummary = writeHealth && (!dense || writeHealth.failedWrites > 0 || (writeHealth.refusedWrites ?? 0) > 0 || !!holdNotice) && (
    <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.5, px: 0, minWidth: 0, flex: focusHidden ? 1 : undefined }}>
      <Typography noWrap={dense} title={`Writes: resyncs ${writeHealth.resyncCount} failed ${writeHealth.failedWrites} refused ${writeHealth.refusedWrites ?? 0}`}
        sx={{ fontSize: FS.label, fontFamily: MONO, minWidth: 0 }}>
        Writes: resyncs {writeHealth.resyncCount} failed {writeHealth.failedWrites} refused {writeHealth.refusedWrites ?? 0}
      </Typography>
      <ActionSegment title="Resync inputs" label="Resync inputs" command={{ id: 'connect.interfaceResyncWrites', args: () => ({ interfaceId: iface.id }) }} />
      {resyncResult && <Typography role="status" noWrap={dense} sx={{ fontSize: FS.label }}>{resyncResult}</Typography>}
    </Box>
  );

  return (
    <Box sx={{ display: focusHidden && !workerProblem && !reconcileProblemCount && !statusError && !signalIssues?.length && !writesBlocked && !holdNotice && !resyncResult && !writeHealth?.failedWrites && !writeHealth?.refusedWrites ? 'none' : 'block', borderBottom: `1px solid ${DIVIDER}`, minWidth: 0 }}>
      {!focusHidden && writeSummary}
      {writeHealth && holdNotice && <Alert severity="warning">{holdNotice}</Alert>}
      <Box sx={{ display: 'flex', alignItems: 'center', flexWrap: 'nowrap', gap: 0.5, px: 0, py: dense ? 0 : 0.5, minWidth: 0,
        '& > .MuiChip-root': { minWidth: 0, flexShrink: 1 } }}>
        <Tooltip title={iface.enabled ? 'Disable' : 'Enable'}>
          <Box component="span" sx={{ display: 'flex', flexShrink: 0 }}>
            <IconButton
              size="small"
              disabled={modelManaged}
              aria-pressed={iface.enabled}
              aria-label={`${iface.enabled ? 'Disable' : 'Enable'} ${interfaceTypeLabel(iface)} ${iface.id}`}
              onClick={(e) => { e.stopPropagation(); onSetEnabled(!iface.enabled); }}
              data-testid="connect-interface-power"
              sx={{ flexShrink: 0, width: 24, height: 24, p: 0, borderRadius: 1, backgroundColor: powerColor, color: ON_ACCENT,
                '&:hover': { backgroundColor: powerColor, filter: 'brightness(0.9)' },
                '&.Mui-disabled': { backgroundColor: powerColor, color: ON_ACCENT },
                '&.Mui-focusVisible': { outline: '2px solid', outlineColor: 'primary.main' } }}
            >
              <PowerSettingsNew sx={{ fontSize: ICON_SIZE.sm }} />
            </IconButton>
          </Box>
        </Tooltip>
        <ButtonBase
          aria-label={`Interface '${iface.id}'`}
          aria-expanded={expanded}
          onClick={onToggle}
          sx={{ display: 'flex', alignItems: 'center', flexWrap: 'nowrap', gap: 0.5, flex: 1, minWidth: 0, textAlign: 'left', cursor: 'pointer',
            py: 0.25, '&:hover': { bgcolor: ROW_HOVER },
            '&.Mui-focusVisible': { outline: '2px solid', outlineColor: 'primary.main' } }}
        >
          {expanded ? <ExpandLess sx={{ fontSize: ICON_SIZE.sm, flexShrink: 0 }} /> : <ExpandMore sx={{ fontSize: ICON_SIZE.sm, flexShrink: 0 }} />}
          <Typography component="span" title={interfaceTypeLabel(iface)} sx={{ fontSize: FS.body, fontWeight: 600, flex: '0 1 auto', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{interfaceTypeLabel(iface)}</Typography>
          <Typography component="span" title={iface.id} noWrap sx={{ fontSize: FS.label, ...CODE_SX, color: INK_MID, flex: '1 1 auto', minWidth: 0 }}>
            {iface.id}
          </Typography>
          <Tooltip title={`${statusShort}${statusErrorText ? ` \u2014 ${statusErrorText}` : ''}`}>
            <Typography component="span" data-testid="connect-interface-status"
              sx={{ display: 'inline-flex', alignItems: 'center', gap: 0.5, flexShrink: 0, whiteSpace: 'nowrap', fontSize: FS.label, color: statusColor, ml: 'auto' }}>
              {workerProblem && <WarningAmber sx={{ fontSize: ICON_SIZE.sm }} />}
              {statusShort}
            </Typography>
          </Tooltip>
        </ButtonBase>
        {!expanded && <Button size="small" variant="text" onClick={onToggle}
          sx={{ fontSize: FS.label, color: INK_MID, textTransform: 'none', whiteSpace: 'nowrap', minWidth: 0, flexShrink: 0, px: 0.5, py: 0.25,
            '&:hover': { bgcolor: ROW_HOVER } }}>
          {interfaceSignalCount(iface)} signals ▸
        </Button>}
        {focusHidden && writeSummary}
        {dense && expanded && !focusHidden && showMappingInCard && <Typography sx={{ fontSize: FS.label, ...NUMERIC_SX }}>{interfaceSignalCount(iface)}</Typography>}
        {/* Mirror badges (plan-353 F11): a mirror rule is configured in the
            Bridges section further down, so from the interface card alone there
            was no way to see that this interface feeds — or is fed by — another
            one. Both can be true at once, hence two independent badges. */}
        {mirrorRole?.isSource && (
          <Tooltip title="Mirror source — all signals of this interface are mirrored into a sink">
            <Chip
              size="small"
              label="Mirror source"
              data-testid="mirror-source-badge"
              sx={MIRROR_BADGE_SX}
            />
          </Tooltip>
        )}
        {mirrorRole?.isTarget && (
          <Tooltip title="Mirror target — this interface receives signals mirrored from another">
            <Chip
              size="small"
              label="Mirror target"
              data-testid="mirror-target-badge"
              sx={MIRROR_BADGE_SX}
            />
          </Tooltip>
        )}
        {modelManaged && (
          <Tooltip title={MODEL_MANAGED_INTERFACE_HINT}>
            <Chip size="small" label="Managed by model" data-testid="model-managed-badge" sx={MIRROR_BADGE_SX} />
          </Tooltip>
        )}
        {/* plan-562 F8: "Read only, don't ask again" is remembered, so the chip
            is the only remaining route to change that mind. It opens the Edit
            dialog AND forgets the answer, because leaving the answer in place
            would silence the overlay again the moment the gate stays closed. */}
        {writesBlocked && (
          <Tooltip title="Writes from realvirtual are blocked for this interface - open the interface settings to allow them">
            <Chip
              size="small"
              label="Writes blocked"
              data-testid="writes-blocked-badge"
              onClick={(e) => {
                e.stopPropagation();
                clearWriteGateReadOnly(getConnectSnapshot().serverUrl, iface.id);
                onEdit();
              }}
              sx={{ ...MIRROR_BADGE_SX, cursor: 'pointer' }}
            />
          </Tooltip>
        )}
        {showMappingInCard && reconcileProblemCount > 0 && <Chip size="small"
          label={`${reconcileProblemCount} need attention`} title={`${reconcileProblemCount} need attention`}
          icon={<WarningAmber sx={{ fontSize: ICON_SIZE.sm }} />} onClick={onToggle}
          sx={{ ...MIRROR_BADGE_SX, ...NUMERIC_SX, color: ISA_AMBER, bgcolor: 'transparent', borderColor: ISA_AMBER,
            '& .MuiChip-icon': { color: ISA_AMBER } }} />}
        {/* Always-visible amber badge: N configured signals can never decode (details on click). */}
        {!!signalIssues?.length && <SignalIssueBadge issues={signalIssues} />}
        <Tooltip title="Interface actions">
          <IconButton
            size="small"
            aria-label={`Actions for interface '${iface.id}'`}
            aria-haspopup="menu"
            aria-expanded={!!menuAnchor}
            onClick={(e) => { e.stopPropagation(); setMenuAnchor(e.currentTarget); }}
            sx={{ p: 0.25, color: INK_MID, flexShrink: 0 }}
          >
            <MoreVert sx={{ fontSize: ICON_SIZE.md }} />
          </IconButton>
        </Tooltip>
      </Box>

      {!focusHidden && endpoint && endpoint !== iface.id && (
        <Typography title={endpoint} sx={{ px: 0, pb: dense ? 0 : 0.5, ...(dense ? { lineHeight: 1.4 } : {}), fontSize: FS.label,
          color: INK_MID, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', minWidth: 0 }}>
          {endpoint}
        </Typography>
      )}

      {telegrams && <NvlTelegrams details={telegrams} />}
      {expanded && status === 'SignalLimitExceeded' && (
        <SignalLimitNotice signals={overLimitSignals} limit={licenseLimit} />
      )}

      {/* Actions menu — includes the same enable/disable action as the power button. */}
      <Menu
        anchorEl={menuAnchor}
        open={!!menuAnchor}
        onClose={closeMenu}
        onClick={(e) => e.stopPropagation()}
      >
        {/* Enable/disable decides whether the worker connects and signals flow. */}
        {!modelManaged && (
          <MenuItem sx={{ fontSize: FS.body, gap: 1 }} onClick={() => { closeMenu(); onSetEnabled(!iface.enabled); }}>
            <PowerSettingsNew sx={{ fontSize: ICON_SIZE.sm, color: INK_MID }} />
            {iface.enabled ? 'Disable' : 'Enable'}
          </MenuItem>
        )}
        {!modelManaged && <Divider />}
        {canBrowse && (
          <MenuItem sx={{ fontSize: FS.body, gap: 1 }} onClick={() => { closeMenu(); onBrowse(); }}>
            <Search sx={{ fontSize: ICON_SIZE.sm, color: INK_MID }} /> Browse signals…
          </MenuItem>
        )}
        {iface.type === 'Festo' && (
          <MenuItem sx={{ fontSize: FS.body, gap: 1 }} onClick={() => { closeMenu(); onImport(); }}>
            <Upload sx={{ fontSize: ICON_SIZE.sm, color: INK_MID }} /> Import variable list…
          </MenuItem>
        )}
        {(iface.type === 'MQTT' || iface.type === 'S7') && (
          <MenuItem sx={{ fontSize: FS.body, gap: 1 }} onClick={() => { closeMenu(); onImport(); }}>
            <Upload sx={{ fontSize: ICON_SIZE.sm, color: INK_MID }} /> Import tag table…
          </MenuItem>
        )}
        {iface.type === 'Udp' && iface.udp?.framing !== 'CodesysNvl' && (
          <MenuItem sx={{ fontSize: FS.body, gap: 1 }} onClick={() => { closeMenu(); onImport(); }}>
            <Upload sx={{ fontSize: ICON_SIZE.sm, color: INK_MID }} /> Import SEW symbol table…
          </MenuItem>
        )}
        {!modelManaged && (
          <MenuItem sx={{ fontSize: FS.body, gap: 1 }} onClick={() => { closeMenu(); onEdit(); }}>
            <Edit sx={{ fontSize: ICON_SIZE.sm, color: INK_MID }} /> Edit…
          </MenuItem>
        )}
        {/* One-click bridge: mirror ALL signals of this interface into an MQTT/SHM sink,
            direction-preserving (out stays out, in stays in). Sinks don't offer it.
            MQTT asks for a topic prefix first (plan-353 F10) — see the popover
            below; SHM has no topics, so it stays a single-click action. */}
        {canMirror && (
          <MenuItem
            sx={{ fontSize: FS.body, gap: 1 }}
            onClick={(e) => { setMenuAnchor(null); setPrefixAnchor(e.currentTarget); }}
          >
            <SwapHoriz sx={{ fontSize: ICON_SIZE.sm, color: INK_MID }} /> Mirror to MQTT…
          </MenuItem>
        )}
        {canMirror && (
          <MenuItem sx={{ fontSize: FS.body, gap: 1 }} onClick={() => { closeMenu(); onMirror!('SHM'); }}>
            <SwapHoriz sx={{ fontSize: ICON_SIZE.sm, color: INK_MID }} /> Mirror to SHM (shared memory)
          </MenuItem>
        )}
        <Divider />
        <MenuItem sx={{ fontSize: FS.body, gap: 1, color: ISA_RED }} onClick={() => { closeMenu(); onDelete(); }}>
          <Delete sx={{ fontSize: ICON_SIZE.sm }} /> Delete interface…
        </MenuItem>
      </Menu>

      {/* MQTT topic-prefix popover (plan-353 F10). The prefix used to be written
          as a hard-coded '' with no way to set it, so every mirrored signal
          landed at the broker root — on a shared broker that is a collision
          waiting to happen. Own state, deliberately NOT the Excel-import prefix
          further down this file: same word, unrelated setting. An empty prefix
          stays legal and reproduces the old behaviour. */}
      <Popover
        open={!!prefixAnchor}
        anchorEl={prefixAnchor}
        onClose={closePrefix}
        onClick={(e) => e.stopPropagation()}
        anchorOrigin={{ vertical: 'bottom', horizontal: 'left' }}
      >
        <Box sx={{ p: 1.25, display: 'flex', flexDirection: 'column', gap: 1, minWidth: 240 }}>
          <Typography sx={{ fontSize: FS.label, color: 'text.secondary' }}>
            Mirror all signals of <b>{iface.id}</b> to MQTT
          </Typography>
          <TextField
            autoFocus
            size="small"
            label="Topic prefix"
            placeholder="plant1/"
            value={topicPrefix}
            onChange={(e) => setTopicPrefix(e.target.value)}
            onKeyDown={(e) => { if (e.key === 'Enter') confirmPrefixMirror(); }}
            inputProps={{ 'aria-label': 'MQTT topic prefix' }}
            sx={{ '& .MuiInputBase-input': { fontSize: FS.body } }}
          />
          <Typography sx={{ fontSize: FS.micro, color: 'text.disabled' }}>
            Prepended to each signal name. Leave empty to publish at the root.
          </Typography>
          <Box sx={{ display: 'flex', justifyContent: 'flex-end', gap: 0.5 }}>
            <Button size="small" sx={{ fontSize: FS.label, textTransform: 'none' }} onClick={closePrefix}>
              Cancel
            </Button>
            <Button
              size="small"
              variant="contained"
              sx={{ fontSize: FS.label, textTransform: 'none' }}
              onClick={confirmPrefixMirror}
            >
              Mirror
            </Button>
          </Box>
        </Box>
      </Popover>

    </Box>
  );
}
