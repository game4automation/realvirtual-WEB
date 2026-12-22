// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * The AI setup checklist as data (plan-2499 Phase 1): which step of "AI on this computer" is missing and
 * what the user does next. Pure — no React, no fetch — and reached only through `import()` (the AI window
 * and the settings tab load it on demand). CONNECT answers closed tokens (`GET /ai/setup-status`, `/health`);
 * this module is the one place that turns them into English sentences, so no raw token reaches the user.
 */

import { deriveRegisterConnectPresentation } from './license-presentation';

export type AiSetupBackend = 'claude' | 'codex';

export type AiSetupTerminalItem = 'claudeCode' | 'claudeTools' | 'codex';

export function terminalClientItems(client: AiSetupBackend): AiSetupTerminalItem[] {
  return client === 'claude' ? ['claudeCode', 'claudeTools'] : ['codex'];
}

export function aiSetupHintText(hint: string): string | null {
  return hint === 'new-claude-session' ? 'Start a new Claude Code session to see the CONNECT tools.' : null;
}

/** Closed CONNECT result details become instructions; unfamiliar details never become UI text. */
export function aiSetupTerminalDetailText(detail: string | undefined, client: AiSetupBackend,
  item?: AiSetupTerminalItem): string {
  if (item === 'claudeTools') {
    switch (detail) {
      case 'settings-unparsable':
        return "Claude Code's settings.json could not be read as JSON, so CONNECT left it unchanged. Fix the file, then try again.";
      case 'settings-too-large':
        return "Claude Code's settings.json is too large for CONNECT to edit safely. Add the rule yourself: mcp__realvirtual-CONNECT__*";
      case 'linked-file':
        return "Claude Code's settings.json is a linked file, so CONNECT left it unchanged. Add the rule yourself: mcp__realvirtual-CONNECT__*";
      case 'settings-changed':
        return "Claude Code's settings.json changed while CONNECT was editing it. Try again.";
      case 'settings-write-failed':
      case 'flag-store-failed':
        return 'CONNECT could not save the change. Try again.';
      default:
        return 'Not changed.';
    }
  }
  const label = CLI_LABEL[client];
  switch (detail) {
    case 'no-cli':
      return `Install ${label} first ("${CLI_COMMANDS[client].install}"), then check again.`;
    case 'custom-entry':
      return `Your existing ${label} entry has custom settings. Review it and run the copy command yourself.`;
    case 'linked-file':
      return `${label} settings use a linked file. Review the settings and run the copy command yourself.`;
    case 'unsupported-cli':
      return `This ${label} version does not support automatic setup. Update it or run the copy command yourself.`;
    default:
      return 'Not changed. Copy the command instead.';
  }
}

export function aiSetupCooldownText(later: boolean): string {
  return later
    ? 'CONNECT asked several times in the last hour. Try again later.'
    : 'CONNECT asked a moment ago. Try again in about a minute.';
}

export type AiSetupRowId = 'connect' | 'registration' | 'pairing' | 'mcp' | 'cli' | 'login' | 'promptWindow'
  | 'aiControl' | 'terminalClient' | 'codexTerminalClient';

/** `ok` done, `missing` the user must act, `checking` CONNECT is probing, `info` not decidable yet. */
export type AiSetupRowState = 'ok' | 'missing' | 'checking' | 'info';

/**
 * Where a row belongs (plan-2508 F1): `tab` = what every AI client needs (CONNECT, registration, pairing, MCP
 * server, AI control), `window` = what the AI window additionally needs (allowed, CLI, login), `clients` = the
 * optional terminal clients. The rows come in this order.
 */
export type AiSetupRowGroup = 'tab' | 'window' | 'clients';

/** A terminal-client action of a row: register CONNECT in the client, or allow its tools without asking. */
export interface AiSetupTerminalAction {
  kind: 'register' | 'allow-tools';
  client: AiSetupBackend;
  items: AiSetupTerminalItem[];
}

export interface AiSetupRow {
  registrationAction?: 'register';
  id: AiSetupRowId;
  state: AiSetupRowState;
  title: string;
  group: AiSetupRowGroup;
  nextStep?: string;
  command?: string;
  installCommand?: string;
  client?: AiSetupBackend;
  subLine?: string;
  /** Optional terminal setup never decides whether the AI input is ready. */
  informational?: boolean;
  /** A terminal-client action, or `connect-tab`: the card's "Connect this tab" pairs this page (plan-2508 F2). */
  action?: AiSetupTerminalAction | { kind: 'connect-tab' };
  link?: { label: string; href: string };
  /** True when CONNECT's "Enable AI" dialog (plan-2499 Phase 2) can switch this row on. */
  fixableByEnable?: boolean;
}

/** A row before `buildAiSetupRows` assigns its group. */
type RowDraft = Omit<AiSetupRow, 'group'>;

/** The row's terminal-client action; null for none and for `connect-tab`. */
export function aiSetupTerminalAction(row: AiSetupRow): AiSetupTerminalAction | null {
  return row.action && row.action.kind !== 'connect-tab' ? row.action : null;
}

/** The card's own pairing request (plan-2508 F2): none, waiting for the tray, denied, or no answer in time. */
export type AiSetupPairing = 'idle' | 'waiting' | 'denied' | 'timeout';

/** One CLI in `GET /ai/setup-status`. */
export interface AiSetupCliStatus {
  cli: 'found' | 'missing' | 'unsupported' | 'unknown';
  cliReason?: 'cli-path' | 'cli-short-path';
  login: 'yes' | 'no' | 'unknown' | 'checking';
  registered: 'yes' | 'no' | 'other-port' | 'unknown';
  toolsApproved?: 'yes' | 'no' | 'unknown';
}

/** Body of `GET /ai/setup-status` (CONNECT plan-2499 section 2.2), already validated. */
export interface AiSetupStatus {
  version: number;
  items: {
    promptWindow: 'on' | 'off' | 'feature-off';
    localAgents: 'on' | 'off';
    mcp: 'on' | 'off' | 'restart-pending';
    claude: AiSetupCliStatus;
    codex: AiSetupCliStatus;
  };
  mcpUrl: string;
  consentVersion: string;
  canPrompt: boolean;
}

/** The AI window's view of `/health` (`aiPrompt`), the part the checklist needs. */
export interface AiSetupHealth {
  available: boolean;
  reason: string | null;
  backends?: Partial<Record<AiSetupBackend, { available: boolean; reason: string | null }>>;
}

/** A licence refusal of an `/ai/*` route: unregistered gateway or a licence without the AI feature. */
export interface AiSetupLicenceRefusal {
  code: 'LICENSE_REQUIRED' | 'LICENSE_FEATURE_NOT_INCLUDED';
  url: string | null;
  /**
   * CONNECT's plain-language way to the licence section (CONNECT 1.12.1+): the page `url` names is a
   * viewer, and the viewer has no deep link into its licence section. Absent from older gateways.
   */
  hint?: string | null;
}

export interface AiSetupInput {
  licenseStatus?: import('./license-store').LicenseStatus | null;
  /** The window's health from `/health`; null before the first answer. */
  health: AiSetupHealth | null;
  /** The setup status; null for an older CONNECT (404), a refusal or before the first answer. */
  status: AiSetupStatus | null;
  /** Set when `/ai/setup-status` was refused by the licence gate. */
  licence?: AiSetupLicenceRefusal | null;
  /** The tab's own AI control switch; null when not known (no bridge plugin). */
  aiControl?: boolean | null;
  /** The tab's CONNECT channel failure, when AI control is on but the channel is down. */
  channelFailure?: string | null;
  /** The backend the window would use. */
  backend: AiSetupBackend;
  /**
   * False in a build without the AI window (community Settings ▸ AI, plan-2499 F5): no prompt-window and no CLI
   * rows, and an informational row on using CONNECT from a terminal client instead. Default true.
   */
  aiWindow?: boolean;
  /**
   * `GET /ai/setup-status` answered `403 origin-not-allowed` (plan-2499 N3): this page is not paired. `pairable`
   * for an https page (CONNECT's pairing prompt can admit it), `not-pairable` for any other (pairing takes https
   * origins only).
   */
  notPaired?: 'pairable' | 'not-pairable' | null;
  /** The card's own pairing request (plan-2508 F2); default `idle`. */
  pairing?: AiSetupPairing;
  /**
   * The tab's channel to CONNECT is confirmed up (the bridge's own ready state, plan-2508 F3); null when not known.
   * `channelFailure` alone cannot say this: `none` also holds while connecting and right after a drop.
   */
  channelConnected?: boolean | null;
}

/**
 * True only for AI control on AND a confirmed channel (plan-2508 F3): other AI clients on this computer can work
 * with this tab now. False while connecting, after a drop, with the MCP server off and when not known.
 */
export function aiSetupTabConnected(input: Pick<AiSetupInput, 'aiControl' | 'channelConnected'>): boolean {
  return input.aiControl === true && input.channelConnected === true;
}

const DOWNLOAD_URL = 'https://web.realvirtual.io/download/';

const CLI_LABEL: Record<AiSetupBackend, string> = { claude: 'Claude Code', codex: 'Codex' };

/** The commands the card offers to copy. Claude: the native installer (no admin, ends in %USERPROFILE%\.local\bin). */
const CLI_COMMANDS: Record<AiSetupBackend,
  { install: string; update: string; login: string; loginStatus: string; version: string }> = {
  claude: {
    install: 'irm https://claude.ai/install.ps1 | iex',
    update: 'claude update',
    login: 'claude',
    loginStatus: 'claude auth status',
    version: 'claude --version',
  },
  codex: {
    install: 'npm install -g @openai/codex',
    update: 'npm install -g @openai/codex@latest',
    login: 'codex login',
    loginStatus: 'codex login status',
    version: 'codex --version',
  },
};

// plan-2508: the tray entry reads "Allow AI window" since the rename; older CONNECT versions still say "Allow prompt
// window", and this page also talks to them, so both names appear.
const TRAY_ALLOW_WINDOW = 'Allow AI window (Allow prompt window in older versions)';

const TRAY_PROMPT_WINDOW = `In the CONNECT tray choose Details > MCP server > ${TRAY_ALLOW_WINDOW}`;

const UNCLEAR_SWITCH_STEP = 'The AI window is off in realvirtual CONNECT. Allow it in the CONNECT tray (Details > MCP '
  + `server > ${TRAY_ALLOW_WINDOW}), then try again. If that is already on, ask your administrator: it is turned off `
  + 'in the CONNECT configuration.';

/** Where a denied page is allowed again; same two-name rule as above. */
const TRAY_ALLOWED_PAGES = 'Details > MCP server > Pages allowed to use AI control (AI Bridge origins in older versions)';

const CLI_PATH_STEP = 'The folder name contains one of & ^ % ! < > ". Install the CLI in another folder, or set '
  + "AiPrompt:ClaudePath / AiPrompt:CodexPath in CONNECT's appsettings.json to a path without these characters, "
  + 'then check again.';

const CLI_SHORT_PATH_STEP = 'CONNECT starts this CLI through a short folder name, and this drive has short names '
  + 'switched off. Install the CLI in a folder without a space, or set AiPrompt:ClaudePath / AiPrompt:CodexPath '
  + 'to such a path, then check again.';

/** The CLI label shown in texts ("Claude Code", "Codex"). */
export function aiSetupCliLabel(backend: AiSetupBackend): string {
  return CLI_LABEL[backend];
}

/**
 * One sentence with the next step for an `/health` or `/ai/prompt` reason token — the text an `ai.prompt`
 * refusal shows (plan-2499 F5). Every token CONNECT or the viewer produces is covered; an unforeseen one
 * gets a generic sentence instead of the raw token.
 */
export function aiSetupNextStepText(reason: string | null | undefined, backend: AiSetupBackend = 'claude'): string {
  const label = CLI_LABEL[backend];
  const commands = CLI_COMMANDS[backend];
  const token = (reason ?? '').trim();
  const http = /^http-(\d{3})$/.exec(token);
  if (http) return `realvirtual CONNECT answered with HTTP ${http[1]}. Restart CONNECT, then try again.`;
  switch (token) {
    case 'lna-undecided':
      return "CONNECT may not be running, or the browser did not let this page reach the local network. Choose Allow if asked, then connect again. If no question appears, allow local network access in site settings or ask your administrator.";
    case 'refused-origin':
      return "In the CONNECT tray open Details > Allowed origins > Add origin and enter this viewer page's origin, then check again.";
    case 'lna-blocked':
      return "Allow local network access for this site in the browser's site settings, or ask your administrator to allow it by policy, then check again.";
    case 'tray-disabled':
      return `The AI window is not allowed in realvirtual CONNECT yet. ${TRAY_PROMPT_WINDOW}, then try again.`;
    case 'disabled':
      // An older CONNECT cannot tell its tray switch from the configuration switch (plan-2044): name both.
      return UNCLEAR_SWITCH_STEP;
    case 'feature-disabled':
      return 'The AI window is switched off in the configuration of this CONNECT (AiPrompt:Enabled). '
        + 'Ask your administrator to switch it on.';
    case 'probing':
    case 'unknown':
      return `realvirtual CONNECT is still checking ${label}. Wait a moment, then try again.`;
    case 'probe-timeout':
      return `${label} did not answer in time. Try again; if it keeps happening, run "${commands.version}" in a terminal.`;
    case 'not-supported':
      return 'This version of realvirtual CONNECT has no AI window. Update CONNECT, then try again.';
    case 'unreachable':
      return 'realvirtual CONNECT is not running or cannot be reached. Start CONNECT on this computer, then try again.';
    case 'no-cli':
      return `${label} is not installed. Install it ("${commands.install}"), then use Check again in the AI window.`;
    case 'unsupported-cli':
      return `The installed ${label} is too old for the AI window. Update it ("${commands.update}"), then try again.`;
    case 'cli-path':
      return CLI_PATH_STEP;
    case 'cli-short-path':
      return CLI_SHORT_PATH_STEP;
    case 'unauthenticated':
      return `${label} is not logged in. Run "${commands.login}" in a terminal and log in, then try again.`;
    case 'login-unknown':
      return `realvirtual CONNECT could not read the ${label} login. Run "${commands.loginStatus}" in a terminal, `
        + 'then try again.';
    case 'origin-not-allowed':
      return 'This page is not paired with realvirtual CONNECT. Connect it and confirm the request in the CONNECT tray, '
        + 'then try again.';
    case 'LICENSE_REQUIRED':
      return 'realvirtual CONNECT is not registered. Register it (free) on this computer, then try again.';
    case 'LICENSE_FEATURE_NOT_INCLUDED':
      return 'Your realvirtual licence does not include the AI window. Contact realvirtual to add it.';
    default:
      return 'The AI window is not ready. Open it to see what is missing and how to fix it.';
  }
}

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);

function effectivePort(url: URL): string {
  return url.port || (url.protocol === 'https:' ? '443' : '80');
}

/**
 * A link CONNECT names in a refusal (the registration page) uses its own loopback spelling, e.g.
 * `http://127.0.0.1:5100/`, while the page may talk to the same CONNECT as `localhost:5100`. A loopback URL on
 * the gateway's port gets the gateway's host; every other URL is returned unchanged.
 */
export function alignLoopbackUrl(url: string, gatewayUrl: string): string {
  try {
    const target = new URL(url);
    const gateway = new URL(gatewayUrl);
    if (!LOOPBACK_HOSTS.has(target.hostname) || !LOOPBACK_HOSTS.has(gateway.hostname)) return url;
    if (target.protocol !== gateway.protocol || effectivePort(target) !== effectivePort(gateway)) return url;
    target.host = gateway.host;
    return target.toString();
  } catch {
    return url;
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function oneOf<T extends string>(value: unknown, allowed: readonly T[], fallback: T): T {
  return typeof value === 'string' && (allowed as readonly string[]).includes(value) ? value as T : fallback;
}

function parseCli(value: unknown): AiSetupCliStatus {
  const item = isObject(value) ? value : {};
  return {
    cli: oneOf(item.cli, ['found', 'missing', 'unsupported', 'unknown'] as const, 'unknown'),
    ...(item.cliReason === 'cli-path' || item.cliReason === 'cli-short-path' ? { cliReason: item.cliReason } : {}),
    login: oneOf(item.login, ['yes', 'no', 'unknown', 'checking'] as const, 'unknown'),
    registered: oneOf(item.registered, ['yes', 'no', 'other-port', 'unknown'] as const, 'unknown'),
    ...(item.toolsApproved !== undefined
      ? { toolsApproved: oneOf(item.toolsApproved, ['yes', 'no', 'unknown'] as const, 'unknown') }
      : {}),
  };
}

/** Validates a `GET /ai/setup-status` body; null when it is not one (an unknown shape is never guessed). */
export function parseAiSetupStatus(body: unknown): AiSetupStatus | null {
  if (!isObject(body) || typeof body.version !== 'number' || !isObject(body.items)) return null;
  const items = body.items;
  return {
    version: body.version,
    items: {
      promptWindow: oneOf(items.promptWindow, ['on', 'off', 'feature-off'] as const, 'off'),
      localAgents: oneOf(items.localAgents, ['on', 'off'] as const, 'off'),
      mcp: oneOf(items.mcp, ['on', 'off', 'restart-pending'] as const, 'on'),
      claude: parseCli(items.claude),
      codex: parseCli(items.codex),
    },
    mcpUrl: typeof body.mcpUrl === 'string' ? body.mcpUrl : '',
    consentVersion: typeof body.consentVersion === 'string' ? body.consentVersion : '',
    canPrompt: body.canPrompt === true,
  };
}

type CliFact = AiSetupCliStatus['cli'] | 'timeout';
/** `undetermined`: the CLI has a login query but gave no readable answer (CONNECT reason `login-unknown`). */
type LoginFact = AiSetupCliStatus['login'] | 'undetermined';
/** `unclear`: an older CONNECT's bare `disabled`, which does not say which of its two switches is off. */
type WindowFact = AiSetupStatus['items']['promptWindow'] | 'unclear' | 'unknown';

/** What an older CONNECT's `/health` alone says about the CLI, login and the prompt window. */
function factsFromHealth(health: AiSetupHealth | null, backend: AiSetupBackend):
  { cli: CliFact; login: LoginFact; window: WindowFact } {
  if (!health) return { cli: 'unknown', login: 'unknown', window: 'unknown' };
  const own = health.backends?.[backend];
  if (own?.available || (!own && health.available)) return { cli: 'found', login: 'yes', window: 'on' };
  const window: WindowFact = health.reason === 'feature-disabled' ? 'feature-off'
    : health.reason === 'tray-disabled' ? 'off'
      : health.reason === 'disabled' ? 'unclear'
        : 'on';
  if (window !== 'on') return { cli: 'unknown', login: 'unknown', window };
  switch (own?.reason ?? health.reason) {
    case 'no-cli': return { cli: 'missing', login: 'unknown', window };
    case 'unsupported-cli':
    case 'cli-path':
    case 'cli-short-path': return { cli: 'unsupported', login: 'unknown', window };
    case 'probe-timeout': return { cli: 'timeout', login: 'unknown', window };
    case 'unauthenticated': return { cli: 'found', login: 'no', window };
    case 'login-unknown': return { cli: 'found', login: 'undetermined', window };
    case 'probing': return { cli: 'unknown', login: 'checking', window };
    default: return { cli: 'unknown', login: 'unknown', window };
  }
}

function connectRow(input: AiSetupInput): RowDraft | null {
  const failure = input.channelFailure;
  const reason = !input.health?.available
    && (failure === 'refused-origin' || failure === 'lna-blocked' || failure === 'lna-undecided')
    ? failure : input.health?.reason ?? null;
  if (reason === 'refused-origin' || reason === 'lna-blocked' || reason === 'lna-undecided') {
    return {
      id: 'connect', state: 'missing',
      title: reason === 'lna-undecided' ? 'CONNECT or local network access unavailable' : reason === 'refused-origin' ? 'CONNECT does not accept this page' : 'The browser blocks local network access',
      nextStep: aiSetupNextStepText(reason, input.backend),
      ...(reason === 'lna-undecided' ? { link: { label: 'Download CONNECT', href: DOWNLOAD_URL } } : {}),
    };
  }
  if (input.health === null && input.status === null && !input.licence) {
    return { id: 'connect', state: 'checking', title: 'Looking for realvirtual CONNECT…' };
  }
  if (reason === 'unreachable') {
    return {
      id: 'connect', state: 'missing', title: 'realvirtual CONNECT is not running',
      nextStep: 'Start realvirtual CONNECT on this computer, then check again.',
      link: { label: 'Download CONNECT', href: DOWNLOAD_URL },
    };
  }
  if (reason === 'not-supported') {
    return {
      id: 'connect', state: 'missing', title: 'This CONNECT version has no AI window',
      nextStep: 'Update realvirtual CONNECT, then check again.',
      link: { label: 'Download CONNECT', href: DOWNLOAD_URL },
    };
  }
  // CONNECT answered and refused this page: with the setup route's own refusal the pairing row says what to do
  // (plan-2508 F2); CONNECT itself runs.
  if (reason === 'origin-not-allowed' && !input.notPaired) {
    return {
      id: 'connect', state: 'missing', title: 'This page is not paired with CONNECT',
      nextStep: 'Connect this page to CONNECT and confirm the request in the CONNECT tray, then check again.',
    };
  }
  const http = reason ? /^http-(\d{3})$/.exec(reason) : null;
  if (http) {
    return {
      id: 'connect', state: 'missing', title: `realvirtual CONNECT answered with HTTP ${http[1]}`,
      nextStep: 'Restart realvirtual CONNECT, then check again.',
    };
  }
  return { id: 'connect', state: 'ok', title: 'realvirtual CONNECT is running' };
}

function registrationRow(input: AiSetupInput): RowDraft {
  const registration = deriveRegisterConnectPresentation(input.licenseStatus ?? null);
  if (input.licence?.code !== 'LICENSE_FEATURE_NOT_INCLUDED'
    && (registration.showCard || (input.licence?.code === 'LICENSE_REQUIRED' && registration.phase !== 'done'))) {
    return {
      id: 'registration', state: 'missing', title: 'CONNECT is not registered',
      registrationAction: 'register',
    };
  }
  if (input.licence?.code === 'LICENSE_FEATURE_NOT_INCLUDED') {
    return {
      id: 'registration', state: 'missing', title: 'Your licence does not include the AI window',
      nextStep: 'Contact realvirtual to add AI to your licence, then check again.',
    };
  }
  return input.status || registration.phase === 'done'
    ? { id: 'registration', state: 'ok', title: 'CONNECT is registered' }
    : { id: 'registration', state: 'info', title: 'CONNECT registration' };
}

function mcpRow(mcp: AiSetupStatus['items']['mcp']): RowDraft {
  switch (mcp) {
    case 'on': return { id: 'mcp', state: 'ok', title: 'The MCP server in CONNECT is on' };
    case 'restart-pending':
      return {
        id: 'mcp', state: 'missing', title: 'CONNECT needs a restart for the MCP server',
        nextStep: 'Restart realvirtual CONNECT (tray icon > Exit, then start it again), then check again.',
      };
    default:
      return {
        id: 'mcp', state: 'missing', title: 'The MCP server in CONNECT is off', fixableByEnable: true,
        nextStep: 'In the CONNECT tray choose Details > MCP server > Enabled and restart CONNECT, then check again.',
      };
  }
}

function cliRow(fact: CliFact, backend: AiSetupBackend, windowOn: boolean, reason: string | null): RowDraft {
  const label = CLI_LABEL[backend];
  const commands = CLI_COMMANDS[backend];
  switch (fact) {
    case 'found': return { id: 'cli', state: 'ok', title: `${label} is installed` };
    case 'missing':
      return {
        id: 'cli', state: 'missing', title: `${label} is not installed`,
        // An editor extension brings its own copy that CONNECT cannot start: say so, it is the common mix-up.
        nextStep: `The AI window needs the ${label} command line; an editor extension alone is not enough. `
          + 'Install it in a terminal, then check again.',
        command: commands.install,
      };
    case 'unsupported':
      if (reason === 'cli-path') {
        return {
          id: 'cli', state: 'missing', title: `${label} is installed in a folder CONNECT cannot use`,
          nextStep: CLI_PATH_STEP,
        };
      }
      if (reason === 'cli-short-path') {
        return {
          id: 'cli', state: 'missing', title: `${label} is installed in a folder with a space that Windows cannot shorten`,
          nextStep: CLI_SHORT_PATH_STEP,
        };
      }
      return {
        id: 'cli', state: 'missing', title: `The installed ${label} is too old`,
        nextStep: 'Update it in a terminal, then check again.', command: commands.update,
      };
    case 'timeout':
      return {
        id: 'cli', state: 'missing', title: `${label} did not answer in time`,
        nextStep: 'Check again. If this repeats, run this in a terminal to see what it reports.', command: commands.version,
      };
    default:
      return windowOn
        ? { id: 'cli', state: 'checking', title: `Checking ${label}…` }
        : { id: 'cli', state: 'info', title: `${label} installed` };
  }
}

function loginRow(login: LoginFact, cli: CliFact, backend: AiSetupBackend, windowOn: boolean): RowDraft {
  const label = CLI_LABEL[backend];
  // "(after install)" only when the CLI is known to be missing; an undecided install state claims nothing.
  if (cli === 'missing') return { id: 'login', state: 'info', title: `Log in to ${label} (after install)` };
  if (cli !== 'found') return { id: 'login', state: 'info', title: `Logged in to ${label}` };
  if (!windowOn) {
    return { id: 'login', state: 'info', title: `Log in to ${label} (checked once the AI window is allowed)` };
  }
  switch (login) {
    case 'yes': return { id: 'login', state: 'ok', title: `Logged in to ${label}` };
    case 'no':
      return {
        id: 'login', state: 'missing', title: `${label} is not logged in`,
        nextStep: 'Run this in a terminal and log in, then check again.', command: CLI_COMMANDS[backend].login,
      };
    case 'undetermined':
      return {
        id: 'login', state: 'missing', title: `CONNECT could not read the ${label} login`,
        nextStep: 'Run this in a terminal, then check again.', command: CLI_COMMANDS[backend].loginStatus,
      };
    case 'checking': return { id: 'login', state: 'checking', title: `Checking the ${label} login…` };
    default: return { id: 'login', state: 'info', title: `Logged in to ${label}` };
  }
}

function promptWindowRow(window: WindowFact): RowDraft {
  switch (window) {
    case 'on': return { id: 'promptWindow', state: 'ok', title: 'AI window allowed in CONNECT' };
    case 'feature-off':
      return {
        id: 'promptWindow', state: 'missing', title: 'The AI window is switched off for this CONNECT',
        nextStep: 'It is turned off in the CONNECT configuration (AiPrompt:Enabled). Ask your administrator.',
      };
    case 'off':
      return {
        id: 'promptWindow', state: 'missing', title: 'The AI window is not allowed in CONNECT yet', fixableByEnable: true,
        nextStep: `${TRAY_PROMPT_WINDOW}, then check again.`,
      };
    case 'unclear':
      return { id: 'promptWindow', state: 'missing', title: 'The AI window is off in CONNECT', nextStep: UNCLEAR_SWITCH_STEP };
    default: return { id: 'promptWindow', state: 'info', title: 'AI window allowed in CONNECT' };
  }
}

/** Bridge failures that mean "the channel is still being built", not "it failed" (plan-541 tokens). */
const CHANNEL_WAITING = new Set(['pairing-pending', 'starting']);

function aiControlRow(input: AiSetupInput, aiControl: boolean, aiWindow = true): RowDraft {
  const failure = input.channelFailure;
  if (!aiControl) {
    return {
      id: 'aiControl', state: 'missing', title: 'AI control is off in this tab', fixableByEnable: true,
      nextStep: aiWindow
        ? 'Switch AI control on in Settings > AI. The AI window works without it, but cannot see the scene.'
        : 'Switch AI control on in Settings > AI.',
    };
  }
  if (failure && failure !== 'none' && !CHANNEL_WAITING.has(failure)) {
    return {
      id: 'aiControl', state: 'missing', title: 'This tab is not connected to CONNECT',
      nextStep: 'Reconnect in Settings > AI, then check again.',
    };
  }
  // plan-2508 F3: `failure: 'none'` also holds while the channel is being built and right after a drop; only the
  // bridge's own ready state says the tab is connected.
  if (input.channelConnected !== true) {
    return { id: 'aiControl', state: 'checking', title: 'Connecting this tab to CONNECT…' };
  }
  return { id: 'aiControl', state: 'ok', title: 'AI control is on in this tab' };
}

/**
 * The page is not paired with CONNECT (plan-2499 N3, plan-2508 F2). Never fixed by "Enable AI" (pairing is its own
 * tray prompt, never part of the combined consent). An https page gets the card's "Connect this tab" (`connect-tab`):
 * the inline AI consent, then AI control on, then CONNECT asks once in its tray. Pairing admits https origins only.
 * The bridge's own pairing tokens (a prompt open, a denial) count as well as the card's own request, so a pairing
 * started from Settings reads the same.
 */
function pairingRow(input: AiSetupInput, kind: 'pairable' | 'not-pairable'): RowDraft {
  if (kind === 'not-pairable') {
    return {
      id: 'pairing', state: 'info', title: 'This page is not paired with CONNECT',
      nextStep: 'CONNECT pairs https pages only. Open the viewer that CONNECT serves (tray > Open realvirtual), or ask '
        + 'your administrator to allow this address in the CONNECT configuration.',
    };
  }
  const failure = input.aiControl === true ? input.channelFailure : null;
  if (failure === 'bridge-disabled') {
    // No tray prompt can come while the MCP server is off: the MCP row below carries the step (plan-2508 F2).
    return {
      id: 'pairing', state: 'info', title: 'This page is not connected to CONNECT yet',
      nextStep: 'Switch the MCP server in CONNECT on first (see below), then connect this tab.',
    };
  }
  const waitingRow: RowDraft = {
    id: 'pairing', state: 'checking', title: 'Confirm in the CONNECT tray…',
    nextStep: 'realvirtual CONNECT asks in its tray whether this site may connect. Allow it there.',
  };
  const deniedRow: RowDraft = {
    id: 'pairing', state: 'missing', title: 'CONNECT did not allow this page',
    nextStep: `To allow it again, open the CONNECT tray (${TRAY_ALLOWED_PAGES}) and remove this page from the `
      + 'denied pages, then try again.',
    action: { kind: 'connect-tab' },
  };
  // The card's own flow state comes first: its terminal answer (denied, timeout) wins over the bridge's transient
  // `pairing-pending`, which can still stand after the wait gave up (plan-2508 review finding 1).
  if (input.pairing === 'waiting') return waitingRow;
  if (input.pairing === 'denied') return deniedRow;
  if (input.pairing === 'timeout') {
    return {
      id: 'pairing', state: 'missing', title: 'CONNECT did not answer in time',
      nextStep: 'Look for the request in the CONNECT tray and allow it, or try again.',
      action: { kind: 'connect-tab' },
    };
  }
  // Then the bridge's own tokens, so a pairing started from Settings reads the same.
  if (failure === 'pairing-pending') return waitingRow;
  if (failure === 'pairing-denied') return deniedRow;
  return {
    id: 'pairing', state: 'missing', title: 'This page is not connected to CONNECT yet',
    nextStep: 'CONNECT asks once in its tray whether this site may connect.',
    action: { kind: 'connect-tab' },
  };
}

/** Terminal registrations are optional, including an address mismatch shown as a warning. */
function terminalClientRow(status: AiSetupStatus | null, client: AiSetupBackend): RowDraft {
  const url = status?.mcpUrl ?? '';
  const own = status?.items[client];
  const registered = own?.registered ?? 'unknown';
  const label = CLI_LABEL[client];
  const approval = client === 'claude' && registered === 'yes' ? own?.toolsApproved : undefined;
  return {
    id: client === 'claude' ? 'terminalClient' : 'codexTerminalClient',
    client, informational: true,
    state: registered === 'yes' ? 'ok' : registered === 'other-port' ? 'missing' : 'info',
    title: registered === 'yes' ? `CONNECT is registered in ${label}`
      : registered === 'other-port' ? `${label} points to another CONNECT address`
        : `Use CONNECT from ${label} (optional)`,
    ...(approval === 'yes' ? { subLine: 'Claude Code may use the CONNECT tools without asking' }
      : approval === 'no' ? { subLine: 'Claude Code asks before each CONNECT tool call' } : {}),
    ...(registered !== 'yes'
      ? { nextStep: own?.cli === 'found' ? `Start a new ${label} session afterwards.` : `Install ${label} first` } : {}),
    ...(url && registered !== 'yes' ? { command: client === 'claude'
      ? `claude mcp add --transport http --scope user realvirtual-CONNECT ${url}`
      : `codex mcp add realvirtual-CONNECT --url ${url}` } : {}),
    ...(own?.cli !== 'found' && registered !== 'yes' ? { installCommand: CLI_COMMANDS[client].install } : {}),
    ...(status?.canPrompt && own?.cli === 'found' && (registered !== 'yes' || (client === 'claude' && approval !== 'yes'))
      ? { action: registered === 'yes'
        ? { kind: 'allow-tools' as const, client, items: ['claudeTools'] as AiSetupTerminalItem[] }
        : { kind: 'register' as const, client, items: terminalClientItems(client) } } : {}),
  };
}

function terminalClientRows(status: AiSetupStatus | null): RowDraft[] {
  return [terminalClientRow(status, 'claude'),
    ...(status?.items.codex.cli === 'found' ? [terminalClientRow(status, 'codex')] : [])];
}

/** A row is shown unless it is `info` AND offers nothing to do (plan-2508 F4): no step, command, action or link. */
function offersSomething(row: AiSetupRow): boolean {
  return row.state !== 'info' || !!(row.nextStep || row.command || row.installCommand || row.action || row.link);
}

/**
 * The checklist rows, in order (plan-2508 F1): first what every AI client needs (`tab`: CONNECT, registration,
 * pairing, MCP server, AI control), then what the AI window additionally needs (`window`: allowed, CLI, login), then
 * the optional terminal clients (`clients`). So the first missing row is never the CLI while the tab is not
 * connected. Rows that cannot be decided yet and offer nothing to do are left out. Works from `/ai/setup-status`
 * when CONNECT has it, and from `/health` alone for an older CONNECT (404) — the health tokens map onto the same rows.
 */
export function buildAiSetupRows(input: AiSetupInput): AiSetupRow[] {
  const rows: AiSetupRow[] = [];
  const push = (group: AiSetupRowGroup, ...drafts: RowDraft[]) => {
    for (const draft of drafts) rows.push({ ...draft, group });
  };
  const connect = connectRow(input);
  if (connect) push('tab', connect);
  if (connect?.state !== 'ok') return rows;

  push('tab', registrationRow(input));
  if (input.notPaired && input.channelConnected !== true) push('tab', pairingRow(input, input.notPaired));
  const status = input.status;
  const fromHealth = factsFromHealth(input.health, input.backend);
  if (status) push('tab', mcpRow(status.items.mcp));
  // The bridge's own diagnosis (plan-541 `bridge-disabled`) names the MCP server off while the setup route refuses
  // this page, e.g. during the card's pairing (plan-2508 F2): no tray prompt can come until it is on.
  else if (input.aiControl === true && input.channelFailure === 'bridge-disabled') push('tab', mcpRow('off'));
  if (typeof input.aiControl === 'boolean') push('tab', aiControlRow(input, input.aiControl, input.aiWindow !== false));
  if (input.aiWindow === false) {
    push('clients', ...terminalClientRows(status));
    return rows.filter(offersSomething);
  }

  let cli: CliFact;
  let login: LoginFact;
  let window: WindowFact;
  if (input.notPaired && !status && (input.health?.reason ?? null) === 'origin-not-allowed') {
    // A page CONNECT refused learns nothing about the AI window: nothing is claimed, nothing is "checking".
    cli = 'unknown';
    login = 'unknown';
    window = 'unknown';
  } else if (status) {
    const own = status.items[input.backend];
    window = status.items.promptWindow;
    // A precise status reason wins even when the prompt window hides the CLI problem in health.
    // Otherwise, `unknown` in the status may hide a timeout the health names.
    cli = own.cliReason ? 'unsupported'
      : own.cli === 'unknown' && fromHealth.cli === 'timeout' ? 'timeout' : own.cli;
    // `unknown` in the status may hide an unreadable login answer the health names.
    login = own.login === 'unknown' && fromHealth.login === 'undetermined' ? 'undetermined' : own.login;
  } else {
    ({ cli, login, window } = fromHealth);
  }
  const windowOn = window === 'on';
  const reason = status?.items[input.backend].cliReason
    ?? input.health?.backends?.[input.backend]?.reason ?? input.health?.reason ?? null;
  push('window', promptWindowRow(window));
  push('window', cliRow(cli, input.backend, windowOn || status !== null, reason));
  push('window', loginRow(login, cli, input.backend, windowOn));
  push('clients', ...terminalClientRows(status));
  return rows.filter(offersSomething);
}

/** The first row the user has to act on, or null when nothing is missing. */
export function firstMissingAiSetupRow(rows: readonly AiSetupRow[]): AiSetupRow | null {
  return rows.find((row) => row.state === 'missing' && !row.informational) ?? null;
}
