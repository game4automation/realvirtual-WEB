// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * Send while it runs (plan-2479 2.3b): Claude follow-ups into the running run with runId + messageId
 * and a delivery chip; the queue (Codex always, Claude when the run could not take a message) with
 * its binding, its valid-prefix resume and its paused / failed states.
 */

import { type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { ThemeProvider } from '@mui/material/styles';

const mocks = vi.hoisted(() => ({
  messageResponses: [] as Array<Response | Error>,
}));

vi.mock('../src/hooks/use-mobile-layout', async (importOriginal) => ({
  ...await importOriginal<typeof import('../src/hooks/use-mobile-layout')>(),
  useMobileLayout: () => false,
}));

// The follow-up endpoint answers from a script; every other CONNECT call is the panel's health refresh.
vi.mock('../src/core/hmi/connect-rest', async (importOriginal) => ({
  ...await importOriginal<typeof import('../src/core/hmi/connect-rest')>(),
  connectRestFetch: vi.fn(async (url: string) => {
    if (url.endsWith('/ai/prompt/message')) {
      const next = mocks.messageResponses.shift();
      if (!next) throw new Error('no scripted /ai/prompt/message answer');
      if (next instanceof Error) throw next;
      return next;
    }
    return new Response(JSON.stringify({
      status: 'ok',
      aiPrompt: {
        available: true, reason: null, workspaceKey: 'workspace-test',
        backends: { claude: { available: true, reason: null }, codex: { available: true, reason: null } },
      },
    }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  }),
}));

import { connectRestFetch } from '../src/core/hmi/connect-rest';
import { grantAiBridgeConsent, revokeAiBridgeConsent } from '../src/core/hmi/ai-consent-store';
import { AI_PROMPT_BACKEND_KEY, AI_PROMPT_SESSIONS_KEY } from '../src/core/hmi/rv-storage-keys';
import { rvDarkTheme } from '../src/core/hmi/theme';
import { LeftPanelManager } from '../src/core/hmi/left-panel-manager';
import { UIPluginRegistry } from '../src/core/rv-ui-registry';
import { RVViewerProvider } from '../src/hooks/use-viewer';
import { setBridgeTabKey } from '../src/plugins/mcp-bridge/rv-mcp-tab-key';
import { modeManagerDouble } from './fixtures/mode-manager-double';
import { AiPromptPanel } from '../../realvirtual-WebViewer-Private~/src/plugins/ai-prompt/AiPromptPanel';
import {
  MAX_AI_QUEUE_BYTES,
  createAiPromptStore,
  takeAiQueuePrefix,
  type AiPromptStore,
} from '../../realvirtual-WebViewer-Private~/src/plugins/ai-prompt/ai-prompt-store';
import { AiPromptStreamError, type RunAiPromptStreamOptions } from '../../realvirtual-WebViewer-Private~/src/plugins/ai-prompt/ai-prompt-stream';
import { sendAiPromptMessage, type AiMessageOutcome, type SendAiPromptMessageOptions } from '../../realvirtual-WebViewer-Private~/src/plugins/ai-prompt/ai-prompt-message';
import type { AiPromptHealth } from '../../realvirtual-WebViewer-Private~/src/plugins/ai-prompt/ai-prompt-health';
import type { AiPromptAttachment, AiQueuedMessage } from '../../realvirtual-WebViewer-Private~/src/plugins/ai-prompt/ai-prompt-parser';

const RUN = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

// ---- harness -------------------------------------------------------------------------------------

let workspaceKey = 'workspace-test';
let healthListener: (() => void) | null = null;
const health = (): AiPromptHealth => ({
  available: true, reason: null, workspaceKey,
  backends: { claude: { available: true, reason: null }, codex: { available: true, reason: null } },
});
const deps = {
  getHealth: health,
  subscribeHealth: (listener: () => void) => { healthListener = listener; return () => { healthListener = null; }; },
  refreshHealth: async () => health(),
  setBusy: () => undefined,
  deleteAttachments: async () => undefined,
  requestFrame: (callback: FrameRequestCallback): number => { queueMicrotask(() => callback(0)); return 1; },
};

interface RunControl {
  options: RunAiPromptStreamOptions;
  line(event: Record<string, unknown>): Promise<void>;
  finish(): Promise<void>;
  fail(error: unknown): Promise<void>;
}

/** Each runStream call becomes one controllable run; aborting rejects like fetch does. */
function runs() {
  const list: RunControl[] = [];
  const fn = vi.fn((options: RunAiPromptStreamOptions) => new Promise<void>((resolve, reject) => {
    list.push({
      options,
      line: async (event) => act(async () => { options.onLine(JSON.stringify(event)); await settle(); }),
      finish: async () => act(async () => { resolve(); await settle(); }),
      fail: async (error) => act(async () => { reject(error); await settle(); }),
    });
    options.signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true });
  }));
  return { fn, list, at: (index: number) => list[index]! };
}

async function settle(): Promise<void> {
  for (let i = 0; i < 5; i++) await new Promise((resolve) => setTimeout(resolve, 0));
}

const accepted = async (_options: SendAiPromptMessageOptions): Promise<AiMessageOutcome> => ({ kind: 'status', status: 'accepted' });

function file(name: string, size = 3): AiPromptAttachment {
  return { id: crypto.randomUUID(), name, size, kind: 'text', blob: new Blob(['x'.repeat(size)], { type: 'text/plain' }) };
}

const userEntry = (store: AiPromptStore, text: string) => store.getSnapshot().entries
  .find((entry) => entry.kind === 'user' && entry.text === text);
const queue = (store: AiPromptStore) => store.getSnapshot().queue ?? [];

async function claudeRunWithId(store: AiPromptStore, r: ReturnType<typeof runs>, index = 0): Promise<RunControl> {
  void store.submit('First prompt');
  await act(settle);
  const run = r.at(index);
  await run.line({ type: 'connect_run', runId: RUN });
  await run.line({ type: 'system', subtype: 'init', session_id: 'claude-session' });
  return run;
}

async function endClean(run: RunControl, backend: 'claude' | 'codex' = 'claude'): Promise<void> {
  await run.line(backend === 'claude' ? { type: 'result', duration_ms: 1000 } : { type: 'turn.completed' });
  await run.line({ type: 'connect_exit', code: 0 });
  await run.finish();
}

async function codexRun(store: AiPromptStore, r: ReturnType<typeof runs>, index = 0): Promise<RunControl> {
  store.setBackend('codex');
  void store.submit('Codex prompt');
  await act(settle);
  const run = r.at(index);
  await run.line({ type: 'thread.started', thread_id: 'codex-thread' });
  return run;
}

function createViewer() {
  const editorSnapshot = { panelOpen: false, settingsOpen: false };
  return {
    leftPanelManager: new LeftPanelManager(),
    uiRegistry: new UIPluginRegistry(),
    modes: modeManagerDouble(),
    getPlugin: (id: string) => {
      if (id === 'rv-extras-editor') {
        return { subscribe: () => () => undefined, getSnapshot: () => editorSnapshot, togglePanel: vi.fn(), setSettingsOpen: vi.fn() };
      }
      if (id === 'mcp-bridge') {
        return {
          getSnapshot: () => ({
            connected: true, port: '5100', toolCount: 0, toolNames: [], enabled: true, aiEnabled: true,
            reconnectAttempt: 0, reconnectDelay: 0, serverStatus: null, target: 'ws://localhost:5100/webviewer', failure: 'none',
          }),
        };
      }
      return null;
    },
    on: () => () => undefined,
  };
}

function renderPanel(node: ReactNode) {
  return render(
    <ThemeProvider theme={rvDarkTheme}>
      <RVViewerProvider value={createViewer() as never}>{node}</RVViewerProvider>
    </ThemeProvider>,
  );
}

beforeEach(() => {
  localStorage.removeItem(AI_PROMPT_BACKEND_KEY);
  localStorage.removeItem(AI_PROMPT_SESSIONS_KEY);
  workspaceKey = 'workspace-test';
  healthListener = null;
  mocks.messageResponses.length = 0;
  grantAiBridgeConsent();
});

afterEach(() => {
  cleanup();
  revokeAiBridgeConsent();
  setBridgeTabKey(null);
  vi.restoreAllMocks();
});

// ---- Claude: follow-ups into the running run ------------------------------------------------------

describe('Claude follow-up into the running run', () => {
  it('keeps the input active, sends runId + messageId and moves the chip sent -> delivered', async () => {
    const r = runs();
    const sendMessage = vi.fn(accepted);
    const store = createAiPromptStore({ ...deps, runStream: r.fn, sendMessage });
    renderPanel(<AiPromptPanel open onClose={vi.fn()} store={store} />);
    const input = screen.getByRole('textbox', { name: 'AI prompt' });

    fireEvent.change(input, { target: { value: 'First prompt' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    await act(settle);
    const run = r.at(0);
    expect(run.options.messageId).toMatch(GUID);
    await run.line({ type: 'connect_run', runId: RUN });
    await run.line({ type: 'connect_message_delivered', messageId: run.options.messageId });
    expect(userEntry(store, 'First prompt')?.delivery).toBe('delivered');

    expect(input).toBeEnabled();
    fireEvent.change(input, { target: { value: 'Also check the gripper' } });
    expect(screen.getByRole('button', { name: 'Send' })).toBeEnabled();
    fireEvent.keyDown(input, { key: 'Enter' });
    await act(settle);

    expect(r.fn).toHaveBeenCalledTimes(1);
    expect(sendMessage).toHaveBeenCalledTimes(1);
    const sent = sendMessage.mock.calls[0]![0] as SendAiPromptMessageOptions;
    expect(sent).toMatchObject({ runId: RUN, prompt: 'Also check the gripper', conversationId: store.getConversationId() });
    expect(sent.messageId).toMatch(GUID);
    expect(sent.messageId).not.toBe(run.options.messageId);
    expect(input).toHaveValue('');
    await waitFor(() => expect(screen.getAllByText('Sent').length).toBe(1));

    await run.line({ type: 'connect_message_delivered', messageId: sent.messageId });
    expect(userEntry(store, 'Also check the gripper')?.delivery).toBe('delivered');
    await waitFor(() => expect(screen.getAllByText('Delivered').length).toBe(2));
    expect(screen.getByRole('button', { name: 'Stop answer' })).toBeEnabled();
    store.dispose();
  });

  it('a lost answer is asked again with the SAME messageId and the stored result resolves the chip', async () => {
    const r = runs();
    const sendMessage = vi.fn<(o: SendAiPromptMessageOptions) => Promise<AiMessageOutcome>>()
      .mockRejectedValueOnce(new TypeError('Failed to fetch'))
      .mockResolvedValueOnce({ kind: 'status', status: 'delivered' });
    const store = createAiPromptStore({ ...deps, runStream: r.fn, sendMessage });
    await claudeRunWithId(store, r);
    await act(async () => { await store.submit('Second'); await settle(); });

    expect(sendMessage).toHaveBeenCalledTimes(2);
    expect(sendMessage.mock.calls[1]![0].messageId).toBe(sendMessage.mock.calls[0]![0].messageId);
    expect(userEntry(store, 'Second')?.delivery).toBe('delivered');
    expect(queue(store)).toEqual([]);
    store.dispose();
  });

  it('an unclear outcome becomes failed with "Send now" and is never sent on its own', async () => {
    const r = runs();
    const sendMessage = vi.fn<(o: SendAiPromptMessageOptions) => Promise<AiMessageOutcome>>()
      .mockRejectedValueOnce(new TypeError('Failed to fetch'))
      .mockRejectedValueOnce(new TypeError('Failed to fetch'))
      .mockResolvedValueOnce({ kind: 'status', status: 'delivered' });
    const store = createAiPromptStore({ ...deps, runStream: r.fn, sendMessage });
    renderPanel(<AiPromptPanel open onClose={vi.fn()} store={store} />);
    const run = await claudeRunWithId(store, r);
    await act(async () => { await store.submit('Unclear'); await settle(); });

    expect(userEntry(store, 'Unclear')).toMatchObject({ delivery: 'failed', deliveryNote: 'No answer from CONNECT' });
    expect(queue(store)).toEqual([]);
    await endClean(run);
    // Clean end with a session: still nothing sent by itself, the outcome is unclear.
    expect(r.fn).toHaveBeenCalledTimes(1);
    expect(sendMessage).toHaveBeenCalledTimes(2);

    fireEvent.click(await screen.findByRole('button', { name: 'Send now' }));
    await act(settle);
    expect(sendMessage).toHaveBeenCalledTimes(3);
    expect(sendMessage.mock.calls[2]![0].messageId).toBe(sendMessage.mock.calls[0]![0].messageId);
    expect(userEntry(store, 'Unclear')?.delivery).toBe('delivered');
    store.dispose();
  });

  it.each(['run-ending', 'run-unknown'] as const)('%s puts the message into the queue, and a clean end resumes with it', async (reason) => {
    const r = runs();
    const sendMessage = vi.fn(async (_options: SendAiPromptMessageOptions): Promise<AiMessageOutcome> => ({ kind: 'refused', reason }));
    const store = createAiPromptStore({ ...deps, runStream: r.fn, sendMessage });
    const run = await claudeRunWithId(store, r);
    await act(async () => { await store.submit('Too late'); await settle(); });

    expect(userEntry(store, 'Too late')).toBeUndefined();
    expect(queue(store)).toMatchObject([{ text: 'Too late', state: 'queued', backend: 'claude' }]);
    await endClean(run);

    expect(r.fn).toHaveBeenCalledTimes(2);
    expect(r.at(1).options).toMatchObject({ prompt: 'Too late', sessionId: 'claude-session', backend: 'claude' });
    expect(queue(store)).toEqual([]);
    expect(userEntry(store, 'Too late')?.delivery).toBe('sent');
    store.dispose();
  });

  it('connect_message_not_delivered (timeout) queues the message; exit -1 marks it failed with Send now', async () => {
    const r = runs();
    const sendMessage = vi.fn(accepted);
    const store = createAiPromptStore({ ...deps, runStream: r.fn, sendMessage });
    renderPanel(<AiPromptPanel open onClose={vi.fn()} store={store} />);
    const run = await claudeRunWithId(store, r);
    await act(async () => { await store.submit('Never read'); await settle(); });
    const messageId = sendMessage.mock.calls[0]![0].messageId;

    await run.line({ type: 'connect_message_not_delivered', messageId });
    expect(userEntry(store, 'Never read')).toBeUndefined();
    expect(queue(store)).toMatchObject([{ text: 'Never read', state: 'queued' }]);
    await run.line({ type: 'connect_exit', code: -1 });
    await run.finish();

    expect(r.fn).toHaveBeenCalledTimes(1);
    expect(queue(store)).toMatchObject([{ text: 'Never read', state: 'failed' }]);
    await waitFor(() => expect(document.querySelector('[data-rv-ai="queued"]')).toHaveAttribute('data-rv-ai-queue-state', 'failed'));
    fireEvent.click(screen.getByRole('button', { name: 'Send now' }));
    await act(settle);
    expect(r.fn).toHaveBeenCalledTimes(2);
    expect(r.at(1).options.prompt).toBe('Never read');
    store.dispose();
  });

  it('a Stop resolves open follow-ups through the stored result and pauses the queue', async () => {
    const r = runs();
    const sendMessage = vi.fn<(o: SendAiPromptMessageOptions) => Promise<AiMessageOutcome>>()
      .mockResolvedValueOnce({ kind: 'status', status: 'accepted' })
      .mockResolvedValueOnce({ kind: 'status', status: 'not-delivered' });
    const store = createAiPromptStore({ ...deps, runStream: r.fn, sendMessage });
    await claudeRunWithId(store, r);
    await act(async () => { await store.submit('Open at stop'); await settle(); });
    expect(userEntry(store, 'Open at stop')?.delivery).toBe('sent');

    await act(async () => { store.cancel(); await settle(); });

    expect(sendMessage).toHaveBeenCalledTimes(2);
    expect(sendMessage.mock.calls[1]![0].messageId).toBe(sendMessage.mock.calls[0]![0].messageId);
    expect(store.getSnapshot().status).toBe('idle');
    expect(queue(store)).toMatchObject([{ text: 'Open at stop', state: 'paused', reason: 'Stopped' }]);
    expect(r.fn).toHaveBeenCalledTimes(1);
    store.dispose();
  });

  it('a message written before CONNECT named the run waits in the queue', async () => {
    const r = runs();
    const sendMessage = vi.fn(accepted);
    const store = createAiPromptStore({ ...deps, runStream: r.fn, sendMessage });
    void store.submit('First prompt');
    await act(settle);
    await act(async () => { await store.submit('Early'); });
    expect(sendMessage).not.toHaveBeenCalled();
    expect(queue(store)).toMatchObject([{ text: 'Early', state: 'queued' }]);
    store.dispose();
  });
});

// ---- Codex and the queue -------------------------------------------------------------------------

describe('queue', () => {
  it('Codex: a message during the run is queued, editable and removable in the panel', async () => {
    const r = runs();
    const store = createAiPromptStore({ ...deps, runStream: r.fn, sendMessage: vi.fn(accepted) });
    renderPanel(<AiPromptPanel open onClose={vi.fn()} store={store} />);
    await codexRun(store, r);
    const input = screen.getByRole('textbox', { name: 'AI prompt' });
    expect(input).toBeEnabled();

    for (const text of ['Keep this', 'Drop this']) {
      fireEvent.change(input, { target: { value: text } });
      fireEvent.keyDown(input, { key: 'Enter' });
    }
    await act(settle);
    expect(r.fn).toHaveBeenCalledTimes(1);
    const rows = document.querySelectorAll('[data-rv-ai="queued"]');
    expect(rows).toHaveLength(2);
    expect(rows[0]).toHaveAttribute('data-rv-ai-queue-state', 'queued');
    expect(screen.getAllByText('Queued')).toHaveLength(2);

    fireEvent.click(screen.getAllByRole('button', { name: 'Edit queued message' })[0]!);
    fireEvent.change(screen.getByRole('textbox', { name: 'Queued message' }), { target: { value: 'Keep this, edited' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    fireEvent.click(screen.getAllByRole('button', { name: 'Remove queued message' })[1]!);
    expect(queue(store).map((item) => item.text)).toEqual(['Keep this, edited']);
    expect(screen.getByText('Keep this, edited')).toBeInTheDocument();
    store.dispose();
  });

  it('auto-resume after exit 0 + session sends the longest valid prefix as ONE run; the rest stays', async () => {
    const r = runs();
    const store = createAiPromptStore({ ...deps, runStream: r.fn, sendMessage: vi.fn(accepted) });
    const run = await codexRun(store, r);
    await act(async () => {
      store.addAttachments([1, 2, 3, 4, 5, 6].map((n) => file(`a${n}.txt`)));
      await store.submit('A');
      store.addAttachments([file('b1.txt'), file('b2.txt')]);
      await store.submit('B');
      store.addAttachments([file('c1.txt')]);
      await store.submit('C');
    });
    expect(queue(store).map((item) => [item.text, item.attachments.length])).toEqual([['A', 6], ['B', 2], ['C', 1]]);

    await endClean(run, 'codex');

    expect(r.fn).toHaveBeenCalledTimes(2);
    const resume = r.at(1).options;
    expect(resume).toMatchObject({ prompt: 'A\n\nB', sessionId: 'codex-thread', backend: 'codex' });
    expect(resume.attachments).toHaveLength(8);
    expect(resume.conversationId).toBe(store.getConversationId());
    expect(queue(store)).toMatchObject([{ text: 'C', state: 'queued' }]);
    expect(userEntry(store, 'A\n\nB')?.delivery).toBe('sent');
    await r.at(1).line({ type: 'thread.started', thread_id: 'codex-thread' });
    expect(userEntry(store, 'A\n\nB')?.delivery).toBe('delivered');
    store.dispose();
  });

  it('the prefix respects characters, files and bytes and skips paused or failed messages', () => {
    const item = (id: string, text: string, files: AiPromptAttachment[] = [], state: AiQueuedMessage['state'] = 'queued'): AiQueuedMessage => ({
      id, text, context: '', attachments: files, state, backend: 'codex', workspaceKey: 'w', conversationId: 'c',
    });
    expect(takeAiQueuePrefix([item('1', 'x'.repeat(15_000)), item('2', 'y'.repeat(6_000)), item('3', 'z')]).map((i) => i.id)).toEqual(['1']);
    expect(takeAiQueuePrefix([item('1', 'x'.repeat(9_999)), item('2', 'y'.repeat(9_999))]).map((i) => i.id)).toEqual(['1', '2']);
    const big = (n: number) => ({ ...file(`big${n}.bin`), size: 60 * 1024 * 1024 });
    expect(takeAiQueuePrefix([item('1', 'a', [big(1)]), item('2', 'b', [big(2)])]).map((i) => i.id)).toEqual(['1']);
    expect(60 * 1024 * 1024 * 2).toBeGreaterThan(MAX_AI_QUEUE_BYTES);
    const nine = Array.from({ length: 9 }, (_, n) => file(`f${n}`));
    expect(takeAiQueuePrefix([item('1', 'a', nine.slice(0, 5)), item('2', 'b', nine.slice(5))]).map((i) => i.id)).toEqual(['1']);
    expect(takeAiQueuePrefix([item('1', 'a', [], 'paused'), item('2', 'b', [], 'failed'), item('3', 'c')]).map((i) => i.id)).toEqual(['3']);
  });

  it('exit 0 without a session id pauses the queue instead of sending', async () => {
    const r = runs();
    const store = createAiPromptStore({ ...deps, runStream: r.fn, sendMessage: vi.fn(accepted) });
    store.setBackend('codex');
    void store.submit('No thread');
    await act(settle);
    await act(async () => { await store.submit('Waits'); });
    await endClean(r.at(0), 'codex');
    expect(r.fn).toHaveBeenCalledTimes(1);
    expect(queue(store)).toMatchObject([{ text: 'Waits', state: 'paused', reason: 'No session to continue' }]);
    store.dispose();
  });

  it.each([
    ['exit code 1', async (run: RunControl) => { await run.line({ type: 'connect_exit', code: 1 }); await run.finish(); }],
    ['timeout (killed, exit -1)', async (run: RunControl) => { await run.line({ type: 'connect_exit', code: -1 }); await run.finish(); }],
    ['an answer error', async (run: RunControl) => {
      await run.line({ type: 'turn.failed', error: { message: 'boom' } });
      await run.line({ type: 'connect_exit', code: 0 });
      await run.finish();
    }],
    ['a stream error', async (run: RunControl) => run.fail(new TypeError('network'))],
  ])('%s: no auto-send, the message is failed with "Send now"', async (_name, end) => {
    const r = runs();
    const store = createAiPromptStore({ ...deps, runStream: r.fn, sendMessage: vi.fn(accepted) });
    renderPanel(<AiPromptPanel open onClose={vi.fn()} store={store} />);
    const run = await codexRun(store, r);
    await act(async () => { await store.submit('After the failure'); });
    await end(run);

    expect(r.fn).toHaveBeenCalledTimes(1);
    expect(queue(store)).toMatchObject([{ text: 'After the failure', state: 'failed', reason: 'The run failed' }]);
    fireEvent.click(await screen.findByRole('button', { name: 'Send now' }));
    await act(settle);
    expect(r.fn).toHaveBeenCalledTimes(2);
    expect(r.at(1).options.prompt).toBe('After the failure');
    store.dispose();
  });

  it('a failed resume puts its messages back as failed at the head of the queue', async () => {
    const r = runs();
    const store = createAiPromptStore({ ...deps, runStream: r.fn, sendMessage: vi.fn(accepted) });
    const run = await codexRun(store, r);
    await act(async () => {
      await store.submit('One');
      store.addAttachments([file('two.txt')]);
      await store.submit('Two');
      // One + Two + Three would carry 9 files: Three stays for the next run.
      store.addAttachments([...Array(8)].map((_, n) => file(`f${n}`)));
      await store.submit('Three');
    });
    await endClean(run, 'codex');
    expect(r.at(1).options.prompt).toBe('One\n\nTwo');

    await r.at(1).fail(new AiPromptStreamError(409, 'busy', 'Another AI prompt is already running'));

    expect(r.fn).toHaveBeenCalledTimes(2);
    expect(queue(store).map((item) => [item.text, item.state])).toEqual([['One', 'failed'], ['Two', 'failed'], ['Three', 'failed']]);
    expect(queue(store)[0]!.reason).toBe('Another AI prompt is already running');
    expect(userEntry(store, 'One\n\nTwo')).toBeUndefined();
    store.dispose();
  });

  it('Stop pauses the queue; "Send now" sends it on the user\'s word', async () => {
    const r = runs();
    const store = createAiPromptStore({ ...deps, runStream: r.fn, sendMessage: vi.fn(accepted) });
    await codexRun(store, r);
    await act(async () => { await store.submit('After stop'); });
    await act(async () => { store.cancel(); await settle(); });

    expect(store.getSnapshot().status).toBe('idle');
    expect(queue(store)).toMatchObject([{ text: 'After stop', state: 'paused', reason: 'Stopped' }]);
    expect(r.fn).toHaveBeenCalledTimes(1);
    await act(async () => { store.sendQueuedNow(queue(store)[0]!.id); await settle(); });
    expect(r.fn).toHaveBeenCalledTimes(2);
    expect(r.at(1).options).toMatchObject({ prompt: 'After stop', sessionId: 'codex-thread' });
    store.dispose();
  });

  it('a backend change pauses the queue', async () => {
    const r = runs();
    const store = createAiPromptStore({ ...deps, runStream: r.fn, sendMessage: vi.fn(accepted) });
    await codexRun(store, r);
    await act(async () => { await store.submit('Bound to codex'); });
    act(() => store.setBackend('claude'));
    expect(store.getSnapshot().status).toBe('idle');
    expect(queue(store)).toMatchObject([{ text: 'Bound to codex', state: 'paused', backend: 'codex' }]);
    expect(r.fn).toHaveBeenCalledTimes(1);
    store.dispose();
  });

  it('a workspace change pauses the queue', async () => {
    const r = runs();
    const store = createAiPromptStore({ ...deps, runStream: r.fn, sendMessage: vi.fn(accepted) });
    const run = await codexRun(store, r);
    await act(async () => { await store.submit('Bound to workspace'); });
    workspaceKey = 'other-workspace';
    act(() => healthListener?.());
    expect(queue(store)).toMatchObject([{ text: 'Bound to workspace', state: 'paused', workspaceKey: 'workspace-test' }]);
    await run.finish();
    expect(r.fn).toHaveBeenCalledTimes(1);
    store.dispose();
  });
});

// ---- the follow-up request -----------------------------------------------------------------------

describe('POST /ai/prompt/message', () => {
  const ok = (status: string) => new Response(JSON.stringify({ status, runId: RUN, messageId: 'm' }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  const refusal = (code: number, error: string) => new Response(JSON.stringify({ error }), { status: code, headers: { 'Content-Type': 'application/json' } });
  const MESSAGE = '44444444-4444-4444-8444-444444444444';
  const CONVERSATION = '33333333-3333-4333-8333-333333333333';
  const lastInit = () => vi.mocked(connectRestFetch).mock.calls.at(-1)![1] as RequestInit;

  it('sends JSON with runId, messageId, prompt, tabKey and conversationId', async () => {
    setBridgeTabKey('tab-key-1');
    mocks.messageResponses.push(ok('accepted'));
    await expect(sendAiPromptMessage({ runId: RUN, messageId: MESSAGE, prompt: 'Hi', conversationId: CONVERSATION }))
      .resolves.toEqual({ kind: 'status', status: 'accepted' });
    expect(vi.mocked(connectRestFetch).mock.calls.at(-1)![0]).toMatch(/\/ai\/prompt\/message$/);
    expect(JSON.parse(lastInit().body as string)).toEqual({
      runId: RUN, messageId: MESSAGE, prompt: 'Hi', tabKey: 'tab-key-1', conversationId: CONVERSATION,
    });
  });

  it('attachments on a follow-up go multipart: request part first, one file part each, no JSON content type', async () => {
    setBridgeTabKey('tab-key-1');
    mocks.messageResponses.push(ok('delivered'));
    const a = file('cell.st', 4);
    await expect(sendAiPromptMessage({ runId: RUN, messageId: MESSAGE, prompt: 'See file', conversationId: CONVERSATION, attachments: [a] }))
      .resolves.toEqual({ kind: 'status', status: 'delivered' });
    const form = lastInit().body as FormData;
    expect(form).toBeInstanceOf(FormData);
    expect([...form.keys()]).toEqual(['request', `file:${a.id}`]);
    expect(JSON.parse(form.get('request') as string)).toEqual({
      runId: RUN, messageId: MESSAGE, prompt: 'See file', tabKey: 'tab-key-1', conversationId: CONVERSATION,
      attachments: [{ id: a.id, name: 'cell.st', size: 4 }],
    });
    expect(new Headers(lastInit().headers).has('Content-Type')).toBe(false);
  });

  it('the store sends a follow-up with pending attachments through the multipart path', async () => {
    setBridgeTabKey('tab-key-1');
    const r = runs();
    const store = createAiPromptStore({ ...deps, runStream: r.fn });
    await claudeRunWithId(store, r);
    mocks.messageResponses.push(ok('accepted'));
    const a = file('notes.txt');
    await act(async () => { store.addAttachments([a]); await store.submit('With a file'); await settle(); });
    // The follow-up client is loaded on demand: wait until it took the scripted answer.
    await waitFor(() => expect(mocks.messageResponses).toHaveLength(0));
    const form = lastInit().body as FormData;
    expect(JSON.parse(form.get('request') as string)).toMatchObject({ runId: RUN, prompt: 'With a file', conversationId: store.getConversationId() });
    expect([...form.keys()]).toEqual(['request', `file:${a.id}`]);
    expect(userEntry(store, 'With a file')).toMatchObject({ delivery: 'sent', attachments: [{ id: a.id }] });
    expect(store.getSnapshot().pendingAttachments).toEqual([]);
    store.dispose();
  });

  it.each(['run-ending', 'run-unknown'] as const)('409 %s is a sure refusal', async (error) => {
    mocks.messageResponses.push(refusal(409, error));
    await expect(sendAiPromptMessage({ runId: RUN, messageId: MESSAGE, prompt: 'x' })).resolves.toEqual({ kind: 'refused', reason: error });
  });

  it('403 is a typed error, a 500 or a network error stays unclear (plain Error)', async () => {
    mocks.messageResponses.push(refusal(403, 'run-not-owned'));
    await expect(sendAiPromptMessage({ runId: RUN, messageId: MESSAGE, prompt: 'x' }))
      .rejects.toMatchObject({ name: 'AiPromptStreamError', status: 403, reason: 'run-not-owned' });
    mocks.messageResponses.push(new Response('', { status: 500 }));
    const unclear = await sendAiPromptMessage({ runId: RUN, messageId: MESSAGE, prompt: 'x' }).catch((e: unknown) => e);
    expect(unclear).toBeInstanceOf(Error);
    expect(unclear).not.toBeInstanceOf(AiPromptStreamError);
    mocks.messageResponses.push(new TypeError('Failed to fetch'));
    await expect(sendAiPromptMessage({ runId: RUN, messageId: MESSAGE, prompt: 'x' })).rejects.toBeInstanceOf(TypeError);
  });
});
