// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2499 Phase 1: the AI setup checklist model. Every health token and every status combination yields
 * rows with a next step, no raw token reaches a text, the first missing row is "the" reason, an older CONNECT
 * (no `/ai/setup-status`) still yields a checklist from `/health` alone, and a licence refusal row carries its URL.
 */

import { describe, expect, it } from 'vitest';
import {
  aiSetupNextStepText,
  alignLoopbackUrl,
  aiSetupHintText,
  aiSetupTerminalDetailText,
  aiSetupCooldownText,
  aiSetupTabConnected,
  buildAiSetupRows,
  firstMissingAiSetupRow,
  parseAiSetupStatus,
  type AiSetupBackend,
  type AiSetupHealth,
  type AiSetupRow,
  type AiSetupStatus,
} from '../src/core/hmi/ai-setup-model';
import { projectMcpStateText } from '../src/core/hmi/ai-project-mcp-json';

/** Every reason token CONNECT or the viewer puts into `/health`, `/ai/prompt` or a licence refusal. */
const TOKENS = [
  'refused-origin', 'lna-blocked', 'lna-undecided',
  'tray-disabled', 'feature-disabled', 'disabled', 'probing', 'probe-timeout', 'unknown', 'http-500', 'http-404',
  'not-supported', 'unreachable', 'no-cli', 'unsupported-cli', 'cli-path', 'cli-short-path', 'unauthenticated', 'login-unknown',
  'origin-not-allowed', 'LICENSE_REQUIRED', 'LICENSE_FEATURE_NOT_INCLUDED',
];

describe('gateway origin and browser refusals', () => {
  it.each(['refused-origin', 'lna-blocked', 'lna-undecided'] as const)('successful health overrides a stale %s channel failure', channelFailure => {
    const rows = buildAiSetupRows({
      health: { available: true, reason: null }, status: null, backend: 'claude', channelFailure,
    });
    expect(rows.find(row => row.id === 'connect')).toMatchObject({ state: 'ok', title: 'realvirtual CONNECT is running' });
    expect(rows.find(row => row.id === 'connect')?.nextStep).toBeUndefined();
  });

  it('keeps the download reachable while the browser permission is undecided', () => {
    for (const viaChannel of [false, true]) {
      const rows = buildAiSetupRows({
        health: { available: false, reason: viaChannel ? 'unreachable' : 'lna-undecided' },
        status: null, backend: 'claude', channelFailure: viaChannel ? 'lna-undecided' : null,
      });
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ id: 'connect', state: 'missing', link: { label: 'Download CONNECT' } });
      expect(rows[0].nextStep).toContain('Choose Allow');
      expect(rows[0].nextStep).toContain('may not be running');
    }
  });

  it.each(['refused-origin', 'lna-blocked'] as const)('shows %s without asking to start or download CONNECT', reason => {
    for (const viaChannel of [false, true]) {
      const rows = buildAiSetupRows({
        health: { available: false, reason: viaChannel ? 'unreachable' : reason }, status: null, backend: 'claude',
        channelFailure: viaChannel ? reason : null,
      });
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ id: 'connect', state: 'missing' });
      expect(rows[0].link).toBeUndefined();
      expect(rows[0].nextStep).toContain(reason === 'refused-origin' ? 'Allowed origins' : 'site settings');
      expect(rows[0].nextStep).not.toContain('Start realvirtual CONNECT');
    }
  });
});
const DETAIL_TOKENS = ['custom-entry', 'linked-file', 'settings-unparsable', 'settings-too-large', 'settings-changed',
  'settings-write-failed', 'flag-store-failed', 'too-many-dialogs', 'cooldown', 'new-claude-session'];
const GENERIC = aiSetupNextStepText('something-new');
const CLI_PATH_STEP = 'The folder name contains one of & ^ % ! < > ". Install the CLI in another folder, or set '
  + "AiPrompt:ClaudePath / AiPrompt:CodexPath in CONNECT's appsettings.json to a path without these characters, "
  + 'then check again.';
const CLI_SHORT_PATH_STEP = 'CONNECT starts this CLI through a short folder name, and this drive has short names '
  + 'switched off. Install the CLI in a folder without a space, or set AiPrompt:ClaudePath / AiPrompt:CodexPath '
  + 'to such a path, then check again.';
const CLI_PATH_CASES = [
  { reason: 'cli-path', title: 'is installed in a folder CONNECT cannot use', nextStep: CLI_PATH_STEP },
  {
    reason: 'cli-short-path', title: 'is installed in a folder with a space that Windows cannot shorten',
    nextStep: CLI_SHORT_PATH_STEP,
  },
] as const;

function texts(rows: readonly AiSetupRow[], ...messages: (string | null | undefined)[]): string[] {
  // Include action feedback and project read messages alongside every user-visible string of a row.
  return [...rows.flatMap((row) => [row.title, row.nextStep ?? '', row.subLine ?? '', row.command ?? '',
    row.installCommand ?? '', row.link?.label ?? '']), ...messages.filter((text): text is string => typeof text === 'string')];
}

function expectNoRawToken(text: string): void {
  for (const token of [...TOKENS, ...DETAIL_TOKENS]) expect(text, `"${text}" shows the raw token ${token}`).not.toContain(token);
}

function health(reason: string | null, available = false, backendReason: string | null = reason): AiSetupHealth {
  return {
    available,
    reason,
    backends: {
      claude: { available, reason: available ? null : backendReason },
      codex: { available: false, reason: backendReason ?? 'no-cli' },
    },
  };
}

function status(overrides: {
  promptWindow?: AiSetupStatus['items']['promptWindow'];
  mcp?: AiSetupStatus['items']['mcp'];
  cli?: AiSetupStatus['items']['claude']['cli'];
  login?: AiSetupStatus['items']['claude']['login'];
} = {}): AiSetupStatus {
  return parseAiSetupStatus({
    version: 1,
    items: {
      promptWindow: overrides.promptWindow ?? 'on',
      localAgents: 'off',
      mcp: overrides.mcp ?? 'on',
      claude: { cli: overrides.cli ?? 'found', login: overrides.login ?? 'yes', registered: 'unknown', toolsApproved: 'unknown' },
      codex: { cli: 'missing', login: 'unknown', registered: 'unknown' },
    },
    mcpUrl: 'http://localhost:5100/mcp',
    consentVersion: '2026-11',
    canPrompt: false,
  })!;
}

describe('aiSetupNextStepText (plan-2499 F5)', () => {
  it.each(TOKENS)('names a next step for %s without the raw token', (token) => {
    for (const backend of ['claude', 'codex'] as AiSetupBackend[]) {
      const text = aiSetupNextStepText(token, backend);
      expect(text.length).toBeGreaterThan(20);
      expect(text).not.toBe(GENERIC);
      expectNoRawToken(text);
    }
  });

  it('an unforeseen token gets a generic next step, never the token', () => {
    expect(GENERIC).not.toContain('something-new');
    expect(aiSetupNextStepText(null)).toBe(GENERIC);
  });

  it('names the CLI and the command of the selected backend', () => {
    expect(aiSetupNextStepText('no-cli', 'claude')).toContain('Claude Code');
    expect(aiSetupNextStepText('no-cli', 'codex')).toContain('Codex');
    expect(aiSetupNextStepText('unauthenticated', 'codex')).toContain('codex login');
  });

  it.each(['claude', 'codex'] as const)('explains how to fix the %s CLI path', (backend) => {
    for (const { reason, nextStep } of CLI_PATH_CASES) {
      expect(aiSetupNextStepText(reason, backend)).toBe(nextStep);
    }
  });

  it('points the tray switch at the tray and the kill switch at the administrator', () => {
    expect(aiSetupNextStepText('tray-disabled')).toContain('CONNECT tray');
    expect(aiSetupNextStepText('feature-disabled')).toContain('administrator');
    expect(aiSetupNextStepText('feature-disabled')).not.toContain('tray');
  });
});

describe('terminal registrations (plan-2499 Phase 3)', () => {
  const registrations = ['yes', 'no', 'other-port', 'unknown'] as const;
  const approvals = ['yes', 'no', 'unknown'] as const;
  const expectedTitles = {
    yes: 'CONNECT is registered in Claude Code',
    no: 'Use CONNECT from Claude Code (optional)',
    'other-port': 'Claude Code points to another CONNECT address',
    unknown: 'Use CONNECT from Claude Code (optional)',
  };

  for (const aiWindow of [true, false]) for (const canPrompt of [true, false]) {
    for (const registered of registrations) for (const toolsApproved of approvals) {
      it(`Claude ${registered}/${toolsApproved}, canPrompt=${canPrompt}, aiWindow=${aiWindow}`, () => {
        const setup = status();
        setup.canPrompt = canPrompt;
        setup.items.claude = { ...setup.items.claude, registered, toolsApproved };
        const rows = buildAiSetupRows({ health: health(null, true), status: setup, aiControl: true, backend: 'claude', aiWindow });
        const row = rows.find((item) => item.client === 'claude')!;
        expect(row.title).toBe(expectedTitles[registered]);
        expect(row.state).toBe(registered === 'yes' ? 'ok' : registered === 'other-port' ? 'missing' : 'info');
        expect(row.command).toBe(registered === 'yes' ? undefined
          : 'claude mcp add --transport http --scope user realvirtual-CONNECT http://localhost:5100/mcp');
        expect(row.installCommand).toBeUndefined();
        expect(row.nextStep).toBe(registered === 'yes' ? undefined : 'Start a new Claude Code session afterwards.');
        expect(row.subLine).toBe(registered !== 'yes' || toolsApproved === 'unknown' ? undefined
          : toolsApproved === 'yes' ? 'Claude Code may use the CONNECT tools without asking'
            : 'Claude Code asks before each CONNECT tool call');
        expect(row.action).toEqual(canPrompt && (registered !== 'yes' || toolsApproved !== 'yes')
          ? registered === 'yes'
            ? { kind: 'allow-tools', client: 'claude', items: ['claudeTools'] }
            : { kind: 'register', client: 'claude', items: ['claudeCode', 'claudeTools'] } : undefined);
        expect(firstMissingAiSetupRow(rows)).toBeNull();
        expect(firstMissingAiSetupRow([row])).toBeNull();
        for (const text of texts(rows)) expectNoRawToken(text);
      });
    }
  }

  for (const aiWindow of [true, false]) for (const canPrompt of [true, false]) {
    it.each(registrations)(`Codex %s, canPrompt=${canPrompt}, aiWindow=${aiWindow}`, (registered) => {
      const setup = status();
      setup.canPrompt = canPrompt;
      setup.items.codex = { cli: 'found', login: 'yes', registered };
      const rows = buildAiSetupRows({ health: health(null, true), status: setup, backend: 'claude', aiWindow });
      const row = rows.find((item) => item.client === 'codex')!;
      expect(row.title).toBe(expectedTitles[registered].replaceAll('Claude Code', 'Codex'));
      expect(row.state).toBe(registered === 'yes' ? 'ok' : registered === 'other-port' ? 'missing' : 'info');
      expect(row.command).toBe(registered === 'yes' ? undefined : 'codex mcp add realvirtual-CONNECT --url http://localhost:5100/mcp');
      expect(row.nextStep).toBe(registered === 'yes' ? undefined : 'Start a new Codex session afterwards.');
      expect(row.action).toEqual(canPrompt && registered !== 'yes'
        ? { kind: 'register', client: 'codex', items: ['codex'] } : undefined);
      expect(firstMissingAiSetupRow(rows)).toBeNull();
    });
  }

  it.each(['missing', 'unsupported', 'unknown'] as const)('Codex %s has no terminal row', (cli) => {
    const setup = status();
    setup.items.codex.cli = cli;
    for (const aiWindow of [true, false]) {
      expect(buildAiSetupRows({ health: health(null, true), status: setup, backend: 'claude', aiWindow })
        .some((row) => row.client === 'codex')).toBe(false);
    }
  });

  it.each(['missing', 'unsupported', 'unknown'] as const)('Claude %s offers installation and copying only', (cli) => {
    const setup = status({ cli });
    setup.canPrompt = true;
    for (const aiWindow of [true, false]) for (const registered of registrations) {
      setup.items.claude.registered = registered;
      const row = buildAiSetupRows({ health: health(null, true), status: setup, backend: 'claude', aiWindow })
        .find((item) => item.client === 'claude')!;
      expect(row.action).toBeUndefined();
      expect(row.nextStep).toBe(registered === 'yes' ? undefined : 'Install Claude Code first');
      expect(row.installCommand).toBe(registered === 'yes' ? undefined : 'irm https://claude.ai/install.ps1 | iex');
      expect(row.command).toBe(registered === 'yes' ? undefined
        : 'claude mcp add --transport http --scope user realvirtual-CONNECT http://localhost:5100/mcp');
    }
  });

  it.each(['no-cli', 'custom-entry', 'linked-file', 'unsupported-cli'])('translates terminal detail %s for both clients', (detail) => {
    for (const client of ['claude', 'codex'] as const) {
      const message = aiSetupTerminalDetailText(detail, client);
      expect(message).toContain(client === 'claude' ? 'Claude Code' : 'Codex');
      expect(message).not.toContain(detail);
      expect(message).not.toBe(aiSetupTerminalDetailText(undefined, client));
      if (detail === 'no-cli') expect(message).toContain(client === 'claude'
        ? 'irm https://claude.ai/install.ps1 | iex' : 'npm install -g @openai/codex');
      else expect(message).toContain('copy command');
    }
  });

  it('unrecognized terminal details have a safe fallback', () => {
    expect(aiSetupTerminalDetailText('private-path-or-error', 'claude')).toBe('Not changed. Copy the command instead.');
  });

  it('only known hints become user text', () => {
    expect(aiSetupHintText('new-claude-session')).toBe('Start a new Claude Code session to see the CONNECT tools.');
    expect(aiSetupHintText('future-hint')).toBeNull();
    for (const text of texts([], aiSetupHintText('new-claude-session'), aiSetupHintText('future-hint'))) expectNoRawToken(text);
  });

  it.each([
    ['settings-unparsable', "Claude Code's settings.json could not be read as JSON, so CONNECT left it unchanged. Fix the file, then try again."],
    ['settings-too-large', "Claude Code's settings.json is too large for CONNECT to edit safely. Add the rule yourself: mcp__realvirtual-CONNECT__*"],
    ['linked-file', "Claude Code's settings.json is a linked file, so CONNECT left it unchanged. Add the rule yourself: mcp__realvirtual-CONNECT__*"],
    ['settings-changed', "Claude Code's settings.json changed while CONNECT was editing it. Try again."],
    ['settings-write-failed', 'CONNECT could not save the change. Try again.'],
    ['flag-store-failed', 'CONNECT could not save the change. Try again.'],
    ['private-path-or-error', 'Not changed.'],
    [undefined, 'Not changed.'],
  ])('tool approval detail %s has its own safe instruction', (detail, expected) => {
    const setup = status();
    setup.items.claude.registered = 'yes';
    setup.items.claude.toolsApproved = 'no';
    const rows = buildAiSetupRows({ health: health(null, true), status: setup, backend: 'claude' });
    const message = aiSetupTerminalDetailText(detail, 'claude', 'claudeTools');
    expect(message).toBe(expected);
    expect(message).not.toMatch(/copy.*command/i);
    for (const text of texts(rows, message)) {
      expectNoRawToken(text);
      expect(text).not.toContain('private-path-or-error');
    }
  });

  it.each([true, false])('dialog budget text, later=%s, contains no raw token', (later) => {
    const message = aiSetupCooldownText(later);
    expect(message).toBe(later ? 'CONNECT asked several times in the last hour. Try again later.'
      : 'CONNECT asked a moment ago. Try again in about a minute.');
    for (const text of texts([], message)) expectNoRawToken(text);
  });

  it.each(['absent', 'same', 'other-url', 'unreadable', 'no-project', 'read-only'] as const)
    ('project read state %s has safe checklist feedback', (state) => {
      const message = projectMcpStateText(state);
      expect(message).toBe(state === 'unreadable'
        ? "This project's .mcp.json could not be read, so CONNECT cannot update it."
        : state === 'same' ? "This project's .mcp.json already points to CONNECT"
          : state === 'other-url' ? "This project's .mcp.json points to another CONNECT address" : null);
      for (const text of texts([], message)) expectNoRawToken(text);
    });
});

describe('buildAiSetupRows from /health alone (an older CONNECT, plan-2499 2.2)', () => {
  it.each(TOKENS.filter((token) => !token.startsWith('LICENSE')))('token %s yields rows with a next step', (token) => {
    const rows = buildAiSetupRows({ health: health(token), status: null, backend: 'claude' });
    const first = firstMissingAiSetupRow(rows);
    if (token !== 'probing' && token !== 'unknown') {
      expect(first, `no missing row for ${token}`).not.toBeNull();
      expect(first!.nextStep).toBeTruthy();
    }
    for (const text of texts(rows)) expectNoRawToken(text);
  });

  it.each([
    ['unreachable', 'connect'],
    ['not-supported', 'connect'],
    ['origin-not-allowed', 'connect'],
    ['http-500', 'connect'],
    ['tray-disabled', 'promptWindow'],
    ['feature-disabled', 'promptWindow'],
    ['disabled', 'promptWindow'],
    ['no-cli', 'cli'],
    ['unsupported-cli', 'cli'],
    ['cli-path', 'cli'],
    ['cli-short-path', 'cli'],
    ['probe-timeout', 'cli'],
    ['unauthenticated', 'login'],
    ['login-unknown', 'login'],
  ])('the first missing row for %s is %s', (token, row) => {
    expect(firstMissingAiSetupRow(buildAiSetupRows({ health: health(token), status: null, backend: 'claude' }))?.id)
      .toBe(row);
  });

  it('an unreadable login answer asks for `claude auth status`, not a login (plan-2499 gate C)', () => {
    const login = firstMissingAiSetupRow(buildAiSetupRows({ health: health('login-unknown'), status: null, backend: 'claude' }));
    expect(login).toMatchObject({ id: 'login', command: 'claude auth status' });
    const withStatus = firstMissingAiSetupRow(buildAiSetupRows({
      health: health('login-unknown'), status: status({ login: 'unknown' }), backend: 'claude',
    }));
    expect(withStatus).toMatchObject({ id: 'login', command: 'claude auth status' });
  });

  it('a missing CLI offers the install command to copy', () => {
    const cli = buildAiSetupRows({ health: health('no-cli'), status: null, backend: 'claude' })
      .find((row) => row.id === 'cli')!;
    expect(cli.command).toContain('install.ps1');
  });

  it.each([
    ['claude', 'Claude Code'],
    ['codex', 'Codex'],
  ] as const)('shows the folder problem for %s from overall or per-backend health', (backend, label) => {
    for (const { reason, title, nextStep } of CLI_PATH_CASES) {
      const healthCases: AiSetupHealth[] = [
        { available: false, reason },
        health(reason),
        health('no-cli', false, reason),
      ];
      for (const cliHealth of healthCases) {
        const rows = buildAiSetupRows({ health: cliHealth, status: null, backend });
        expect(firstMissingAiSetupRow(rows)).toEqual({
          id: 'cli', state: 'missing', title: `${label} ${title}`, nextStep, group: 'window',
        });
        // plan-2508 F4: the undecidable login row offers nothing to do and is left out.
        expect(rows.find((row) => row.id === 'login')).toBeUndefined();
        expect(rows.find((row) => row.id === 'promptWindow')?.state).toBe('ok');
        for (const text of texts(rows)) expectNoRawToken(text);
      }
    }
  });

  it('reads the per-backend reason when the overall reason is about another backend', () => {
    const rows = buildAiSetupRows({ health: health(null, false, 'unauthenticated'), status: null, backend: 'claude' });
    expect(firstMissingAiSetupRow(rows)?.id).toBe('login');
  });

  it('a gateway that never answered shows a checking row, not a failure', () => {
    const rows = buildAiSetupRows({ health: null, status: null, backend: 'claude' });
    expect(rows).toEqual([expect.objectContaining({ id: 'connect', state: 'checking' })]);
  });
});

describe('buildAiSetupRows from /ai/setup-status', () => {
  it.each([
    ['claude', 'Claude Code'],
    ['codex', 'Codex'],
  ] as const)('prefers the %s status CLI reason over disabled or conflicting health', (backend, label) => {
    for (const { reason, title, nextStep } of CLI_PATH_CASES) {
      for (const healthReason of ['disabled', 'cli-path', 'cli-short-path']) {
        const setup = status();
        setup.items[backend] = { cli: 'unsupported', cliReason: reason, login: 'unknown', registered: 'unknown' };
        const parsed = parseAiSetupStatus(setup)!;
        expect(parsed.items[backend].cliReason).toBe(reason);
        const rows = buildAiSetupRows({ health: health(healthReason), status: parsed, backend });
        expect(firstMissingAiSetupRow(rows)).toEqual({
          id: 'cli', state: 'missing', title: `${label} ${title}`, nextStep, group: 'window',
        });
        for (const text of texts(rows)) expectNoRawToken(text);
      }
    }
  });

  it.each(['claude', 'codex'] as const)('maps the %s status CLI reason to unsupported while the CLI is unknown', (backend) => {
    for (const { reason, nextStep } of CLI_PATH_CASES) {
      const setup = status();
      setup.items[backend] = { cli: 'unknown', cliReason: reason, login: 'unknown', registered: 'unknown' };
      const rows = buildAiSetupRows({ health: health('disabled'), status: setup, backend });
      expect(firstMissingAiSetupRow(rows)).toMatchObject({ id: 'cli', state: 'missing', nextStep });
      for (const text of texts(rows)) expectNoRawToken(text);
    }
  });

  it.each([
    ['claude', 'Claude Code'],
    ['codex', 'Codex'],
  ] as const)('falls back to health for %s when the status CLI reason is absent or unknown', (backend, label) => {
    for (const cliReason of [undefined, 'future-cli-reason', null, 42]) {
      for (const { reason, title, nextStep } of CLI_PATH_CASES) {
        const setup = status();
        const parsed = parseAiSetupStatus({
          ...setup,
          items: { ...setup.items, [backend]: { cli: 'unsupported', cliReason, login: 'unknown', registered: 'unknown' } },
        })!;
        expect(parsed.items[backend]).not.toHaveProperty('cliReason');
        const rows = buildAiSetupRows({ health: health('no-cli', false, reason), status: parsed, backend });
        expect(firstMissingAiSetupRow(rows)).toEqual({
          id: 'cli', state: 'missing', title: `${label} ${title}`, nextStep, group: 'window',
        });
        for (const text of texts(rows)) {
          expectNoRawToken(text);
          expect(text).not.toContain('future-cli-reason');
        }
      }
    }
  });

  it('everything on: no missing row, in the order tab -> AI window -> clients (plan-2508 F1)', () => {
    const rows = buildAiSetupRows({
      health: health(null, true), status: status(), aiControl: true, channelConnected: true, backend: 'claude',
    });
    expect(firstMissingAiSetupRow(rows)).toBeNull();
    expect(rows.map((row) => row.id)).toEqual(['connect', 'registration', 'mcp', 'aiControl', 'promptWindow', 'cli', 'login', 'terminalClient']);
    expect(rows.map((row) => row.group)).toEqual(['tab', 'tab', 'tab', 'tab', 'window', 'window', 'window', 'clients']);
  });

  // plan-2508 F1 reorders the AI window's rows to "allowed, CLI, login" (plan-2499 had the CLI first). Rewritten in the
  // same commit: the prompt window is now the first missing row, and the login row that waits for the install offers
  // nothing to do, so it is left out (F4).
  it('the AI window rows read allowed -> CLI -> login; the login that waits for the install is left out', () => {
    const rows = buildAiSetupRows({
      health: health('tray-disabled'), status: status({ cli: 'missing', login: 'unknown', promptWindow: 'off' }),
      backend: 'claude',
    });
    expect(firstMissingAiSetupRow(rows)?.id).toBe('promptWindow');
    expect(rows.find((row) => row.id === 'promptWindow')).toMatchObject({ state: 'missing', fixableByEnable: true });
    expect(rows.find((row) => row.id === 'cli')).toMatchObject({ state: 'missing', command: 'irm https://claude.ai/install.ps1 | iex' });
    expect(rows.find((row) => row.id === 'login')).toBeUndefined();
  });

  it('with the prompt window off the login is not claimed missing (no account contact before consent)', () => {
    const rows = buildAiSetupRows({
      health: health('tray-disabled'), status: status({ promptWindow: 'off', login: 'unknown' }), backend: 'claude',
    });
    expect(rows.some((row) => row.id === 'login' && row.state === 'missing')).toBe(false);
    expect(firstMissingAiSetupRow(rows)?.id).toBe('promptWindow');
  });

  it.each([
    [{ mcp: 'off' as const }, 'mcp'],
    [{ mcp: 'restart-pending' as const }, 'mcp'],
    [{ cli: 'unsupported' as const }, 'cli'],
    [{ login: 'no' as const }, 'login'],
    [{ promptWindow: 'feature-off' as const }, 'promptWindow'],
  ])('status %o makes %s the first missing row', (overrides, row) => {
    const rows = buildAiSetupRows({ health: health('no-cli'), status: status(overrides), backend: 'claude' });
    const first = firstMissingAiSetupRow(rows);
    expect(first?.id).toBe(row);
    expect(first?.nextStep).toBeTruthy();
    for (const text of texts(rows)) expectNoRawToken(text);
  });

  it('a running login check reads as checking', () => {
    const rows = buildAiSetupRows({ health: health('probing'), status: status({ login: 'checking' }), backend: 'claude' });
    expect(rows.find((row) => row.id === 'login')?.state).toBe('checking');
  });

  it('a probe timeout named by /health wins over the status\' unknown CLI', () => {
    const rows = buildAiSetupRows({
      health: health('probe-timeout'), status: status({ cli: 'unknown', login: 'unknown' }), backend: 'claude',
    });
    expect(firstMissingAiSetupRow(rows)).toMatchObject({ id: 'cli', command: 'claude --version' });
  });

  it('AI control off in this tab is a fixable row', () => {
    const rows = buildAiSetupRows({ health: health(null, true), status: status(), aiControl: false, backend: 'claude' });
    expect(firstMissingAiSetupRow(rows)).toMatchObject({ id: 'aiControl', fixableByEnable: true });
  });
});

describe('licence refusals', () => {
  it('an unregistered CONNECT yields an inline registration row without an external URL', () => {
    const rows = buildAiSetupRows({
      health: health('tray-disabled'), status: null,
      licence: { code: 'LICENSE_REQUIRED', url: 'http://localhost:5100/' }, backend: 'claude',
    });
    expect(firstMissingAiSetupRow(rows)).toMatchObject({
      id: 'registration', registrationAction: 'register',
    });
    expect(rows.find(row => row.id === 'registration')?.link).toBeUndefined();
  });

  // CONNECT 1.12.1: an API-only CONNECT names the hosted viewer, which has no deep link into its
  // licence section, so the refusal's hint is what tells the user where to click.
  it('an API-only refusal also uses inline registration instead of the hosted URL and navigation hint', () => {
    const hint = 'In realvirtual WEB open the CONNECT panel, then CONNECT settings (gear icon) > License.';
    const rows = buildAiSetupRows({
      health: health('tray-disabled'), status: null,
      licence: { code: 'LICENSE_REQUIRED', url: 'https://web.realvirtual.io/demo/', hint }, backend: 'claude',
    });
    const row = firstMissingAiSetupRow(rows);
    expect(row).toMatchObject({
      id: 'registration', registrationAction: 'register',
    });
    expect(row?.link).toBeUndefined();
    expect(row?.nextStep).toBeUndefined();
  });

  it.each([false, true])('a licence without AI says so even with an older registration snapshot (%s)', stale => {
    const rows = buildAiSetupRows({
      health: health(null, true), status: null,
      licence: { code: 'LICENSE_FEATURE_NOT_INCLUDED', url: null }, backend: 'claude',
      ...(stale ? { licenseStatus: { state: 'Unlicensed' as const, gatewayAllowed: false,
        maxSignals: 0, admittedSignals: 0, effectiveNow: '', overLimitSignals: [] } } : {}),
    });
    expect(firstMissingAiSetupRow(rows)).toMatchObject({ id: 'registration' });
    expect(rows.find(row => row.id === 'registration')?.registrationAction).toBeUndefined();
    expect(firstMissingAiSetupRow(rows)?.title).toBe('Your licence does not include the AI window');
    for (const text of texts(rows)) expectNoRawToken(text);
  });
});

describe('pending rows claim nothing (plan-2499 acceptance M2)', () => {
  // plan-2508 F4: an undecidable row that offers nothing to do is left out instead of shown muted (plan-2499 showed
  // neutral pending titles). Nothing is claimed either way.
  it('an unknown install state shows no CLI or login row and claims nothing', () => {
    const rows = buildAiSetupRows({
      health: health('tray-disabled'), status: null,
      licence: { code: 'LICENSE_REQUIRED', url: null }, backend: 'claude',
    });
    expect(rows.find((row) => row.id === 'cli')).toBeUndefined();
    expect(rows.find((row) => row.id === 'login')).toBeUndefined();
    for (const row of rows) expect(row.title).not.toContain('after install');
  });

  it('a CLI known to be missing is shown; its login row, which offers nothing yet, is not', () => {
    const rows = buildAiSetupRows({ health: health('no-cli'), status: null, backend: 'codex' });
    expect(rows.find((row) => row.id === 'cli')?.title).toBe('Codex is not installed');
    expect(rows.find((row) => row.id === 'login')).toBeUndefined();
  });
});

describe('alignLoopbackUrl (plan-2499 acceptance M3)', () => {
  it('rewrites a loopback link on the gateway port to the gateway host', () => {
    expect(alignLoopbackUrl('http://127.0.0.1:5100/', 'http://localhost:5100')).toBe('http://localhost:5100/');
    expect(alignLoopbackUrl('http://127.0.0.1:5100/register?x=1', 'http://localhost:5100'))
      .toBe('http://localhost:5100/register?x=1');
  });

  it('leaves other ports, non-loopback links and non-loopback gateways alone', () => {
    expect(alignLoopbackUrl('http://127.0.0.1:5101/', 'http://localhost:5100')).toBe('http://127.0.0.1:5101/');
    expect(alignLoopbackUrl('https://portal.example/register', 'http://localhost:5100')).toBe('https://portal.example/register');
    expect(alignLoopbackUrl('http://127.0.0.1:5100/', 'http://192.168.1.20:5100')).toBe('http://127.0.0.1:5100/');
    expect(alignLoopbackUrl('not a url', 'http://localhost:5100')).toBe('not a url');
  });
});

describe('parseAiSetupStatus', () => {
  it('rejects what is not a status body', () => {
    expect(parseAiSetupStatus(null)).toBeNull();
    expect(parseAiSetupStatus({ error: 'forbidden' })).toBeNull();
  });

  it('maps unknown token values onto safe defaults', () => {
    const parsed = parseAiSetupStatus({ version: 1, items: { promptWindow: 'maybe', claude: { cli: 'x' } }, canPrompt: 'yes' })!;
    expect(parsed.items.promptWindow).toBe('off');
    expect(parsed.items.claude.cli).toBe('unknown');
    expect(parsed.canPrompt).toBe(false);
  });
});

describe('row sets with and without the AI window (plan-2499 Phase 2 F5)', () => {
  const ok = { available: false, reason: null };

  it('with the AI window: the tab rows, then prompt window and CLI (the login waits for the window, F4)', () => {
    const rows = buildAiSetupRows({ health: ok, status: status({ promptWindow: 'off' }), aiControl: false, backend: 'claude' });

    expect(rows.map((row) => row.id)).toEqual(['connect', 'registration', 'mcp', 'aiControl', 'promptWindow', 'cli', 'terminalClient']);
  });

  it('without the AI window: CONNECT, registration, MCP, AI control and the terminal-client row only', () => {
    const rows = buildAiSetupRows({
      health: ok, status: status({ promptWindow: 'off', cli: 'missing' }), aiControl: false, backend: 'claude', aiWindow: false,
    });

    expect(rows.map((row) => row.id)).toEqual(['connect', 'registration', 'mcp', 'aiControl', 'terminalClient']);
    const all = texts(rows).join('\n');
    // Fix round 2 F13: with the CLI missing the terminal row says "Install Claude Code first" and offers the install
    // command; no AI-window row, no CLI login row and no login command appears in any user-visible string.
    expect(all).not.toMatch(/AI window|log in|Logged in|claude auth status|codex login/i);
    expect(all).toContain('Install Claude Code first');
    const terminalRow = rows.find((row) => row.id === 'terminalClient')!;
    const commands = rows.flatMap((row) => [row.command, row.installCommand]).filter((value): value is string => !!value);
    for (const command of commands) {
      expect(command.startsWith('claude mcp add ') || command.startsWith('codex mcp add ') || command === terminalRow.installCommand,
        `unexpected command in the community row set: ${command}`).toBe(true);
    }
    expect(commands.filter((command) => command.startsWith('claude mcp add ')).length).toBe(1);
    expect(rows.some((row) => row.id === 'cli' || row.id === 'login' || row.id === 'promptWindow')).toBe(false);
    const terminal = rows.find((row) => row.id === 'terminalClient')!;
    expect(terminal.state).toBe('info');
    expect(terminal.command).toBe('claude mcp add --transport http --scope user realvirtual-CONNECT http://localhost:5100/mcp');
  });

  it('without the AI window and MCP off, the MCP row is the first missing one', () => {
    const rows = buildAiSetupRows({ health: ok, status: status({ mcp: 'off' }), aiControl: true, backend: 'claude', aiWindow: false });

    expect(firstMissingAiSetupRow(rows)?.id).toBe('mcp');
  });
});

describe('not paired (plan-2499 Phase 2 N3)', () => {
  const ok = { available: false, reason: null };

  // plan-2508 F2 makes the pairing row of an https page actionable (plan-2499 had it informational with a Settings step).
  it('an https page gets a missing pairing row with the connect-tab action', () => {
    const rows = buildAiSetupRows({ health: ok, status: null, aiControl: false, backend: 'claude', notPaired: 'pairable' });

    const pairing = rows.find((row) => row.id === 'pairing')!;
    expect(pairing.state).toBe('missing');
    expect(pairing.title).toBe('This page is not connected to CONNECT yet');
    expect(pairing.nextStep).toBe('CONNECT asks once in its tray whether this site may connect.');
    expect(pairing.action).toEqual({ kind: 'connect-tab' });
    expect(pairing.fixableByEnable).toBeUndefined();
    expect(firstMissingAiSetupRow(rows)?.id).toBe('pairing');
    // The undecidable registration row offers nothing and is left out (F4): pairing follows CONNECT directly.
    expect(rows.map((row) => row.id).slice(0, 2)).toEqual(['connect', 'pairing']);
  });

  it('a non-https page is told that pairing takes https pages only', () => {
    const rows = buildAiSetupRows({ health: ok, status: null, aiControl: false, backend: 'claude', notPaired: 'not-pairable' });

    expect(rows.find((row) => row.id === 'pairing')!.nextStep).toMatch(/^CONNECT pairs https pages only\./);
  });

  it('no pairing row without an origin refusal', () => {
    const rows = buildAiSetupRows({ health: ok, status: status(), aiControl: false, backend: 'claude' });

    expect(rows.some((row) => row.id === 'pairing')).toBe(false);
  });
});


describe('one flow: connect the tab first (plan-2508 F1-F4)', () => {
  const ok = { available: false, reason: null };

  it('with AI control off and no CLI the first missing row is aiControl, not the CLI (F1)', () => {
    const rows = buildAiSetupRows({ health: health('no-cli'), status: status({ cli: 'missing', login: 'unknown' }),
      aiControl: false, backend: 'claude' });
    expect(firstMissingAiSetupRow(rows)?.id).toBe('aiControl');
    const ids = rows.map((row) => row.id);
    expect(ids.indexOf('aiControl')).toBeLessThan(ids.indexOf('cli'));
    expect(rows.find((row) => row.id === 'cli')?.group).toBe('window');
  });

  it('rows of every group come in the order tab -> window -> clients', () => {
    const order = { tab: 0, window: 1, clients: 2 } as const;
    for (const aiControl of [true, false]) for (const promptWindow of ['on', 'off'] as const) {
      const rows = buildAiSetupRows({ health: ok, status: status({ promptWindow, cli: 'missing' }), aiControl,
        backend: 'claude', notPaired: null });
      const groups = rows.map((row) => order[row.group]);
      expect([...groups].sort((a, b) => a - b)).toEqual(groups);
    }
  });

  it('empty info rows are absent; info rows with a step stay (F4, gate finding 2)', () => {
    const rows = buildAiSetupRows({ health: health('tray-disabled'), status: null, backend: 'claude' });
    for (const row of rows) {
      if (row.state === 'info') expect(row.nextStep || row.command || row.installCommand || row.action || row.link).toBeTruthy();
    }
    expect(rows.find((row) => row.id === 'registration')).toBeUndefined();
  });

  it('a page that cannot pair keeps its informational row', () => {
    const rows = buildAiSetupRows({ health: ok, status: null, aiControl: false, backend: 'claude', notPaired: 'not-pairable' });
    expect(rows.find((row) => row.id === 'pairing')).toMatchObject({ state: 'info', nextStep: expect.stringMatching(/^CONNECT pairs https/) });
  });

  for (const aiWindow of [true, false]) {
    it(`an unregistered Claude Code and Codex row stays visible with its register action and copy command, aiWindow=${aiWindow}`, () => {
      const setup = status();
      setup.canPrompt = true;
      setup.items.codex = { cli: 'found', login: 'yes', registered: 'no' };
      setup.items.claude.registered = 'no';
      const rows = buildAiSetupRows({ health: ok, status: setup, aiControl: true, backend: 'claude', aiWindow });
      const claude = rows.find((row) => row.id === 'terminalClient')!;
      const codex = rows.find((row) => row.id === 'codexTerminalClient')!;
      expect(claude).toMatchObject({ state: 'info', group: 'clients', action: { kind: 'register', client: 'claude' } });
      expect(claude.command).toMatch(/^claude mcp add /);
      expect(codex).toMatchObject({ state: 'info', group: 'clients', action: { kind: 'register', client: 'codex' } });
      expect(codex.command).toMatch(/^codex mcp add /);
    });
  }

  it('AI control on but the channel not confirmed reads "checking", never connected (F3, gate finding 3)', () => {
    for (const channelConnected of [false, null, undefined]) {
      const input = { health: health(null, true), status: status(), aiControl: true, channelConnected, backend: 'claude' as const };
      const row = buildAiSetupRows(input).find((item) => item.id === 'aiControl')!;
      expect(row).toMatchObject({ state: 'checking', title: 'Connecting this tab to CONNECT…' });
      expect(aiSetupTabConnected(input)).toBe(false);
    }
    const connected = { health: health(null, true), status: status(), aiControl: true, channelConnected: true, backend: 'claude' as const };
    expect(buildAiSetupRows(connected).find((item) => item.id === 'aiControl')).toMatchObject({ state: 'ok' });
    expect(aiSetupTabConnected(connected)).toBe(true);
  });

  it('aiSetupTabConnected is false while connecting, after a drop, with the MCP server off and with AI control off', () => {
    expect(aiSetupTabConnected({ aiControl: true, channelConnected: null })).toBe(false); // connecting
    expect(aiSetupTabConnected({ aiControl: true, channelConnected: false })).toBe(false); // dropped / MCP off
    expect(aiSetupTabConnected({ aiControl: false, channelConnected: true })).toBe(false);
    expect(aiSetupTabConnected({ aiControl: null, channelConnected: true })).toBe(false);
    const mcpOff = buildAiSetupRows({ health: ok, status: null, aiControl: true, channelConnected: false,
      channelFailure: 'bridge-disabled', backend: 'claude', notPaired: 'pairable' });
    expect(firstMissingAiSetupRow(mcpOff)?.id).toBe('mcp');
    expect(mcpOff.find((row) => row.id === 'pairing')).toMatchObject({ state: 'info' });
    expect(mcpOff.find((row) => row.id === 'pairing')?.action).toBeUndefined();
  });

  it.each(['waiting', 'timeout', 'denied'] as const)('a connected channel suppresses stale %s pairing', (pairing) => {
    const input = { health: ok, status: null, aiControl: true, backend: 'claude' as const,
      notPaired: 'pairable' as const, pairing, channelFailure: 'pairing-denied' };
    expect(buildAiSetupRows({ ...input, channelConnected: true }).some(row => row.id === 'pairing')).toBe(false);
    expect(buildAiSetupRows({ ...input, channelConnected: false }).some(row => row.id === 'pairing')).toBe(true);
  });

  it('the pairing row: missing with connect-tab, checking while waiting, own text for denied and timeout', () => {
    const base = { health: ok, status: null, aiControl: false, backend: 'claude' as const, notPaired: 'pairable' as const };
    const pairing = (extra: Partial<Parameters<typeof buildAiSetupRows>[0]>) =>
      buildAiSetupRows({ ...base, ...extra }).find((row) => row.id === 'pairing')!;
    expect(pairing({})).toMatchObject({ state: 'missing', action: { kind: 'connect-tab' } });
    expect(pairing({ pairing: 'waiting', aiControl: true })).toMatchObject({ state: 'checking', title: 'Confirm in the CONNECT tray…' });
    expect(pairing({ aiControl: true, channelFailure: 'pairing-pending' })).toMatchObject({ state: 'checking' });
    const denied = pairing({ pairing: 'denied', aiControl: true });
    expect(denied).toMatchObject({ state: 'missing', title: 'CONNECT did not allow this page', action: { kind: 'connect-tab' } });
    expect(denied.nextStep).toContain('Pages allowed to use AI control');
    expect(pairing({ aiControl: true, channelFailure: 'pairing-denied' }).title).toBe('CONNECT did not allow this page');
    const timeout = pairing({ pairing: 'timeout', aiControl: true });
    expect(timeout).toMatchObject({ state: 'missing', title: 'CONNECT did not answer in time', action: { kind: 'connect-tab' } });
    for (const text of texts([denied, timeout])) expectNoRawToken(text);
  });

  it('the flow\'s terminal answer wins over the bridge\'s transient pairing-pending (review finding 1)', () => {
    const base = { health: ok, status: null, aiControl: true, backend: 'claude' as const, notPaired: 'pairable' as const,
      channelFailure: 'pairing-pending' };
    const pairing = (extra: Partial<Parameters<typeof buildAiSetupRows>[0]>) =>
      buildAiSetupRows({ ...base, ...extra }).find((row) => row.id === 'pairing')!;
    expect(pairing({ pairing: 'timeout' }))
      .toMatchObject({ state: 'missing', title: 'CONNECT did not answer in time', action: { kind: 'connect-tab' } });
    expect(pairing({ pairing: 'denied' }))
      .toMatchObject({ state: 'missing', title: 'CONNECT did not allow this page', action: { kind: 'connect-tab' } });
    // Without a terminal flow state the bridge token still reads as waiting (a pairing started from Settings).
    expect(pairing({ pairing: 'idle' })).toMatchObject({ state: 'checking', title: 'Confirm in the CONNECT tray…' });
  });

  it('a refused page claims nothing about the AI window: CONNECT runs, no CLI or login row, nothing "checking"', () => {
    const rows = buildAiSetupRows({ health: health('origin-not-allowed'), status: null, aiControl: false,
      backend: 'claude', notPaired: 'pairable' });
    expect(rows.find((row) => row.id === 'connect')?.state).toBe('ok');
    expect(rows.some((row) => row.group === 'window' && row.state === 'checking')).toBe(false);
    expect(rows.find((row) => row.id === 'cli')).toBeUndefined();
    expect(firstMissingAiSetupRow(rows)?.id).toBe('pairing');
  });

  it('the tray path names the new and the old entry name (plan-2508 Annahme)', () => {
    const rows = buildAiSetupRows({ health: ok, status: status({ promptWindow: 'off' }), aiControl: true,
      channelConnected: true, backend: 'claude' });
    expect(rows.find((row) => row.id === 'promptWindow')?.nextStep)
      .toBe('In the CONNECT tray choose Details > MCP server > Allow AI window (Allow prompt window in older versions), then check again.');
  });
});
