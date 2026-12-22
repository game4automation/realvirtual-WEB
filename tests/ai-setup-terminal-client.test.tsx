// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { ThemeProvider } from '@mui/material/styles';
import { rvDarkTheme } from '../src/core/hmi/theme';
import { AiSetupFlow } from '../src/core/hmi/AiSetupChecklist';
import {
  abandonAiSetupRequest, canRegisterTerminalClient, enableAi, registerTerminalClient, resetAiSetupControllerForTests,
} from '../src/core/hmi/ai-setup-controller';
import { type AiSetupRequestResult } from '../src/core/hmi/ai-setup-client';

type Request = { items: string[]; requestId: string };
const env = vi.hoisted(() => ({
  gateway: 'http://localhost:5100', posts: [] as Request[],
  claudeCli: 'found', claudeRegistered: 'no', codexRegistered: 'no', toolsApproved: 'no', statusReads: 0,
  answer: null as null | ((body: Request) => Response | Promise<Response>),
}));

vi.mock('../src/core/project/project-store', () => {
  const snapshot = { project: null, writable: false };
  const store = {
    getProject: () => null, getBackend: () => null, getProjectDir: () => null, isWritable: () => false,
    getSnapshot: () => snapshot, subscribe: () => () => {},
  };
  return { getProjectStore: () => store };
});
vi.mock('../src/core/hmi/connect-state', async (original) => ({
  ...await original<typeof import('../src/core/hmi/connect-state')>(),
  getConnectSnapshot: () => ({ serverUrl: env.gateway }),
}));

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), {
  status, headers: { 'Content-Type': 'application/json' },
});

vi.mock('../src/core/hmi/connect-rest', async (original) => ({
  ...await original<typeof import('../src/core/hmi/connect-rest')>(),
  connectRestFetch: vi.fn(async (url: string, init?: RequestInit) => {
    if (new URL(url).pathname === '/ai/setup') {
      const body = JSON.parse(String(init?.body)) as Request;
      env.posts.push(body);
      return env.answer?.(body) ?? json({
        results: Object.fromEntries(body.items.map((item) => [item, 'done'])), requestId: body.requestId,
        hints: body.items.includes('claudeCode') ? ['new-claude-session', 'unknown-hint'] : [],
      });
    }
    if (new URL(url).pathname === '/ai/setup-status') env.statusReads++;
    return json({
      version: 1, canPrompt: true, consentVersion: '2026-11', mcpUrl: 'http://localhost:5100/mcp',
      items: {
        promptWindow: 'on', localAgents: 'on', mcp: 'on',
        claude: { cli: env.claudeCli, login: 'yes', registered: env.claudeRegistered, toolsApproved: env.toolsApproved },
        codex: { cli: 'found', login: 'yes', registered: env.codexRegistered },
      },
    });
  }),
}));

function flow(aiWindow = true) {
  const bridge = { setEnabled: vi.fn() };
  const view = render(<ThemeProvider theme={rvDarkTheme}>
    <AiSetupFlow backend="claude" aiControl={true} bridge={bridge} aiWindow={aiWindow} />
  </ThemeProvider>);
  return { ...view, bridge };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

beforeEach(() => {
  env.gateway = 'http://localhost:5100'; env.posts = []; env.answer = null;
  env.claudeCli = 'found'; env.claudeRegistered = 'no'; env.codexRegistered = 'no';
  env.toolsApproved = 'no'; env.statusReads = 0;
  resetAiSetupControllerForTests();
});
afterEach(() => { cleanup(); abandonAiSetupRequest(); });

describe('terminal client registration', () => {
  it.each([
    ['Claude Code', ['claudeCode', 'claudeTools']], ['Codex', ['codex']],
  ] as const)('Register %s posts the exact items and does not switch AI control', async (label, items) => {
    const { bridge } = flow();
    fireEvent.click(await screen.findByRole('button', { name: `Register CONNECT in ${label}` }));
    await waitFor(() => expect(env.posts).toHaveLength(1));
    expect(env.posts[0].items).toEqual(items);
    expect(env.posts[0].requestId).toMatch(/^[A-Za-z0-9_-]{1,64}$/);
    expect(bridge.setEnabled).not.toHaveBeenCalled();
    if (label === 'Claude Code') {
      expect(await screen.findByText('Start a new Claude Code session to see the CONNECT tools.')).toBeTruthy();
    }
    expect(screen.queryByText('unknown-hint')).toBeNull();
    expect(screen.queryByRole('button', { name: /this project's/ })).toBeNull();
    await waitFor(() => expect(env.statusReads).toBe(2));
  });

  for (const aiWindow of [true, false]) {
    it.each(['missing', 'unsupported', 'unknown'])(`Claude %s keeps installation and copying, aiWindow=${aiWindow}`, async (cli) => {
      env.claudeCli = cli;
      flow(aiWindow);
      const step = await screen.findByText('Install Claude Code first');
      expect(step.closest('li')?.textContent).toContain('irm https://claude.ai/install.ps1 | iex');
      expect(step.closest('li')?.textContent).toContain('claude mcp add --transport http --scope user realvirtual-CONNECT');
      expect(screen.queryByRole('button', { name: 'Register CONNECT in Claude Code' })).toBeNull();
      expect(env.posts).toHaveLength(0);
    });

    it.each(['Claude Code', 'Codex'])(`refreshes %s registration from status once, aiWindow=${aiWindow}`, async (label) => {
      env.answer = (body) => {
        if (label === 'Claude Code') env.claudeRegistered = 'yes';
        else env.codexRegistered = 'yes';
        return json({ requestId: body.requestId, results: label === 'Claude Code'
          ? { claudeCode: 'done', claudeTools: 'declined' } : { codex: 'unchanged' } });
      };
      const { bridge } = flow(aiWindow);
      fireEvent.click(await screen.findByRole('button', { name: `Register CONNECT in ${label}` }));
      await screen.findByText(`CONNECT is registered in ${label}`);
      expect(env.statusReads).toBe(2);
      expect(screen.queryByRole('button', { name: `Register CONNECT in ${label}` })).toBeNull();
      if (label === 'Claude Code') {
        expect(screen.getByText('Claude Code asks before each CONNECT tool call')).toBeTruthy();
        expect(screen.getByRole('button', { name: 'Allow without asking…' })).toBeTruthy();
      }
      expect(bridge.setEnabled).not.toHaveBeenCalled();
    });

    it(`Allow without asking requests only tool approval, aiWindow=${aiWindow}`, async () => {
      env.claudeRegistered = 'yes';
      env.answer = (body) => {
        env.toolsApproved = 'yes';
        return json({ requestId: body.requestId, results: { claudeTools: 'done' } });
      };
      const { bridge } = flow(aiWindow);
      await screen.findByText('Claude Code asks before each CONNECT tool call');
      fireEvent.click(screen.getByRole('button', { name: 'Allow without asking…' }));
      await screen.findByText('Claude Code may use the CONNECT tools without asking');
      expect(env.posts).toHaveLength(1);
      expect(env.posts[0].items).toEqual(['claudeTools']);
      expect(env.statusReads).toBe(2);
      expect(screen.queryByRole('button', { name: 'Allow without asking…' })).toBeNull();
      expect(bridge.setEnabled).not.toHaveBeenCalled();
    });
  }

  it('a successful answer does not invent a registered state when status still says unknown', async () => {
    env.claudeRegistered = 'unknown';
    flow();
    fireEvent.click(await screen.findByRole('button', { name: 'Register CONNECT in Claude Code' }));
    await waitFor(() => expect(env.statusReads).toBe(2));
    expect(screen.queryByText('CONNECT is registered in Claude Code')).toBeNull();
    expect(screen.getByText('Use CONNECT from Claude Code (optional)')).toBeTruthy();
  });

  it.each([
    ['Claude Code', 'claudeCode', 'no-cli', 'Install Claude Code first'],
    ['Claude Code', 'claudeCode', 'custom-entry', 'Your existing Claude Code entry has custom settings.'],
    ['Claude Code', 'claudeCode', 'linked-file', 'Claude Code settings use a linked file.'],
    ['Codex', 'codex', 'unsupported-cli', 'This Codex version does not support automatic setup.'],
    ['Claude Code', 'claudeCode', 'unrecognized-private-detail', 'Not changed. Copy the command instead.'],
  ])('shows a readable %s refusal for %s / %s', async (label, item, detail, sentence) => {
    env.answer = (body) => json({ requestId: body.requestId,
      results: { ...Object.fromEntries(body.items.map((key) => [key, 'unchanged'])), [item]: 'failed' },
      details: { [item]: detail },
    });
    flow();
    fireEvent.click(await screen.findByRole('button', { name: `Register CONNECT in ${label}` }));
    const message = await screen.findByText((text) => text.startsWith(sentence));
    expect(message.closest('li')?.textContent).toContain(label === 'Claude Code' ? 'claude mcp add' : 'codex mcp add');
    expect(screen.queryByText((text) => text.includes(detail))).toBeNull();
  });

  it('failed keeps the fallback message beside the row and the copy command', async () => {
    env.answer = (body) => json({ requestId: body.requestId, results: { claudeCode: 'failed', claudeTools: 'unchanged' } });
    flow();
    fireEvent.click(await screen.findByRole('button', { name: 'Register CONNECT in Claude Code' }));
    const message = await screen.findByText('Not changed. Copy the command instead.');
    expect(message.closest('li')?.textContent).toContain('claude mcp add --transport http --scope user realvirtual-CONNECT');
  });

  for (const action of ['register', 'allow-tools'] as const) {
    it.each([
      ['settings-unparsable', "Claude Code's settings.json could not be read as JSON, so CONNECT left it unchanged. Fix the file, then try again."],
      ['settings-too-large', "Claude Code's settings.json is too large for CONNECT to edit safely. Add the rule yourself: mcp__realvirtual-CONNECT__*"],
      ['linked-file', "Claude Code's settings.json is a linked file, so CONNECT left it unchanged. Add the rule yourself: mcp__realvirtual-CONNECT__*"],
      ['settings-changed', "Claude Code's settings.json changed while CONNECT was editing it. Try again."],
      ['settings-write-failed', 'CONNECT could not save the change. Try again.'],
      ['flag-store-failed', 'CONNECT could not save the change. Try again.'],
      ['unrecognized-private-detail', 'Not changed.'],
      [undefined, 'Not changed.'],
    ])(`${action}: tool approval detail %s reaches its sub-line and clears on Check again`, async (detail, sentence) => {
      env.claudeRegistered = action === 'register' ? 'no' : 'yes';
      env.answer = (body) => {
        env.claudeRegistered = 'yes';
        return json({ requestId: body.requestId, results: { claudeCode: 'done', claudeTools: 'failed' },
          details: { claudeTools: detail } });
      };
      flow();
      fireEvent.click(await screen.findByRole('button', { name: action === 'register'
        ? 'Register CONNECT in Claude Code' : 'Allow without asking…' }));
      const message = await screen.findByText(sentence);
      await screen.findByText('CONNECT is registered in Claude Code');
      const row = message.closest('li')!;
      expect(row.textContent).toContain('Claude Code asks before each CONNECT tool call');
      expect(row.textContent).not.toMatch(/copy.*command|claude mcp add/i);
      if (detail) expect(document.body.textContent).not.toContain(detail);
      await waitFor(() => expect(screen.getByRole('button', { name: 'Check again' }).hasAttribute('disabled')).toBe(false));
      fireEvent.click(screen.getByRole('button', { name: 'Check again' }));
      await waitFor(() => expect(screen.queryByText(sentence)).toBeNull());
    });
  }

  it('a successful approval clears the preceding failure', async () => {
    env.claudeRegistered = 'yes';
    env.answer = (body) => json({ requestId: body.requestId, results: { claudeTools: 'failed' },
      details: { claudeTools: 'settings-changed' } });
    flow();
    fireEvent.click(await screen.findByRole('button', { name: 'Allow without asking…' }));
    const sentence = "Claude Code's settings.json changed while CONNECT was editing it. Try again.";
    await screen.findByText(sentence);
    await waitFor(() => expect(screen.getByRole('button', { name: 'Allow without asking…' }).hasAttribute('disabled')).toBe(false));
    env.answer = (body) => {
      env.toolsApproved = 'yes';
      return json({ requestId: body.requestId, results: { claudeTools: 'done' } });
    };
    fireEvent.click(screen.getByRole('button', { name: 'Allow without asking…' }));
    await screen.findByText('Claude Code may use the CONNECT tools without asking');
    expect(screen.queryByText(sentence)).toBeNull();
  });

  it('registration shows one session hint until Check again; approval and reopening do not restore it', async () => {
    const hint = 'Start a new Claude Code session to see the CONNECT tools.';
    const permanentStep = 'Start a new Claude Code session afterwards.';
    env.answer = (body) => {
      env.claudeRegistered = 'yes';
      return json({ requestId: body.requestId, results: { claudeCode: 'done', claudeTools: 'declined' },
        hints: ['new-claude-session', 'new-claude-session'] });
    };
    const view = flow();
    await screen.findByText(permanentStep);
    expect(screen.queryByText(hint)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Register CONNECT in Claude Code' }));
    await screen.findByText('CONNECT is registered in Claude Code');
    expect(screen.getAllByText(hint)).toHaveLength(1);
    expect(screen.queryByText(permanentStep)).toBeNull();
    expect(document.querySelector('[data-rv-ai-setup-row="terminalClient"]')?.textContent).not.toContain('claude mcp add');
    await waitFor(() => expect(screen.getByRole('button', { name: 'Check again' }).hasAttribute('disabled')).toBe(false));
    fireEvent.click(screen.getByRole('button', { name: 'Check again' }));
    await waitFor(() => expect(screen.queryByText(hint)).toBeNull());
    await waitFor(() => expect(screen.getByRole('button', { name: 'Allow without asking…' }).hasAttribute('disabled')).toBe(false));
    env.answer = (body) => {
      env.toolsApproved = 'yes';
      return json({ requestId: body.requestId, results: { claudeTools: 'done' }, hints: ['new-claude-session'] });
    };
    fireEvent.click(screen.getByRole('button', { name: 'Allow without asking…' }));
    await screen.findByText('Claude Code may use the CONNECT tools without asking');
    expect(screen.queryByText(hint)).toBeNull();
    view.unmount();
    flow();
    await screen.findByText('CONNECT is registered in Claude Code');
    expect(screen.queryByText(hint)).toBeNull();
    expect(screen.queryByText(permanentStep)).toBeNull();
  });

  it.each(['unchanged', 'declined', 'failed'] as const)('%s registration cannot show a session hint', async (result) => {
    env.answer = (body) => json({ requestId: body.requestId,
      results: { claudeCode: result, claudeTools: 'unchanged' }, hints: ['new-claude-session'] });
    flow();
    fireEvent.click(await screen.findByRole('button', { name: 'Register CONNECT in Claude Code' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Check again' }).hasAttribute('disabled')).toBe(false));
    expect(screen.queryByText('Start a new Claude Code session to see the CONNECT tools.')).toBeNull();
  });

  it.each(['cooldown', 'too-many-dialogs'])('%s disables the terminal action until Check again', async (error) => {
    env.answer = () => json({ error, retryAfterSeconds: error === 'cooldown' ? 57 : 30 }, 429);
    flow();
    fireEvent.click(await screen.findByRole('button', { name: 'Register CONNECT in Claude Code' }));
    const message = error === 'cooldown' ? 'CONNECT asked a moment ago. Try again in about a minute.'
      : 'CONNECT asked several times in the last hour. Try again later.';
    await screen.findByText(message);
    expect(screen.getByRole('button', { name: 'Register CONNECT in Claude Code' }).hasAttribute('disabled')).toBe(true);
    expect(document.body.textContent).not.toContain(error);
    await waitFor(() => expect(screen.getByRole('button', { name: 'Register CONNECT in Codex' }).hasAttribute('disabled')).toBe(false));
    env.answer = (body) => json({ requestId: body.requestId, results: { codex: 'done' } });
    fireEvent.click(screen.getByRole('button', { name: 'Register CONNECT in Codex' }));
    await waitFor(() => expect(env.posts).toHaveLength(2));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Check again' }).hasAttribute('disabled')).toBe(false));
    expect(screen.getByRole('button', { name: 'Register CONNECT in Claude Code' }).hasAttribute('disabled')).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'Check again' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Register CONNECT in Claude Code' }).hasAttribute('disabled')).toBe(false));
    expect(screen.queryByText(message)).toBeNull();
  });

  it('400 latches both actions off, keeps copy commands, and survives Check again and reopening', async () => {
    env.answer = () => json({ error: 'unknown-item' }, 400);
    const view = flow();
    fireEvent.click(await screen.findByRole('button', { name: 'Register CONNECT in Claude Code' }));
    await waitFor(() => expect(screen.queryByRole('button', { name: /Register CONNECT in/ })).toBeNull());
    expect(screen.getByText('claude mcp add --transport http --scope user realvirtual-CONNECT http://localhost:5100/mcp')).toBeTruthy();
    expect(screen.getByText('codex mcp add realvirtual-CONNECT --url http://localhost:5100/mcp')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Check again' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Check again' }).hasAttribute('disabled')).toBe(false));
    view.unmount(); flow();
    await screen.findByText('Use CONNECT from Claude Code (optional)');
    expect(screen.queryByRole('button', { name: /Register CONNECT in/ })).toBeNull();
    expect(env.posts).toHaveLength(1);
    expect(canRegisterTerminalClient('http://localhost:5200')).toBe(true);
  });

  it('a gateway switch ignores a late hint in the mounted checklist', async () => {
    const pending = deferred<Response>();
    env.answer = () => pending.promise;
    flow();
    fireEvent.click(await screen.findByRole('button', { name: 'Register CONNECT in Claude Code' }));
    await waitFor(() => expect(env.posts).toHaveLength(1));
    env.gateway = 'http://localhost:5200';
    await act(async () => pending.resolve(json({
      requestId: env.posts[0].requestId, results: { claudeCode: 'done', claudeTools: 'done' }, hints: ['new-claude-session'],
    })));
    expect(screen.queryByText('Start a new Claude Code session to see the CONNECT tools.')).toBeNull();
  });

  it.each(['newer-enable', 'newer-terminal', 'closed', 'wrong-id'] as const)('ignores a stale answer: %s', async (reason) => {
    const pending = deferred<AiSetupRequestResult>();
    const deps = { bridge: null, request: vi.fn(() => pending.promise), newRequestId: () => 'first' };
    const first = registerTerminalClient('claude', deps);
    if (reason === 'closed') abandonAiSetupRequest();
    if (reason.startsWith('newer')) {
      const next = { bridge: null, request: vi.fn(async (): Promise<AiSetupRequestResult> => ({
        kind: 'answered', requestId: 'second', consentVersion: '', results: { codex: 'done' },
      })), newRequestId: () => 'second' };
      if (reason === 'newer-enable') await enableAi(['mcp'], next);
      else await registerTerminalClient('codex', next);
    }
    pending.resolve({ kind: 'answered', requestId: reason === 'wrong-id' ? 'wrong' : 'first',
      consentVersion: '', results: { claudeCode: 'done', claudeTools: 'done' }, hints: ['new-claude-session'] });
    expect(await first).toEqual({ kind: 'stale' });
  });

  it('a stale 400 cannot hide actions for a different gateway', async () => {
    const pending = deferred<AiSetupRequestResult>();
    const first = registerTerminalClient('claude', { bridge: null, request: () => pending.promise });
    env.gateway = 'http://localhost:5200';
    pending.resolve({ kind: 'error', status: 400 });
    expect(await first).toEqual({ kind: 'stale' });
    expect(canRegisterTerminalClient('http://localhost:5100')).toBe(true);
  });
});
