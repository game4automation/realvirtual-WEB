// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * The AI setup checklist (plan-2499 Phase 1): one row per step, the first missing one expanded with its next
 * step, a copyable command and a link, and "Check again". Rows come from `ai-setup-model.ts`. Lazy only: the AI
 * window's setup card and the AI settings tab reach it through `import()`; it is never part of the boot set.
 * Phase 2 adds "Enable AI" and `AiSetupFlow`, the one host of the flow for both places.
 */

import { Fragment, lazy, Suspense, useCallback, useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { Box, Button, CircularProgress, Link, Typography } from '@mui/material';
import { CheckCircle, ErrorOutline, RadioButtonUnchecked } from '@mui/icons-material';
import { FS, ICON_SIZE, INK_HIGH, INK_LOW, INK_MID, SUCCESS, WARN } from './shared-sx';
import {
  aiSetupTabConnected,
  aiSetupTerminalAction,
  buildAiSetupRows,
  firstMissingAiSetupRow,
  type AiSetupBackend,
  type AiSetupHealth,
  type AiSetupLicenceRefusal,
  type AiSetupPairing,
  type AiSetupRow,
  type AiSetupStatus,
  type AiSetupTerminalAction,
} from './ai-setup-model';
import { aiSetupGatewayUrl, fetchAiSetupStatus, type AiSetupFetchResult } from './ai-setup-client';
import { needsTermsForAction } from './usage-gate';
import {
  abandonAiSetupRequest,
  allowClaudeTools,
  aiSetupEnableItems,
  aiSetupEnableMessage,
  canEnableAi,
  canRegisterTerminalClient,
  connectTab,
  checkAiSetup,
  enableAi,
  registerTerminalClient,
  aiSetupTerminalMessage,
  waitForConnectRestart,
  type AiControlSwitch,
  type AiSetupEnableOutcome,
} from './ai-setup-controller';
import { AI_BRIDGE_CONSENT_VERSION, hasAiBridgeConsent } from './ai-consent-store';
import { AI_CONSENT_SAFETY, AI_CONSENT_SCOPE } from './AiBridgeGate';
import { RegisterConnectCard } from './RegisterConnectCard';
import { fetchLicenseStatus, getLicenseSnapshot, onGatewayLicensed, subscribeLicenseStore } from './license-store';
import { REGISTER_CONNECT_DONE_MS } from './license-presentation';

const ProjectMcpAction = lazy(() => import('./AiProjectMcpAction').then((module) => ({ default: module.AiProjectMcpAction })));

/** Monospace block with a copy-to-clipboard button. */
export function CodeBlock({ text }: { text: string }) {
  const [copied, setCopied] = useState(false);
  const copy = () => {
    void navigator.clipboard?.writeText(text).then(() => {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1200);
    });
  };
  return (
    <Box sx={{ position: 'relative', bgcolor: 'rgba(0,0,0,0.35)', borderRadius: 1, p: 1, pr: 5 }}>
      <Typography component="pre" sx={{
        fontFamily: 'monospace', fontSize: 11, m: 0,
        whiteSpace: 'pre-wrap', wordBreak: 'break-word', color: 'rgba(255,255,255,0.85)',
      }}>
        {text}
      </Typography>
      <Button size="small" variant="text" onClick={copy}
        sx={{ position: 'absolute', top: 2, right: 2, minWidth: 0, px: 0.75, textTransform: 'none', fontSize: 10 }}>
        {copied ? '✓' : 'Copy'}
      </Button>
    </Box>
  );
}

function RowIcon({ state }: { state: AiSetupRow['state'] }) {
  const size = ICON_SIZE.md;
  if (state === 'ok') return <CheckCircle sx={{ fontSize: size, color: SUCCESS }} />;
  if (state === 'missing') return <ErrorOutline sx={{ fontSize: size, color: WARN }} />;
  if (state === 'checking') return <CircularProgress size={size - 2} thickness={5} sx={{ color: INK_MID }} />;
  return <RadioButtonUnchecked sx={{ fontSize: size, color: INK_LOW }} />;
}

export interface AiSetupChecklistProps {
  rows: readonly AiSetupRow[];
  /** A re-check is running: the button shows it and is disabled. */
  checking?: boolean;
  /** "Check again"; the button is hidden without it. */
  onCheckAgain?: () => void;
  /** One extra line under the rows, e.g. what an older CONNECT checks later. */
  note?: string | null;
  /** "Enable AI" (plan-2499 Phase 2); the button is hidden without it. */
  onEnable?: () => void;
  /** CONNECT's dialog is open: the button reads "Confirm in CONNECT…" and is disabled. */
  enablePending?: boolean;
  /** The line under the buttons after an "Enable AI" ("Not changed.", "CONNECT is restarting…"). */
  enableMessage?: string | null;
  /** "Enable AI" is shown but off (CONNECT refused another dialog for now, plan-2499 F6a). */
  enableDisabled?: boolean;
  onRegisterTerminalClient?: (client: AiSetupBackend, kind: AiSetupTerminalAction['kind']) => void;
  terminalPending?: AiSetupBackend | null;
  terminalMessages?: Partial<Record<AiSetupBackend, string | null>>;
  terminalDisabled?: Partial<Record<AiSetupBackend, boolean>>;
  mcpUrl?: string;
  /**
   * "Connect this tab" (plan-2508 F2): the main button for a page that is not paired and can pair; it replaces
   * "Enable AI" while it is shown. Hidden without it.
   */
  onConnectTab?: () => void;
  /** The button's label: "Connect this tab", or "Try again" after a denial or a timeout. */
  connectLabel?: string;
  /** The card waits for CONNECT's pairing answer: the button is off. */
  connectPending?: boolean;
  /**
   * The tab is connected (plan-2508 F3): one summary line with the MCP address replaces the tab's done rows, and what
   * the AI window still needs follows under "To chat in this window".
   */
  connected?: { mcpUrl: string } | null;
}

/** The connected summary (plan-2508 F3). */
function ConnectedSummary({ mcpUrl }: { mcpUrl: string }) {
  return (
    <Box component="li" data-rv-ai-setup="connected" sx={{ display: 'flex', gap: 1, alignItems: 'flex-start' }}>
      <Box sx={{ width: ICON_SIZE.md, height: 18, display: 'flex', alignItems: 'center', flexShrink: 0 }}>
        <RowIcon state="ok" />
      </Box>
      <Box sx={{ display: 'flex', flexDirection: 'column', gap: 0.5, flex: 1, minWidth: 0 }}>
        <Typography sx={{ fontSize: FS.body, lineHeight: '18px', color: INK_HIGH, fontWeight: 600 }}>
          This tab is connected. Any AI client on this computer can work with it.
        </Typography>
        {mcpUrl && <CodeBlock text={mcpUrl} />}
      </Box>
    </Box>
  );
}

function GroupHeading({ children }: { children: ReactNode }) {
  return (
    <Box component="li" data-rv-ai-setup="group-window" sx={{ pt: 0.5 }}>
      <Typography sx={{ fontSize: FS.label, fontWeight: 600, color: INK_MID }}>{children}</Typography>
    </Box>
  );
}

export function AiSetupChecklist({
  rows: allRows, checking = false, onCheckAgain, note, onEnable, enablePending = false, enableMessage,
  enableDisabled = false, onRegisterTerminalClient, terminalPending = null, terminalMessages, terminalDisabled, mcpUrl,
  onConnectTab, connectLabel = 'Connect this tab', connectPending = false, connected = null,
}: AiSetupChecklistProps) {
  const registrationOffered = allRows.some(row => row.registrationAction === 'register');
  const [retainRegistration, setRetainRegistration] = useState(registrationOffered);
  useEffect(() => { if (registrationOffered) setRetainRegistration(true); }, [registrationOffered]);
  const registrationDone = useCallback(() => setRetainRegistration(false), []);
  // With the summary, the tab's done rows are said once by it; a tab row that still needs something stays.
  // Keep the registration host mounted through its brief done message.
  const rows = connected ? allRows.filter((row) => !(row.group === 'tab' && row.state === 'ok')
    || (row.id === 'registration' && retainRegistration)) : allRows;
  const first = firstMissingAiSetupRow(rows);
  const firstWindow = rows.find((row) => row.group === 'window');
  const busy = checking || enablePending || terminalPending !== null || connectPending;
  return (
    <Box data-rv-ai-setup="checklist" sx={{ display: 'flex', flexDirection: 'column', gap: 1 }}>
      <Box component="ul" sx={{ listStyle: 'none', m: 0, p: 0, display: 'flex', flexDirection: 'column', gap: 0.75 }}>
        {connected && <ConnectedSummary mcpUrl={connected.mcpUrl} />}
        {rows.map((row) => {
          const expanded = row === first;
          const action = aiSetupTerminalAction(row);
          const registerInline = row.registrationAction === 'register'
            || (row.id === 'registration' && row.state === 'ok' && retainRegistration);
          const heading = row === firstWindow && (connected || rows[0] !== row)
            ? <GroupHeading key="group-window">To chat in this window</GroupHeading> : null;
          const muted = row.state === 'info' || (row.state === 'missing' && !expanded && !row.informational);
          // An informational row with a next step or command (terminal client F5, pairing N3) always shows it.
          const details = expanded || row.informational || (row.state === 'info' && !!(row.command || row.nextStep));
          return (
            <Fragment key={row.id}>
            {heading}
            <Box component="li" data-rv-ai-setup-row={row.id} data-rv-ai-setup-state={row.state}
              sx={{ display: 'flex', gap: 1, alignItems: 'flex-start' }}>
              <Box sx={{ width: ICON_SIZE.md, height: 18, display: 'flex', alignItems: 'center', flexShrink: 0 }}>
                {/* Later missing steps are pending circles; optional terminal address mismatches keep their warning. */}
                <RowIcon state={muted ? 'info' : row.state} />
              </Box>
              <Box sx={{ display: 'flex', flexDirection: 'column', gap: 0.5, flex: 1, minWidth: 0 }}>
                <Typography sx={{
                  fontSize: FS.body, lineHeight: '18px',
                  color: muted ? INK_LOW : INK_HIGH, fontWeight: expanded ? 600 : 400,
                }}>
                  {row.title}
                </Typography>
                {row.subLine && <Typography sx={{ fontSize: FS.label, color: INK_MID }}>{row.subLine}</Typography>}
                {row.client && terminalMessages?.[row.client] && (
                  <Typography sx={{ fontSize: FS.label, color: INK_MID }}>{terminalMessages[row.client]}</Typography>
                )}
                {action && onRegisterTerminalClient && (
                  <Button size="small" variant="outlined"
                    disabled={busy || terminalDisabled?.[action.client]}
                    onClick={() => onRegisterTerminalClient(action.client, action.kind)}
                    sx={{ textTransform: 'none', fontSize: FS.label, alignSelf: 'flex-start' }}>
                    {terminalPending === row.client ? 'Confirm in CONNECT…' : action.kind === 'allow-tools'
                      ? 'Allow without asking…' : `Register CONNECT in ${row.client === 'claude' ? 'Claude Code' : 'Codex'}`}
                  </Button>
                )}
                {registerInline && <RegisterConnectCard key={aiSetupGatewayUrl()} serverUrl={aiSetupGatewayUrl()} onDone={registrationDone} />}
                {details && row.nextStep && !registerInline && (
                  <Typography sx={{ fontSize: FS.label, color: INK_MID }}>{row.nextStep}</Typography>
                )}
                {details && row.installCommand && <CodeBlock text={row.installCommand} />}
                {details && row.command && <CodeBlock text={row.command} />}
                {row.client === 'claude' && mcpUrl && (
                  <Suspense fallback={null}><ProjectMcpAction mcpUrl={mcpUrl} /></Suspense>
                )}
                {details && row.link && !registerInline && (
                  <Link href={row.link.href} target="_blank" rel="noopener noreferrer" sx={{ fontSize: FS.label }}>
                    {row.link.label}
                  </Link>
                )}
              </Box>
            </Box>
            </Fragment>
          );
        })}
      </Box>
      {note && <Typography sx={{ fontSize: FS.label, color: INK_LOW }}>{note}</Typography>}
      {(onCheckAgain || onEnable || onConnectTab) && (
        <Box sx={{ display: 'flex', gap: 1 }}>
          {/* One main button at a time (plan-2508 2.5): Connect this tab before Enable AI. */}
          {onConnectTab ? (
            <Button size="small" variant="contained" disabled={busy} onClick={onConnectTab}
              data-rv-ai-setup="connect-tab" sx={{ textTransform: 'none', fontSize: FS.label }}>
              {connectLabel}
            </Button>
          ) : onEnable && (
            <Button size="small" variant="contained" disabled={busy || enableDisabled} onClick={onEnable}
              data-rv-ai-setup="enable" sx={{ textTransform: 'none', fontSize: FS.label }}>
              {enablePending ? 'Confirm in CONNECT…' : 'Enable AI'}
            </Button>
          )}
          {onCheckAgain && (
            <Button size="small" variant="outlined" disabled={busy} onClick={onCheckAgain}
              data-rv-ai-setup="check-again" sx={{ textTransform: 'none', fontSize: FS.label }}>
              {checking ? 'Checking…' : 'Check again'}
            </Button>
          )}
        </Box>
      )}
      {enableMessage && (
        <Typography data-rv-ai-setup="enable-message" sx={{ fontSize: FS.label, color: INK_MID }}>
          {enableMessage}
        </Typography>
      )}
    </Box>
  );
}

/**
 * The browser's AI consent inside the card (plan-2508 F2), before "Connect this tab" switches AI control on: the scope
 * lines and the safety sentence are the constants of `AiBridgeGate` (word for word in CONNECT's dialog, parity test)
 * and the consent version is the store's. It replaces the rows while it is shown; Cancel changes nothing.
 */
function InlineAiConsent({ onAllow, onCancel }: { onAllow: () => void; onCancel: () => void }) {
  return (
    <Box data-rv-ai-setup="consent" sx={{ display: 'flex', flexDirection: 'column', gap: 1 }}>
      <Typography sx={{ fontSize: FS.body, fontWeight: 600, color: INK_HIGH }}>Before you connect an AI assistant</Typography>
      <Typography sx={{ fontSize: FS.label, color: INK_MID, lineHeight: 1.6 }}>
        The AI Bridge hands a connected assistant the same control you have in this viewer. Nothing is asked again per
        action.
      </Typography>
      <Box sx={{ display: 'flex', flexDirection: 'column', gap: 0.5 }}>
        {AI_CONSENT_SCOPE.map(([label, text]) => (
          <Typography key={label} data-rv-ai-setup="consent-scope" sx={{ fontSize: FS.label, color: INK_MID, lineHeight: 1.6 }}>
            <Box component="span" sx={{ fontWeight: 600, color: INK_HIGH }}>{label}</Box>
            {' — '}
            {text}
          </Typography>
        ))}
      </Box>
      <Typography data-rv-ai-setup="consent-safety" sx={{ fontSize: FS.label, fontWeight: 600, color: WARN, lineHeight: 1.6 }}>
        {AI_CONSENT_SAFETY}
      </Typography>
      <Typography sx={{ fontSize: FS.micro, fontFamily: 'monospace', color: INK_LOW }}>scope {AI_BRIDGE_CONSENT_VERSION}</Typography>
      <Box sx={{ display: 'flex', gap: 1 }}>
        <Button size="small" variant="contained" onClick={onAllow} data-rv-ai-setup="consent-allow"
          sx={{ textTransform: 'none', fontSize: FS.label }}>
          Allow and connect
        </Button>
        <Button size="small" variant="outlined" onClick={onCancel} data-rv-ai-setup="consent-cancel"
          sx={{ textTransform: 'none', fontSize: FS.label }}>
          Cancel
        </Button>
      </Box>
    </Box>
  );
}

/** At most one automatic re-check per this many ms when the tab becomes visible again (plan-2508 F5). */
export const VISIBILITY_RECHECK_FLOOR_MS = 5000;

export interface AiSetupFlowProps {
  /** The AI window's health (`/health` aiPrompt); without it the rows come from the setup status alone. */
  health?: AiSetupHealth | null;
  backend: AiSetupBackend;
  /** The tab's AI control switch; null without the bridge plugin. */
  aiControl: boolean | null;
  channelFailure?: string | null;
  /**
   * The tab's channel to CONNECT is confirmed up: the bridge's own ready state (`McpBridgeSnapshot.connected`); null
   * when not known. Only with true the card says "This tab is connected" (plan-2508 F3).
   */
  channelConnected?: boolean | null;
  /** Test seam for the visibility re-check floor; default `Date.now`. */
  now?: () => number;
  /** Test seam for the page's protocol (pairing takes https pages only); default `window.location.protocol`. */
  protocol?: string;
  /** The tab's switch "Enable AI" turns on after the user's Enable. */
  bridge: AiControlSwitch | null;
  /** Runs after every check (the AI window refreshes its health there). */
  onChecked?: () => Promise<unknown>;
  /** Test seam for the restart wait (the wait is bounded by the number of polls, not by time). */
  sleep?: (ms: number) => Promise<void>;
  /** Test seam for the per-read timeout of the restart wait; returns the disarm function. */
  armTimeout?: (abort: () => void, ms: number) => () => void;
  /** False in a build without the AI window: the community row set (plan-2499 F5). Default true. */
  aiWindow?: boolean;
  /** Called once with the first status read: true when CONNECT answered and can show its dialog (`canPrompt`). */
  onFirstStatus?: (canPrompt: boolean) => void;
}

interface SetupView {
  status: AiSetupStatus | null;
  licence: AiSetupLicenceRefusal | null;
  /** An older CONNECT without the setup route: the rows come from `/health` alone. */
  olderConnect: boolean;
  /** What the status read said about reaching CONNECT (used when no health is given). */
  reach: 'unknown' | 'ok' | 'unreachable' | 'refused';
  /** CONNECT's `error` token when the status read was refused by the access rule (plan-2499 N3). */
  refused?: string | null;
}

const EMPTY: SetupView = { status: null, licence: null, olderConnect: false, reach: 'unknown' };

/** Successful actions clear feedback; a refused dialog remains blocked until Check again. */
function keepTerminalCooldowns(outcomes: Partial<Record<AiSetupBackend, AiSetupEnableOutcome>>) {
  return Object.fromEntries(Object.entries(outcomes).filter(([, outcome]) => outcome?.kind === 'cooldown'));
}

/** `origin-not-allowed` = this page is not paired; https pages can pair, others cannot (plan-2499 N3). */
function notPairedOf(view: SetupView, protocol: string): 'pairable' | 'not-pairable' | null {
  if (view.refused !== 'origin-not-allowed') return null;
  return protocol === 'https:' ? 'pairable' : 'not-pairable';
}

function viewOf(result: AiSetupFetchResult, previous: SetupView): SetupView {
  switch (result.kind) {
    case 'ok': return { status: result.status, licence: null, olderConnect: false, reach: 'ok' };
    case 'licence': return { status: null, licence: result.licence, olderConnect: false, reach: 'ok' };
    case 'not-found': return { status: null, licence: null, olderConnect: true, reach: 'ok' };
    // A re-check inside CONNECT's interval keeps what is shown; the other refusals are in the health rows.
    case 'busy': return previous;
    case 'unreachable': return { ...EMPTY, reach: 'unreachable' };
    case 'refused': return { ...EMPTY, reach: 'refused', refused: result.error };
    default: return { ...EMPTY, reach: 'ok' };
  }
}

/** Health for a host that has none (Settings ▸ AI): reachability from the status read only. */
function healthFromReach(reach: SetupView['reach']): AiSetupHealth | null {
  switch (reach) {
    case 'unreachable': return { available: false, reason: 'unreachable' };
    // CONNECT answered: it runs. Why the page was refused is the pairing row's business (N3).
    case 'refused':
    case 'ok': return { available: false, reason: null };
    default: return null;
  }
}

/** Default per-read timeout of the bounded waits: the open port of a closed CONNECT otherwise hangs ~10 s. */
function defaultArmTimeout(abort: () => void, ms: number): () => void {
  const timer = window.setTimeout(abort, ms);
  return () => window.clearTimeout(timer);
}

function withoutAction(row: AiSetupRow): AiSetupRow {
  const { action: _action, ...rest } = row;
  return rest;
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise<void>((resolve) => { window.setTimeout(resolve, ms); });
}

/**
 * The whole setup flow around the checklist: reads the status once (the host was opened by the user), "Check
 * again", "Connect this tab" for a page that is not paired (plan-2508 F2), and "Enable AI" through the shared
 * controller (plan-2499 gate row 2). The AI window's card and Settings ▸ AI render the same flow, so the tab-side
 * completion of a Yes and of a pairing exists once.
 */
export function AiSetupFlow({
  health, backend, aiControl, channelFailure, channelConnected = null, bridge, onChecked, sleep, armTimeout,
  aiWindow = true, onFirstStatus, now = Date.now, protocol = window.location.protocol,
}: AiSetupFlowProps) {
  const [view, setView] = useState<SetupView>(EMPTY);
  const [localSetup, setLocalSetup] = useState(needsTermsForAction);
  const license = useSyncExternalStore(subscribeLicenseStore, getLicenseSnapshot);
  const [checking, setChecking] = useState(false);
  const [pending, setPending] = useState(false);
  const [outcome, setOutcome] = useState<AiSetupEnableOutcome | null>(null);
  const [terminalPending, setTerminalPending] = useState<AiSetupBackend | null>(null);
  const [terminalOutcomes, setTerminalOutcomes] = useState<Partial<Record<AiSetupBackend, AiSetupEnableOutcome>>>({});
  const [pairing, setPairing] = useState<AiSetupPairing>('idle');
  const [consentShown, setConsentShown] = useState(false);
  const mounted = useRef(true);
  // The bridge's failure token as the host last rendered it; the pairing wait reads it between its reads.
  const failureRef = useRef(channelFailure);
  failureRef.current = channelFailure;
  // Latch positive channel evidence for this wait, including a connection between polls.
  const connectedRef = useRef(channelConnected === true);
  connectedRef.current = channelConnected === true || (pairing === 'waiting' && connectedRef.current);
  const nowRef = useRef(now);
  nowRef.current = now;
  const lastCheck = useRef(0);
  // This host's identity for the shared request generation: only its own unmount abandons its request (finding 3).
  const owner = useRef<object>({});
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      abandonAiSetupRequest(owner.current); // a late answer for a closed window changes nothing
    };
  }, []);

  // Status reads are numbered; only the newest one started may be shown, so an older answer that arrives late never
  // overwrites a newer one (review finding 5).
  const statusGen = useRef(0);
  const apply = useCallback((result: AiSetupFetchResult, gen = ++statusGen.current) => {
    if (!mounted.current || gen !== statusGen.current) return;
    setLocalSetup(false);
    // An AI refusal can be newer than the stored license snapshot (for example after deactivation).
    if (result.kind === 'licence' && result.licence.code === 'LICENSE_REQUIRED' && !getLicenseSnapshot().loading) {
      void fetchLicenseStatus(aiSetupGatewayUrl());
    }
    setView((previous) => viewOf(result, previous));
  }, []);

  const firstStatus = useRef(onFirstStatus);
  // The read on open counts as pending like a re-check: the visibility re-check does not start beside it.
  const initialPending = useRef(true);
  useEffect(() => {
    if (needsTermsForAction()) { initialPending.current = false; return; }
    lastCheck.current = nowRef.current();
    initialPending.current = true;
    const gen = ++statusGen.current;
    void fetchAiSetupStatus().then((result) => {
      initialPending.current = false;
      apply(result, gen);
      if (mounted.current) firstStatus.current?.(result.kind === 'ok' && result.status.canPrompt);
    });
  }, [apply]);

  const checkAgain = useCallback(async () => {
    lastCheck.current = nowRef.current();
    setChecking(true);
    setOutcome(null); // a cooldown or "did not come back" ends with an explicit check
    setTerminalOutcomes({});

    try {
      const gen = ++statusGen.current;
      const result = await checkAiSetup(!localSetup);
      if (!result) return;
      apply(result, gen);
      if (mounted.current) firstStatus.current?.(result.kind === 'ok' && result.status.canPrompt);
      await onChecked?.();
    } finally {
      if (mounted.current) setChecking(false);
    }
  }, [apply, localSetup, onChecked]);

  const waitForRestart = useCallback(async () => {
    // Bounded by the number of reads, each read by its own timeout (plan-2499 F1, N1); the bridge reconnects
    // once when CONNECT is back (N2). The shared controller holds the loop.
    const waited = await waitForConnectRestart({
      fetchStatus: (signal) => fetchAiSetupStatus(undefined, signal),
      sleep: sleep ?? defaultSleep,
      armTimeout: armTimeout ?? defaultArmTimeout,
      alive: () => mounted.current,
      bridge,
    });
    if (waited.kind === 'back') {
      apply(waited.result);
      if (mounted.current) setOutcome(null);
      await onChecked?.();
    } else if (waited.kind === 'not-back' && mounted.current) {
      setOutcome({ kind: 'not-back' });
    }
  }, [apply, armTimeout, bridge, onChecked, sleep]);

  const effectiveHealth = health === undefined ? healthFromReach(view.reach) : health;
  useEffect(() => {
    let refreshTimer: ReturnType<typeof setTimeout>;
    let cancelled = false;
    const unsubscribe = onGatewayLicensed(() => {
      const gen = ++statusGen.current;
      void fetchAiSetupStatus().then(result => {
        if (!mounted.current || cancelled) return;
        apply(result, gen);
        // Give the card's confirmation time to read before the AI window swaps to its prompt input.
        refreshTimer = setTimeout(() => { if (mounted.current && !cancelled) void onChecked?.(); }, REGISTER_CONNECT_DONE_MS);
      });
    });
    return () => { cancelled = true; unsubscribe(); clearTimeout(refreshTimer); };
  }, [apply, onChecked]);
  const notPaired = channelConnected === true ? null : notPairedOf(view, protocol);
  const setupInput = {
    health: effectiveHealth,
    status: view.status,
    licence: view.licence,
    licenseStatus: license.status,
    aiControl,
    channelFailure,
    channelConnected,
    backend,
    aiWindow,
    notPaired,
    pairing,
  };
  const baseRows = buildAiSetupRows(setupInput);
  const items = aiSetupEnableItems(baseRows, view.status);
  const showEnable = canEnableAi(baseRows, view.status);
  // A row "Enable AI" can fix says so while the button is offered; the tray path only when it is not (F6b).
  const enableRows = showEnable
    ? baseRows.map((row) => (row.state === 'missing' && row.fixableByEnable
      ? { ...row, nextStep: 'Click Enable AI below.' } : row))
    : baseRows;
  // An older gateway without terminal setup keeps the copy commands; the pairing action is not a terminal action.
  const rows: AiSetupRow[] = canRegisterTerminalClient() ? enableRows
    : enableRows.map((row) => (aiSetupTerminalAction(row) ? withoutAction(row) : row));
  const pairingRow = rows.find((row) => row.id === 'pairing');
  const offerConnect = !!bridge && pairingRow?.state === 'missing' && pairingRow.action?.kind === 'connect-tab';
  const connected = aiSetupTabConnected(setupInput)
    ? { mcpUrl: view.status?.mcpUrl || `${aiSetupGatewayUrl()}/mcp` } : null;

  const register = useCallback(async (client: AiSetupBackend, kind: AiSetupTerminalAction['kind']) => {
    setTerminalPending(client);
    setTerminalOutcomes((previous) => ({ ...previous, [client]: undefined }));
    try {
      const deps = { bridge, owner: owner.current };
      const result = await (kind === 'allow-tools' ? allowClaudeTools(deps) : registerTerminalClient(client, deps));
      if (!mounted.current || result.kind === 'stale') return;
      setTerminalOutcomes((previous) => ({
        ...(result.kind === 'done' ? keepTerminalCooldowns(previous) : previous), [client]: result,
      }));
      if (result.kind === 'done' || result.kind === 'failed') {
        const gen = ++statusGen.current;
        apply(await fetchAiSetupStatus(), gen);
        await onChecked?.();
      }
    } finally {
      if (mounted.current) setTerminalPending(null);
    }
  }, [apply, bridge, onChecked]);

  const enable = useCallback(async () => {
    setPending(true);
    setOutcome(null);
    try {
      const result = await enableAi(items, { bridge, owner: owner.current });
      if (!mounted.current || result.kind === 'stale') return;
      setOutcome(result);
      if (result.kind === 'done') setTerminalOutcomes(keepTerminalCooldowns);
      if (result.kind === 'restarting') { void waitForRestart(); return; }
      if (result.kind === 'done' || result.kind === 'failed') {
        const gen = ++statusGen.current;
        apply(await fetchAiSetupStatus(), gen);
        await onChecked?.();
      }
    } finally {
      if (mounted.current) setPending(false);
    }
  }, [apply, bridge, items, onChecked, waitForRestart]);

  /** The pairing wait after the consent (plan-2508 F2); every result but `paired` keeps AI control as it is. */
  const startPairing = useCallback(async () => {
    connectedRef.current = channelConnected === true;
    setPairing('waiting');
    setOutcome(null);
    const result = await connectTab({
      bridge,
      consentConfirmed: true,
      alreadyOn: aiControl === true,
      // Every read goes to the gateway captured when the wait started (review finding 2).
      fetchStatus: (signal, gateway) => fetchAiSetupStatus(gateway, signal),
      sleep: sleep ?? defaultSleep,
      armTimeout: armTimeout ?? defaultArmTimeout,
      alive: () => mounted.current,
      bridgeFailure: () => failureRef.current,
      channelConnected: () => connectedRef.current,
      owner: owner.current,
      protocol: () => protocol,
    });
    if (!mounted.current) return;
    // Superseded (a newer request, another gateway): this flow is no longer waiting, its controls come back (finding 3).
    if (result.kind === 'stale') { setPairing('idle'); return; }
    switch (result.kind) {
      case 'paired':
      case 'licence':
        // A licence refusal ends the wait on the registration row; a 200 continues with the normal rows.
        apply(result.result);
        setPairing('idle');
        await onChecked?.();
        return;
      case 'denied': setPairing('denied'); return;
      case 'timeout': setPairing('timeout'); return;
      // MCP server off: the MCP row carries the step, no tray sentence (the bridge token keeps it shown).
      default: setPairing('idle');
    }
  }, [aiControl, apply, armTimeout, bridge, channelConnected, onChecked, protocol, sleep]);

  const onConnect = useCallback(() => {
    if (hasAiBridgeConsent()) { void startPairing(); return; }
    setConsentShown(true);
  }, [startPairing]);

  // plan-2508 F5: back in the tab after installing or allowing something elsewhere, check again by itself — only
  // while something is missing, nothing is pending, and the last check is at least the floor old.
  const autoRecheck = useRef<() => void>(() => {});
  autoRecheck.current = () => {
    if (localSetup || needsTermsForAction()) return;
    if (document.visibilityState !== 'visible') return;
    if (firstMissingAiSetupRow(rows) === null) return;
    if (initialPending.current || checking || pending || terminalPending !== null || pairing === 'waiting' || consentShown) return;
    if (nowRef.current() - lastCheck.current < VISIBILITY_RECHECK_FLOOR_MS) return;
    void checkAgain();
  };
  useEffect(() => {
    const listener = () => autoRecheck.current();
    document.addEventListener('visibilitychange', listener);
    return () => document.removeEventListener('visibilitychange', listener);
  }, []);

  if (localSetup) {
    return (
      <Box>
        <Typography sx={{ fontSize: FS.label }}>Connect to check and set up AI access.</Typography>
        <Button size="small" variant="contained" disabled={checking} onClick={() => { void checkAgain(); }}>
          Connect AI setup
        </Button>
      </Box>
    );
  }

  if (consentShown) {
    return (
      <InlineAiConsent
        onAllow={() => { setConsentShown(false); void startPairing(); }}
        onCancel={() => setConsentShown(false)}
      />
    );
  }

  // An older CONNECT says nothing about the CLI and the login while its AI window is off. That is not a reason
  // to send the user for an update (the installed version may be the newest one): name when the rest is checked.
  const note = view.olderConnect && rows.some((row) => row.id === 'promptWindow' && row.state === 'missing')
    ? 'This CONNECT version checks the remaining steps once the AI window is allowed.'
    : null;
  return (
    <AiSetupChecklist
      rows={rows}
      onRegisterTerminalClient={(client, kind) => { void register(client, kind); }}
      terminalPending={terminalPending}
      terminalDisabled={{
        claude: terminalOutcomes.claude?.kind === 'cooldown',
        codex: terminalOutcomes.codex?.kind === 'cooldown',
      }}
      terminalMessages={{
        claude: aiSetupTerminalMessage(terminalOutcomes.claude ?? null),
        codex: aiSetupTerminalMessage(terminalOutcomes.codex ?? null),
      }}
      mcpUrl={view.status?.mcpUrl}
      checking={checking}
      onCheckAgain={() => { void checkAgain(); }}
      note={note}
      onConnectTab={offerConnect || pairing === 'waiting' ? onConnect : undefined}
      connectLabel={pairingRow?.title === 'This page is not connected to CONNECT yet' || pairing === 'waiting'
        ? 'Connect this tab' : 'Try again'}
      connectPending={pairing === 'waiting'}
      connected={connected}
      onEnable={showEnable || pending ? () => { void enable(); } : undefined}
      enablePending={pending}
      enableDisabled={outcome?.kind === 'cooldown'}
      enableMessage={aiSetupEnableMessage(outcome)
        ?? (view.status && !view.status.canPrompt && items.length > 0
          ? 'CONNECT runs without a tray here: use the steps above.' : null)}
    />
  );
}
