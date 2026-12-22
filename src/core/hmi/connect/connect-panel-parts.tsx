// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import { connectWriteDrops } from '../connect-state';
import { getConnectWriteSeat, subscribeConnectWriteSeat } from '../connect-write-seat';
import { useState, useSyncExternalStore, type ReactNode } from 'react';
import { Box, Typography, IconButton, Button, Divider, Tooltip, Alert, Popover } from '@mui/material';
import { getSignalSchema, isModelManagedInterfaceType } from '../connect-state';
import type { ConnectInterface, ConnectInterfaceSignal, ConnectSignalIssue } from '../connect-types';
import { ISA_AMBER } from '../isa-colors';
import { WarningAmber, Sensors, Hub, InfoOutlined, PrecisionManufacturing, Functions, AutoAwesome } from '@mui/icons-material';
import { type LicenseStatus } from '../license-store';
import { useConnectDownloads } from '../use-connect-downloads';
import { ACCENT, ACCENT_BORDER, ACCENT_TINT, CODE_SX, DIVIDER, FS, ICON_SIZE, INK_HIGH, INK_LOW, INK_MID, NUMERIC_SX, PANEL_SURFACE } from '../shared-sx';
import { stableDownloadLabel, channelBuildTitle, UnsignedDownloadHint } from '../connect-panel-shared';

// ── Signal-count helper (counts ProcessImage topic signals + legacy signals) ──

export function interfaceSignalCount(iface: ConnectInterface): number {
  const topicCount = (iface.topics ?? []).reduce((sum, t) => sum + (t.signals?.length ?? 0), 0);
  return topicCount + (iface.signals?.length ?? 0);
}

/** Flatten all signals (topic + legacy) for an interface. */
export function interfaceSignals(iface: ConnectInterface): ConnectInterfaceSignal[] {
  const topicSignals = (iface.topics ?? []).flatMap(t => t.signals ?? []);
  return [...topicSignals, ...(iface.signals ?? [])];
}

const UNLIMITED_SIGNAL_LIMIT = 2_147_483_647;

export interface SignalBudgetPresentation {
  label: string | null;
  warning: boolean;
}

/** Derive the quiet interface-header budget without exposing the unlimited sentinel. */
export function signalBudgetPresentation(status: LicenseStatus | null): SignalBudgetPresentation | null {
  if (!status) return null;
  const showBudget = status.maxSignals > 0 && status.maxSignals < UNLIMITED_SIGNAL_LIMIT;
  if (!showBudget) return null;

  return {
    label: `Signals ${status.admittedSignals} / ${status.maxSignals}`,
    warning: status.admittedSignals / status.maxSignals >= 0.8,
  };
}

/** Preventive signal-budget summary for the CONNECT footer. */
export function SignalBudgetIndicator({ status }: { status: LicenseStatus | null }) {
  const presentation = signalBudgetPresentation(status);
  if (!presentation) return null;
  return (
    <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.5, flexShrink: 0 }}>
      {presentation.label && (
        <Typography
          component="span"
          sx={{
            fontSize: FS.label,
            ...NUMERIC_SX,
            fontWeight: presentation.warning ? 600 : 400,
            color: presentation.warning ? ISA_AMBER : 'text.secondary',
          }}
        >
          {presentation.label}
        </Typography>
      )}
    </Box>
  );
}

// ── Acquisition opener ────────────────────────────────────────────────────
// Shown whenever no gateway has ever answered (disconnected, or a connect
// attempt found nothing at the URL). This state is the CONNECT funnel, not a
// fault: neutral status, download as the panel's one primary action, and the
// free space below states what CONNECT enables.

function OpenerCapability({ icon, title, text }: { icon: ReactNode; title: string; text: string }) {
  return (
    <Box sx={{ display: 'flex', alignItems: 'flex-start', gap: 0.75 }}>
      <Box sx={{ color: INK_MID, display: 'flex', mt: 0.1, flexShrink: 0 }}>{icon}</Box>
      <Typography sx={{ fontSize: FS.label, color: 'text.secondary', lineHeight: 1.5 }}>
        <Box component="span" sx={{ fontWeight: 600, color: 'text.primary' }}>{title}</Box>
        {' — '}
        {text}
      </Typography>
    </Box>
  );
}

/** Opener content: value proposition + download as primary CTA + the quiet
 *  technical cause (only after a connect attempt actually failed). */
export function ConnectOpener({ failedUrl }: { failedUrl: string | null }) {
  const { stable, beta } = useConnectDownloads();
  return (
    <Box sx={{ mt: 0.75, color: 'text.secondary' }}>
      <Typography sx={{ fontSize: FS.body, fontWeight: 600, color: 'text.primary', lineHeight: 1.5 }}>
        Connect this viewer to real automation
      </Typography>
      <Typography sx={{ fontSize: FS.label, lineHeight: 1.5, mt: 0.25 }}>
        realvirtual CONNECT is the local gateway between this viewer and your PLCs,
        robots, simulation models and AI tools. The free tier includes 20 PLC signals.
      </Typography>
      <Box sx={{ display: 'flex', alignItems: 'baseline', gap: 1, mt: 1 }}>
        <Button
          component="a"
          href={stable.url}
          target="_blank"
          rel="noreferrer"
          size="small"
          variant="contained"
          title={channelBuildTitle(stable.build, stable.buildDate)}
          sx={{ fontSize: FS.label, textTransform: 'none', flexShrink: 0 }}
        >
          {stableDownloadLabel(stable.version)}
        </Button>
        {beta && (
          <Button
            component="a"
            href={beta.url}
            target="_blank"
            rel="noreferrer"
            size="small"
            variant="text"
            title={channelBuildTitle(beta.build, beta.buildDate)}
            sx={{ minWidth: 0, p: 0, fontSize: FS.micro, color: 'text.secondary', textTransform: 'none' }}
          >
            {beta.version ? `beta ${beta.version}` : 'beta'}
          </Button>
        )}
      </Box>
      <UnsignedDownloadHint unsigned={stable.unsigned} />
      <Typography sx={{ fontSize: FS.label, lineHeight: 1.5, mt: 0.75 }}>
        Already installed? Start CONNECT on that machine, then press Connect.
      </Typography>
      {failedUrl && (
        <Typography sx={{ fontSize: FS.micro, color: INK_LOW, ...CODE_SX, mt: 0.25 }}>
          no gateway at {failedUrl.replace(/^https?:\/\//, '')}
        </Typography>
      )}
      <Divider sx={{ borderColor: DIVIDER, my: 1 }} />
      <ConnectCapabilities />
    </Box>
  );
}

/** What CONNECT is FOR — shown wherever no gateway is connected (the opener AND the
 *  failed-connect error path), so a user who never reached a gateway still learns
 *  why they would want one. */
export function ConnectCapabilities({ heading = false }: { heading?: boolean }) {
  return (
    <Box data-testid="connect-capabilities" sx={{ display: 'flex', flexDirection: 'column', gap: 0.75 }}>
      {heading && (
        <Typography sx={{ fontSize: FS.label, fontWeight: 600, color: 'text.primary' }}>
          What realvirtual CONNECT adds
        </Typography>
      )}
        <OpenerCapability
          icon={<Sensors sx={{ fontSize: ICON_SIZE.sm }} />}
          title="Live signals"
          text="bind real PLC I/O to drives, sensors and HMI elements in this scene."
        />
        <OpenerCapability
          icon={<PrecisionManufacturing sx={{ fontSize: ICON_SIZE.sm }} />}
          title="Virtual commissioning"
          text="validate the real PLC program against the 3D machine, before or without the hardware."
        />
        <OpenerCapability
          icon={<Hub sx={{ fontSize: ICON_SIZE.sm }} />}
          title="PLC and robot interfaces"
          text="Siemens S7 and PLCSIM Advanced, TwinCAT ADS, OPC UA, Modbus TCP, EtherNet/IP, Mitsubishi, ctrlX, MQTT, UDP, WINMOD and B&R PVI, plus KUKA, Universal Robots, igus, FANUC, Denso, ABB, RoboDK and Wandelbots NOVA."
        />
        <OpenerCapability
          icon={<Functions sx={{ fontSize: ICON_SIZE.sm }} />}
          title="FMU co-simulation"
          text="run FMI 2.0 simulation models (Modelica, Simulink and others) next to the 3D scene and bind their values to drives and signals."
        />
        <OpenerCapability
          icon={<AutoAwesome sx={{ fontSize: ICON_SIZE.sm }} />}
          title="AI integration"
          text="AI assistants such as Claude build the digital twin with you over MCP: define kinematics, wire signals, and test the twin - and diagnose the machine from its own documents."
        />
    </Box>
  );
}

export function SignalLimitNotice({ signals, limit }: { signals: readonly string[]; limit?: number | null }) {
  const served = typeof limit === 'number' && limit > 0 && limit < 2_147_483_647
    ? `Only the first ${limit} signals are served`
    : 'Only the signals within the license limit are served';
  return (
    <Box sx={{ display: 'flex', alignItems: 'flex-start', gap: 0.5, px: 1, pb: 0.75 }}>
      <InfoOutlined aria-hidden sx={{ fontSize: ICON_SIZE.sm, color: INK_LOW, mt: 0.1, flexShrink: 0 }} />
      <Typography sx={{ fontSize: FS.micro, color: INK_LOW, lineHeight: 1.45 }}>
        {served} - {signals.length} more are configured. Activate a license to serve all signals.
      </Typography>
    </Box>
  );
}

/**
 * Per-signal gateway diagnostics (LOP #51/#52 hardening): the worker KNOWS these configured
 * signals can never receive a value (bad address, tag outside the received payload). Surfaced
 * as a compact amber badge on the interface card — the detail list opens on click, so the
 * one-line card stays one line. Previously this lived only in the gateway log.
 */
export function SignalIssueBadge({ issues }: { issues: readonly ConnectSignalIssue[] }) {
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  const MAX_SHOWN = 8;
  const shown = issues.slice(0, MAX_SHOWN);
  const summary = issues.length === 1
    ? '1 signal is configured but never receives values'
    : `${issues.length} signals are configured but never receive values`;
  return (
    <>
      <Tooltip title={`${summary} — click for details`}>
        <IconButton
          size="small"
          aria-label={summary}
          onClick={(e) => { e.stopPropagation(); setAnchor(e.currentTarget); }}
          sx={{ p: 0.25, flexShrink: 0, gap: 0.25, borderRadius: 1 }}
        >
          <WarningAmber sx={{ fontSize: ICON_SIZE.xs, color: ISA_AMBER }} />
          <Typography component="span" sx={{ fontSize: FS.micro, color: ISA_AMBER, lineHeight: 1 }}>
            {issues.length}
          </Typography>
        </IconButton>
      </Tooltip>
      <Popover
        open={!!anchor}
        anchorEl={anchor}
        onClose={() => setAnchor(null)}
        onClick={(e) => e.stopPropagation()}
        anchorOrigin={{ vertical: 'bottom', horizontal: 'right' }}
        transformOrigin={{ vertical: 'top', horizontal: 'right' }}
        slotProps={{ paper: { sx: { p: 1, maxWidth: 340, bgcolor: PANEL_SURFACE, backdropFilter: 'blur(calc(16px * var(--rv-ui-blur-scale, 1)))', backgroundImage: 'none' } } }}
      >
        <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.5, mb: 0.5 }}>
          <WarningAmber aria-hidden sx={{ fontSize: ICON_SIZE.sm, color: ISA_AMBER, flexShrink: 0 }} />
          <Typography sx={{ fontSize: FS.micro, color: ISA_AMBER, lineHeight: 1.45 }}>{summary}</Typography>
        </Box>
        {shown.map((iss, idx) => (
          <Typography
            key={`${iss.signal}-${idx}`}
            sx={{ fontSize: FS.micro, color: INK_LOW, lineHeight: 1.45, pl: 2.25 }}
          >
            <Box component="span" sx={{ ...CODE_SX, color: INK_HIGH }}>
              {iss.topic ? `${iss.topic} · ` : ''}{iss.signal}
            </Box>
            {' — '}{iss.message}
          </Typography>
        ))}
        {issues.length > MAX_SHOWN && (
          <Typography sx={{ fontSize: FS.micro, color: INK_LOW, lineHeight: 1.45, pl: 2.25 }}>
            +{issues.length - MAX_SHOWN} more — see the gateway log for the full list.
          </Typography>
        )}
      </Popover>
    </>
  );
}

// ── ConnectPanel ───────────────────────────────────────────────────────

/** Tab-wide transport loss is shown once, independently of interface counters. */
export function ConnectWriteDropNotice() {
  const seat = useSyncExternalStore(subscribeConnectWriteSeat, getConnectWriteSeat);
  const drops = useSyncExternalStore(connectWriteDrops.subscribe, connectWriteDrops.getSnapshot);
  if (seat.riskMessage) return <Alert severity="warning" action={seat.riskReason === 'risk_reload_required'
    ? <Button color="inherit" onClick={() => window.location.reload()}>Reload</Button> : undefined}>{seat.riskMessage}</Alert>;
  return drops.count > 0 ? <Alert severity="warning">CONNECT dropped {drops.count} write(s): {drops.cause === 'gate' ? 'this tab is read-only (another session holds the write seat or the document lease).' : 'connection was closed.'}</Alert> : null;
}

/** Use the gateway capability, falling back only for older catalogs, just like the interface menu. */
export function canBrowseInterface(type: string): boolean {
  if (isModelManagedInterfaceType(type)) return false;
  const schema = getSignalSchema(type);
  return schema ? schema.supportsDiscovery
    : ['OpcUa', 'MQTT', 'TwinCat', 'EthernetIp', 'CtrlX', 'CtrlXDataLayer', 'Ros', 'Keba', 'Festo', 'PlcSimAdvanced', 'Pvi'].includes(type);
}

// ── Browse Window (discovery results + add to interface signals) ──────────

export interface SignalBudgetGate {
  /** Selected signals whose name is not yet admitted — what the bind would actually consume. */
  newSignals: number;
  /** Remaining slots, or null when the budget is unknown or unlimited (then nothing is gated). */
  free: number | null;
  /** True when the bind would be rejected wholesale by the gateway. */
  overBudget: boolean;
  limit: number | null;
}

/**
 * Decide whether a bind fits the licensed signal budget, BEFORE it is sent.
 *
 * The gateway admits a discovery bind all-or-nothing (`SignalStore.TryAdmitSignals`): selecting
 * 27 signals against 20 free binds zero, not the first 20. Letting the operator press a button
 * that can only fail is the actual defect, so the count is derived here from the same inputs the
 * gateway uses — already-configured names (which are already admitted, hence free) and the
 * license budget. An unknown or unlimited budget gates nothing; the gateway stays the authority.
 */
export function signalBudgetGate(
  status: LicenseStatus | null,
  selectedNames: readonly string[],
  configuredNames: ReadonlySet<string>,
): SignalBudgetGate {
  const newSignals = selectedNames.filter(name => !configuredNames.has(name)).length;
  const budgeted = status !== null
    && status.maxSignals > 0
    && status.maxSignals < UNLIMITED_SIGNAL_LIMIT;
  if (!budgeted) return { newSignals, free: null, overBudget: false, limit: null };

  const free = Math.max(0, status.maxSignals - status.admittedSignals);
  return { newSignals, free, overBudget: newSignals > free, limit: status.maxSignals };
}

/**
 * Mirror badge styling (plan-353 F11) — quiet by design: this is a standing
 * configuration fact, not a status, so it must not compete with the worker
 * status dot or the amber signal-issue badge next to it.
 */
export const MIRROR_BADGE_SX = {
  height: 18,
  fontSize: FS.label,
  fontWeight: 500,
  flexShrink: 0,
  bgcolor: ACCENT_TINT,
  color: ACCENT,
  border: `1px solid ${ACCENT_BORDER}`,
  '& .MuiChip-label': { px: 0.5 },
} as const;
