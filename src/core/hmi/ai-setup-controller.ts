// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * "Enable AI" (plan-2499 Phase 2), shared by the AI window's setup card (private) and Settings ▸ AI (public).
 * Lazy only: reached through `import()` like the rest of the setup checklist.
 *
 * The browser asks CONNECT for the missing switches; CONNECT shows ONE native dialog and answers per item. CONNECT
 * cannot switch AI control on in a tab (plan-668, commands-mcp 8), so after the user's Enable the requesting TAB does
 * it itself: on `aiControl: done` for the consent version this build knows, it records the browser consent (CONNECT's
 * dialog showed the same scope and safety sentence word for word) and switches its own AI control on. A decline, an
 * answer for an older or unknown consent version, or an answer that is no longer current (another gateway, a newer
 * request, the window closed) changes nothing in the tab.
 */

import { needsTermsForAction, requireTermsForAction, TERMS_REFUSAL } from './usage-gate';
import { randomUuid } from '../engine/rv-random-uuid';
import { AI_BRIDGE_CONSENT_VERSION, grantAiBridgeConsent, hasAiBridgeConsent } from './ai-consent-store';
import {
  aiSetupGatewayUrl,
  requestAiSetup,
  fetchAiSetupStatus,
  recheckAiSetup,
  type AiSetupFetchResult,
  type AiSetupItem,
  type AiSetupItemResult,
  type AiSetupRequestResult,
} from './ai-setup-client';
import {
  aiSetupCooldownText, aiSetupHintText, aiSetupTerminalDetailText, terminalClientItems,
  type AiSetupBackend, type AiSetupRow, type AiSetupStatus, type AiSetupTerminalItem,
} from './ai-setup-model';

/** Explicit setup/check action; unlike a background read it must never wait for unseen consent. */
export async function checkAiSetup(recheck = true): Promise<AiSetupFetchResult | null> {
  if (needsTermsForAction() && !await requireTermsForAction('Connect AI setup')) return null;
  const result = recheck ? await recheckAiSetup() : await fetchAiSetupStatus();
  return result.kind === 'busy' ? fetchAiSetupStatus() : result;
}

/** What the "Enable AI" button shows after a request. */
export type AiSetupEnableOutcome =
  | { kind: 'done'; hints?: string[] }
  /** This gateway rejected the terminal items; retain only the manual command. */
  | { kind: 'unsupported-terminal' }
  | { kind: 'declined' }
  /** CONNECT restarts for the MCP server; the card re-checks once it answers again. */
  | { kind: 'restarting' }
  | { kind: 'failed'; message: string }
  /** No tray (headless): only the manual steps work. */
  | { kind: 'no-dialog' }
  | { kind: 'busy'; message: string }
  /**
   * CONNECT refused another dialog for now (429: after a decline, or the hourly budget). The button stays off until
   * the next "Check again" (plan-2499 F6a); `later` = the wait is longer than a minute or two.
   */
  | { kind: 'cooldown'; later: boolean }
  /** CONNECT restarted for the MCP server but did not answer again within the bounded wait (plan-2499 F1). */
  | { kind: 'not-back' }
  /** CONNECT without `POST /ai/setup`. */
  | { kind: 'older-connect' }
  /** The answer belongs to a request that is no longer current; nothing was done with it. */
  | { kind: 'stale' };

/** The tab's AI control switch (`McpBridgePlugin`); null without the bridge plugin. */
export interface AiControlSwitch {
  setEnabled(enabled: boolean): void;
  /** The bridge's "Retry Now": connect again at once instead of waiting for its own back-off. */
  reconnect?(): void;
}

/** Pause between two status reads while CONNECT restarts. */
export const RESTART_POLL_MS = 2000;
/** The longest one status read may take during the wait; a closed port otherwise hangs for ~10 s per read. */
export const RESTART_POLL_TIMEOUT_MS = 2000;
/** Reads before the wait gives up: 15 x (2 s pause + at most 2 s read) = at most about a minute. */
export const RESTART_POLL_TRIES = 15;

export interface AiSetupRestartWaitDeps {
  /** One status read; must give up (resolve, not hang) when `signal` aborts. */
  fetchStatus: (signal: AbortSignal) => Promise<AiSetupFetchResult>;
  sleep: (ms: number) => Promise<void>;
  /** Arms the per-read timeout and returns the function that disarms it. */
  armTimeout: (abort: () => void, ms: number) => () => void;
  /** False once the host went away: stop waiting quietly. */
  alive: () => boolean;
  /** The tab's bridge; reconnected once when CONNECT is back, so the scene-access row follows at once. */
  bridge?: AiControlSwitch | null;
  tries?: number;
}

export type AiSetupRestartWaitResult =
  | { kind: 'back'; result: Extract<AiSetupFetchResult, { kind: 'ok' }> }
  | { kind: 'not-back' }
  | { kind: 'gone' };

/**
 * Waits for CONNECT to come back after an Enable AI restart (plan-2499 F1, N1, N2): bounded by the number of reads,
 * each read bounded by its own timeout. CONNECT is back when it answers with the MCP server on; then the tab's
 * bridge reconnects once instead of waiting for its own back-off.
 */
export async function waitForConnectRestart(deps: AiSetupRestartWaitDeps): Promise<AiSetupRestartWaitResult> {
  const tries = deps.tries ?? RESTART_POLL_TRIES;
  for (let attempt = 0; attempt < tries; attempt++) {
    if (!deps.alive()) return { kind: 'gone' };
    await deps.sleep(RESTART_POLL_MS);
    if (!deps.alive()) return { kind: 'gone' };
    const controller = new AbortController();
    const disarm = deps.armTimeout(() => controller.abort(), RESTART_POLL_TIMEOUT_MS);
    let result: AiSetupFetchResult;
    try {
      result = await deps.fetchStatus(controller.signal);
    } finally {
      disarm();
    }
    if (result.kind === 'ok' && result.status.items.mcp === 'on') {
      deps.bridge?.reconnect?.();
      return { kind: 'back', result };
    }
  }
  return { kind: 'not-back' };
}

export interface AiSetupEnableDeps {
  bridge: AiControlSwitch | null;
  /** Test seams; the defaults are the real client and consent store. */
  request?: typeof requestAiSetup;
  grantConsent?: () => void;
  /** Browser consent or CONNECT's "always allow local agents" for the current version (`hasAiBridgeConsent`). */
  hasConsent?: () => boolean;
  gatewayUrl?: () => string;
  newRequestId?: () => string;
  /** The host that asked; only its own unmount abandons the request (`abandonAiSetupRequest(owner)`). */
  owner?: object;
}

/**
 * The items "Enable AI" asks for: every missing row CONNECT's dialog can fix, plus the local-agent consent while it
 * is off (a ticked checkbox the user can untick). Guided-only rows (install, login, pairing, licence) are never
 * claimed. A pending restart is offered as the restart itself (`mcp`).
 */
export function aiSetupEnableItems(rows: readonly AiSetupRow[], status: AiSetupStatus | null): AiSetupItem[] {
  if (!status) return [];
  const fixable = (id: AiSetupRow['id']) => rows.some((row) => row.id === id && row.state === 'missing' && row.fixableByEnable);
  const items: AiSetupItem[] = [];
  if (fixable('promptWindow')) items.push('promptWindow');
  if (fixable('mcp') || status.items.mcp === 'restart-pending') items.push('mcp');
  if (fixable('aiControl')) items.push('aiControl');
  // The local-agent consent rides along with a real fix only; it alone is no reason to open a dialog.
  if (items.length > 0 && status.items.localAgents === 'off') items.push('localAgents');
  return items;
}

/** "Enable AI" is offered when CONNECT can show its dialog and at least one fixable item is missing. */
export function canEnableAi(rows: readonly AiSetupRow[], status: AiSetupStatus | null): boolean {
  return !!status?.canPrompt && aiSetupEnableItems(rows, status).length > 0;
}

/**
 * The ONE request generation of this page (plan-2508 review finding 4): Enable AI, the terminal requests and the
 * "Connect this tab" wait all replace it, so only the newest operation may apply effects. `owner` is the host that
 * started it (finding 3): only that host's unmount abandons it.
 */
interface AiSetupRequestGeneration { gateway: string; owner: object | null }
let current: AiSetupRequestGeneration | null = null;
const unsupportedTerminalGateways = new Set<string>();

export function canRegisterTerminalClient(gateway = aiSetupGatewayUrl()): boolean {
  return !unsupportedTerminalGateways.has(gateway);
}

export function resetAiSetupControllerForTests(): void {
  current = null;
  unsupportedTerminalGateways.clear();
}

/**
 * The window or tab that asked went away: an answer that still arrives is ignored. With `owner`, only a request that
 * host started is abandoned (another mounted host's request stays valid); without it, any running request.
 */
export function abandonAiSetupRequest(owner?: object): void {
  if (owner === undefined || current?.owner === owner) current = null;
}

/** Pause between two status reads while the page waits for CONNECT's pairing answer (plan-2508 F2). */
export const PAIRING_POLL_MS = 2000;
/** The longest one status read may take during the pairing wait. */
export const PAIRING_POLL_TIMEOUT_MS = 2000;
/** Reads before the pairing wait gives up: 30 x (2 s pause + at most 2 s read) = one to two minutes. */
export const PAIRING_POLL_TRIES = 30;

export interface AiSetupConnectTabDeps {
  /** The tab's AI control switch; without it nothing can pair. */
  bridge: AiControlSwitch | null;
  /** The user confirmed the inline AI consent in the card (or the page already had it). */
  consentConfirmed: boolean;
  /** AI control is already on (a "Try again"): the bridge is asked to connect again at once. */
  alreadyOn?: boolean;
  /**
   * One status read against `gateway` (the gateway captured when the pairing started); must give up (resolve, not
   * hang) when `signal` aborts.
   */
  fetchStatus: (signal: AbortSignal, gateway: string) => Promise<AiSetupFetchResult>;
  sleep: (ms: number) => Promise<void>;
  /** Arms the per-read timeout and returns the function that disarms it. */
  armTimeout: (abort: () => void, ms: number) => () => void;
  /** False once the host went away: stop waiting quietly. */
  alive: () => boolean;
  /** The bridge's current failure token (`pairing-denied`, `bridge-disabled`, …); read between the reads. */
  bridgeFailure: () => string | null | undefined;
  /** Positive /webviewer channel evidence wins over stale setup refusals and failure tokens. */
  channelConnected?: () => boolean;
  /** The host that started the wait; only its own unmount abandons it (`abandonAiSetupRequest(owner)`). */
  owner?: object;
  /** Test seams; the defaults are the real consent store, the selected gateway and the page's protocol. */
  grantConsent?: () => void;
  hasConsent?: () => boolean;
  gatewayUrl?: () => string;
  protocol?: () => string;
  tries?: number;
}

export type AiSetupConnectTabResult =
  /** A 200 status or a connected /webviewer channel proves this page is paired. */
  | { kind: 'paired'; result: AiSetupFetchResult }
  /** The bridge reports `pairing-denied`: the page is on CONNECT's denied list. */
  | { kind: 'denied' }
  /** The status read is refused by the licence gate: the registration row takes over. */
  | { kind: 'licence'; result: Extract<AiSetupFetchResult, { kind: 'licence' }> }
  /** The bridge reports `bridge-disabled`: CONNECT's MCP server is off, no tray prompt can come. */
  | { kind: 'mcp-off' }
  /** No answer within the bounded number of reads. */
  | { kind: 'timeout' }
  /** The consent was not confirmed and the page has none: nothing was changed. */
  | { kind: 'consent-required' }
  /** Not an https page, or no bridge: this page cannot pair from the card. */
  | { kind: 'not-possible' }
  /** A newer request started (pairing or a setup action), the selected gateway changed, or the host went away. */
  | { kind: 'stale' };

/**
 * "Connect this tab" (plan-2508 F2): the documented pairing route started from the card. The consent the user saw
 * in the card is recorded, the TAB switches its own AI control on (commands-mcp 8: only the tab does that, after a
 * visible consent), and CONNECT then asks once in its tray whether this site may connect. The page re-reads the
 * setup status, bounded by the number of reads, each read by its own timeout.
 *
 * Paired on positive evidence: a connected /webviewer channel or a status read answering 200. An unreachable, aborted, busy
 * (429) or failed read, and `origin-not-allowed`, count as one read and the wait goes on. The bridge's own tokens end
 * it early: `pairing-denied` -> denied, `bridge-disabled` -> MCP server off. AI control stays as it was set on
 * denied and timeout.
 *
 * The wait is one request generation shared with Enable AI (a newer one of either kind makes it stale) and is bound
 * to the gateway selected when it started: every read goes there, and a change of the selected gateway ends it stale,
 * so a 200 from the previous gateway is never taken as paired.
 */
export async function connectTab(deps: AiSetupConnectTabDeps): Promise<AiSetupConnectTabResult> {
  if (needsTermsForAction() && !await requireTermsForAction('Connect AI bridge')) return { kind: 'denied' };
  if ((deps.protocol ?? (() => window.location.protocol))() !== 'https:' || !deps.bridge) return { kind: 'not-possible' };
  if (!(deps.hasConsent ?? hasAiBridgeConsent)()) {
    if (!deps.consentConfirmed) return { kind: 'consent-required' };
    (deps.grantConsent ?? grantAiBridgeConsent)();
  }
  const gatewayUrl = deps.gatewayUrl ?? aiSetupGatewayUrl;
  const gateway = gatewayUrl();
  const mine: AiSetupRequestGeneration = { gateway, owner: deps.owner ?? null };
  current = mine;
  const live = () => current === mine && gatewayUrl() === gateway && deps.alive();
  deps.bridge.setEnabled(true);
  if (deps.alreadyOn) deps.bridge.reconnect?.();

  const early = (): AiSetupConnectTabResult | null => {
    const failure = deps.bridgeFailure();
    if (failure === 'bridge-disabled') return { kind: 'mcp-off' };
    if (failure === 'pairing-denied') return { kind: 'denied' };
    return null;
  };
  const done = (result: AiSetupConnectTabResult): AiSetupConnectTabResult => {
    if (current === mine) current = null;
    return result;
  };
  const stale = (): AiSetupConnectTabResult => done({ kind: 'stale' });

  const tries = deps.tries ?? PAIRING_POLL_TRIES;
  for (let attempt = 0; attempt < tries; attempt++) {
    if (!live()) return stale();
    await deps.sleep(PAIRING_POLL_MS);
    if (!live()) return stale();
    const connectedBeforeRead = deps.channelConnected?.() === true;
    const before = connectedBeforeRead ? null : early();
    if (before) return done(before);
    const controller = new AbortController();
    const disarm = deps.armTimeout(() => controller.abort(), PAIRING_POLL_TIMEOUT_MS);
    let result: AiSetupFetchResult;
    try {
      result = await deps.fetchStatus(controller.signal, gateway);
    } finally {
      disarm();
    }
    if (!live()) return stale();
    // This read also serves as the single setup refresh when the channel proves pairing.
    // Check after the read too: connection during the final poll must never become a timeout.
    if (connectedBeforeRead || deps.channelConnected?.() === true) return done({ kind: 'paired', result });
    if (result.kind === 'ok') return done({ kind: 'paired', result });
    if (result.kind === 'licence') return done({ kind: 'licence', result });
    const after = early();
    if (after) return done(after);
  }
  return done({ kind: 'timeout' });
}

function defaultRequestId(): string {
  return randomUuid();
}

function summarize(results: Partial<Record<AiSetupItem, AiSetupItemResult>>): AiSetupEnableOutcome {
  const values = Object.values(results);
  if (values.includes('needs-restart')) return { kind: 'restarting' };
  if (results.mcp === 'failed') {
    return { kind: 'failed', message: 'CONNECT could not restart itself. Restart it manually, then check again.' };
  }
  if (values.includes('failed')) return { kind: 'failed', message: 'CONNECT could not save the change. Check again.' };
  if (values.length > 0 && values.every((value) => value === 'declined')) return { kind: 'declined' };
  return { kind: 'done' };
}

function refusalOutcome(result: Exclude<AiSetupRequestResult, { kind: 'answered' }>): AiSetupEnableOutcome {
  switch (result.kind) {
    case 'conflict':
      return result.error === 'no-dialog'
        ? { kind: 'no-dialog' }
        : { kind: 'busy', message: 'CONNECT is already showing a dialog. Answer it first.' };
    // 429: after a decline (about a minute) or the hourly budget (up to an hour). A fixed text, no countdown.
    case 'busy': return { kind: 'cooldown', later: result.error === 'too-many-dialogs' || result.retryAfterSeconds > 120 };
    case 'not-found': return { kind: 'older-connect' };
    case 'unreachable': return { kind: 'failed', message: 'realvirtual CONNECT did not answer. Check again.' };
    case 'disabled':
      return { kind: 'failed', message: 'The AI window is switched off in the CONNECT configuration.' };
    case 'licence': return { kind: 'failed', message: 'Register CONNECT first, then check again.' };
    case 'refused': return { kind: 'failed', message: 'CONNECT refused the request from this page.' };
    default: return { kind: 'failed', message: `CONNECT answered with HTTP ${result.status}. Check again.` };
  }
}

/**
 * Asks CONNECT for `items` and completes the tab's part of a Yes. Resolves after the dialog was answered (or
 * refused). Only the newest request of this page on the same gateway is acted on.
 */
async function requestCurrentSetup(items: readonly AiSetupItem[], deps: AiSetupEnableDeps):
  Promise<AiSetupRequestResult | { kind: 'stale' }> {
  const gatewayUrl = deps.gatewayUrl ?? aiSetupGatewayUrl;
  const gateway = gatewayUrl();
  const id = (deps.newRequestId ?? defaultRequestId)();
  const mine: AiSetupRequestGeneration = { gateway, owner: deps.owner ?? null };
  current = mine; // also supersedes a running "Connect this tab" wait (one generation, review finding 4)
  const result = await (deps.request ?? requestAiSetup)(items, id, gateway);
  // Target switch, a newer request (setup action or pairing), or the window was closed while the dialog was open.
  if (current !== mine) return { kind: 'stale' };
  current = null;
  if (gatewayUrl() !== gateway) return { kind: 'stale' };
  if (result.kind === 'answered' && result.requestId !== null && result.requestId !== id) return { kind: 'stale' };
  return result;
}

export async function enableAi(items: readonly AiSetupItem[], deps: AiSetupEnableDeps): Promise<AiSetupEnableOutcome> {
  if (needsTermsForAction() && !await requireTermsForAction('Enable AI control')) return { kind: 'failed', message: TERMS_REFUSAL };
  // Tab-only consent already exists: CONNECT has nothing left to ask.
  if (items.length === 1 && items[0] === 'aiControl' && (deps.hasConsent ?? hasAiBridgeConsent)()) {
    current = null; // the newest operation: any request still running applies nothing
    deps.bridge?.setEnabled(true);
    return { kind: 'done' };
  }
  const result = await requestCurrentSetup(items, deps);
  if (result.kind === 'stale') return result;
  if (result.kind !== 'answered') return refusalOutcome(result);

  if (result.results.aiControl === 'done' && result.consentVersion === AI_BRIDGE_CONSENT_VERSION) {
    (deps.grantConsent ?? grantAiBridgeConsent)();
    deps.bridge?.setEnabled(true);
  }
  return summarize(result.results);
}

/** Shares Enable AI's request identity; a terminal request never changes the tab's AI control. */
export async function registerTerminalClient(client: AiSetupBackend,
  deps: AiSetupEnableDeps = { bridge: null }): Promise<AiSetupEnableOutcome> {
  return requestTerminalItems(client, terminalClientItems(client), deps);
}

/** A separate opt-in after registration: never asks to register the client again. */
export async function allowClaudeTools(deps: AiSetupEnableDeps = { bridge: null }): Promise<AiSetupEnableOutcome> {
  return requestTerminalItems('claude', ['claudeTools'], deps);
}

async function requestTerminalItems(client: AiSetupBackend, items: readonly AiSetupTerminalItem[],
  deps: AiSetupEnableDeps): Promise<AiSetupEnableOutcome> {
  if (needsTermsForAction() && !await requireTermsForAction('Set up AI client')) return { kind: 'failed', message: TERMS_REFUSAL };
  const gateway = (deps.gatewayUrl ?? aiSetupGatewayUrl)();
  if (!canRegisterTerminalClient(gateway)) return { kind: 'unsupported-terminal' };
  const result = await requestCurrentSetup(items, deps);
  if (result.kind === 'stale') return result;
  if (result.kind === 'error' && result.status === 400) {
    unsupportedTerminalGateways.add(gateway);
    return { kind: 'unsupported-terminal' };
  }
  if (result.kind !== 'answered') return refusalOutcome(result);
  // A missing per-item answer cannot claim that registration succeeded.
  const failed = items.find((item) => !result.results[item] || result.results[item] === 'failed');
  if (failed) {
    return { kind: 'failed', message: aiSetupTerminalDetailText(result.details?.[failed], client, failed) };
  }
  const outcome = summarize(result.results);
  // Hints belong to a registration performed now, never to an approval-only or unchanged answer.
  const hints = items.includes('claudeCode') && result.results.claudeCode === 'done'
    ? [...new Set(result.hints ?? [])] : [];
  return outcome.kind === 'done' ? { kind: 'done', hints } : outcome;
}

export function aiSetupTerminalMessage(outcome: AiSetupEnableOutcome | null): string | null {
  if (outcome?.kind === 'failed') return outcome.message;
  if (outcome?.kind === 'done') return outcome.hints?.map(aiSetupHintText).filter(Boolean).join(' ') || null;
  return aiSetupEnableMessage(outcome);
}

/** The line under the button for an outcome; null when there is nothing to say. */
export function aiSetupEnableMessage(outcome: AiSetupEnableOutcome | null): string | null {
  switch (outcome?.kind) {
    case 'declined': return 'Not changed.';
    case 'restarting': return 'CONNECT is restarting…';
    case 'failed': return outcome.message;
    case 'busy': return outcome.message;
    case 'cooldown':
      return aiSetupCooldownText(outcome.later);
    case 'not-back': return 'CONNECT did not come back. Start it again, then check again.';
    case 'no-dialog': return 'CONNECT has no tray on this computer. Use the steps above.';
    case 'older-connect': return 'Update realvirtual CONNECT to enable AI with one click.';
    default: return null;
  }
}
