// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/** Attachments in the AI prompt panel: tiles, paper clip, paste, drop, release, sending, cleanup (plan-2479). */

import { type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { ThemeProvider } from '@mui/material/styles';
import { grantAiBridgeConsent, revokeAiBridgeConsent } from '../src/core/hmi/ai-consent-store';
import { AI_PROMPT_BACKEND_KEY, AI_PROMPT_SESSIONS_KEY } from '../src/core/hmi/rv-storage-keys';
import { rvDarkTheme } from '../src/core/hmi/theme';
import { LeftPanelManager } from '../src/core/hmi/left-panel-manager';
import { UIPluginRegistry } from '../src/core/rv-ui-registry';
import { RVViewerProvider } from '../src/hooks/use-viewer';
import { connectRestFetch } from '../src/core/hmi/connect-rest';
import { setBridgeTabKey } from '../src/plugins/mcp-bridge/rv-mcp-tab-key';
import { modeManagerDouble } from './fixtures/mode-manager-double';
import { AiPromptPanel } from '../../realvirtual-WebViewer-Private~/src/plugins/ai-prompt/AiPromptPanel';
import { createAiPromptStore } from '../../realvirtual-WebViewer-Private~/src/plugins/ai-prompt/ai-prompt-store';
import type { RunAiPromptStreamOptions } from '../../realvirtual-WebViewer-Private~/src/plugins/ai-prompt/ai-prompt-stream';
import type { AiPromptHealth } from '../../realvirtual-WebViewer-Private~/src/plugins/ai-prompt/ai-prompt-health';

vi.mock('../src/hooks/use-mobile-layout', async (importOriginal) => ({
  ...await importOriginal<typeof import('../src/hooks/use-mobile-layout')>(),
  useMobileLayout: () => false,
}));

vi.mock('../src/core/hmi/connect-rest', async (importOriginal) => ({
  ...await importOriginal<typeof import('../src/core/hmi/connect-rest')>(),
  // plan-2499: the panel shows its input only while /health reports a backend, so its own health refresh
  // answers "ready"; every other call (the attachment DELETE) answers as before.
  connectRestFetch: vi.fn(async (url: string) => new Response(String(url).endsWith('/health')
    ? JSON.stringify({
      status: 'ok',
      aiPrompt: {
        available: true, reason: null, workspaceKey: 'workspace-test',
        backends: { claude: { available: true, reason: null }, codex: { available: true, reason: null } },
      },
    })
    : '{"status":"deleted"}', { status: 200, headers: { 'Content-Type': 'application/json' } })),
}));

function createViewer(aiEnabled: boolean) {
  const editorSnapshot = { panelOpen: false, settingsOpen: false };
  const editorPlugin = {
    subscribe: () => () => undefined, getSnapshot: () => editorSnapshot,
    togglePanel: vi.fn(), setSettingsOpen: vi.fn(),
  };
  const bridgeSnapshot = {
    connected: true, port: '5100', toolCount: 0, toolNames: [],
    enabled: aiEnabled, aiEnabled, reconnectAttempt: 0, reconnectDelay: 0, serverStatus: null,
    target: 'ws://localhost:5100/webviewer', failure: 'none',
  };
  return {
    leftPanelManager: new LeftPanelManager(),
    uiRegistry: new UIPluginRegistry(),
    modes: modeManagerDouble(),
    getPlugin: (id: string) => (id === 'rv-extras-editor' ? editorPlugin : id === 'mcp-bridge' ? { getSnapshot: () => bridgeSnapshot } : null),
    on: () => () => undefined,
  };
}

function renderPanel(node: ReactNode, aiEnabled = true) {
  return render(
    <ThemeProvider theme={rvDarkTheme}>
      <RVViewerProvider value={createViewer(aiEnabled) as never}>{node}</RVViewerProvider>
    </ThemeProvider>,
  );
}

const health = { workspaceKey: 'workspace-test' };
function healthFixture(): AiPromptHealth {
  return {
    available: true, reason: null, workspaceKey: health.workspaceKey,
    backends: { claude: { available: true, reason: null }, codex: { available: true, reason: null } },
  };
}
const listeners = new Set<() => void>();
const storeDeps = {
  getHealth: healthFixture,
  subscribeHealth: (listener: () => void) => { listeners.add(listener); return () => listeners.delete(listener); },
  refreshHealth: async () => healthFixture(),
  setBusy: () => undefined,
};

function immediateRun() {
  return vi.fn(async (options: RunAiPromptStreamOptions) => {
    options.onLine(JSON.stringify({ type: 'result', is_error: false }));
    options.onLine(JSON.stringify({ type: 'connect_exit', code: 0 }));
  });
}

/** Real events with a real DataTransfer: fireEvent's init path would rebuild (and empty) the transfer. */
const paste = (target: Element, data: DataTransfer): boolean => fireEvent(
  target, new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: data }));
const drag = (type: 'dragenter' | 'drop', target: Element, data: DataTransfer): boolean => fireEvent(
  target, new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer: data }));

/** A real DataTransfer (the event constructors refuse plain objects). */
function transfer(files: File[], text?: string): DataTransfer {
  const data = new DataTransfer();
  for (const file of files) data.items.add(file);
  if (text !== undefined) data.setData('text/plain', text);
  return data;
}

async function png(width: number, height: number, name = 'shot.png'): Promise<File> {
  const canvas = new OffscreenCanvas(width, height);
  const context = canvas.getContext('2d')!;
  context.fillStyle = '#3399cc';
  context.fillRect(0, 0, width, height);
  return new File([await canvas.convertToBlob({ type: 'image/png' })], name, { type: 'image/png' });
}

const panelRoot = (): HTMLElement => document.querySelector('[data-rv-ai="panel"]') as HTMLElement;
const tiles = (root: ParentNode = document): HTMLElement[] => Array.from(root.querySelectorAll('[data-rv-ai="attachment"]'));
const fileInput = (): HTMLInputElement => document.querySelector('[data-rv-ai="attach-input"]') as HTMLInputElement;

async function pick(...files: File[]): Promise<void> {
  fireEvent.change(fileInput(), { target: { files } });
}

beforeEach(() => {
  localStorage.removeItem(AI_PROMPT_BACKEND_KEY);
  localStorage.removeItem(AI_PROMPT_SESSIONS_KEY);
  health.workspaceKey = 'workspace-test';
  listeners.clear();
  vi.mocked(connectRestFetch).mockClear();
  grantAiBridgeConsent();
});

afterEach(() => {
  cleanup();
  revokeAiBridgeConsent();
  setBridgeTabKey(null);
  vi.restoreAllMocks();
});

describe('attachment tray in the AI panel', () => {
  it('shows a tile per picked file: icon, name and size for files, a preview for images', async () => {
    const store = createAiPromptStore({ ...storeDeps, runStream: immediateRun() });
    renderPanel(<AiPromptPanel open onClose={vi.fn()} store={store} />);
    await pick(new File(['PROGRAM main\nEND_PROGRAM'], 'cell.st'), await png(40, 30));

    await waitFor(() => expect(tiles()).toHaveLength(2));
    expect(tiles()[0]).toHaveTextContent('cell.st');
    expect(tiles()[0]).toHaveTextContent('24 B');
    expect(tiles()[0]).toHaveAttribute('data-rv-ai-attachment-kind', 'text');
    await waitFor(() => expect(within(tiles()[1]!).getByRole('img', { name: 'shot.png' })).toBeInTheDocument());
    store.dispose();
  });

  it('accepts a pasted screenshot in the input and leaves a plain text paste alone', async () => {
    const store = createAiPromptStore({ ...storeDeps, runStream: immediateRun() });
    renderPanel(<AiPromptPanel open onClose={vi.fn()} store={store} />);
    const input = screen.getByRole('textbox', { name: 'AI prompt' });

    expect(paste(input, transfer([], 'words'))).toBe(true);
    expect(tiles()).toHaveLength(0);

    const shot = await png(20, 20, 'image.png');
    const notPrevented = paste(input, transfer([shot]));
    expect(notPrevented).toBe(false);
    await waitFor(() => expect(tiles()).toHaveLength(1));
    store.dispose();
  });

  it('highlights the drop zone while files are dragged over and attaches on drop', async () => {
    const store = createAiPromptStore({ ...storeDeps, runStream: immediateRun() });
    renderPanel(<AiPromptPanel open onClose={vi.fn()} store={store} />);
    const dataTransfer = transfer([new File(['a,b'], 'table.csv')]);

    expect(document.querySelector('[data-rv-ai="drop-zone"]')).toBeNull();
    drag('dragenter', panelRoot(), dataTransfer);
    expect(document.querySelector('[data-rv-ai="drop-zone"]')).toHaveTextContent('Drop files to attach');
    drag('drop', panelRoot(), dataTransfer);
    expect(document.querySelector('[data-rv-ai="drop-zone"]')).toBeNull();
    await waitFor(() => expect(tiles()).toHaveLength(1));
    expect(tiles()[0]).toHaveTextContent('table.csv');

    // A drag without files (text, an element) is no attachment business.
    drag('dragenter', panelRoot(), transfer([], 'dragged words'));
    expect(document.querySelector('[data-rv-ai="drop-zone"]')).toBeNull();
    store.dispose();
  });

  it('removes a tile and releases its preview URL', async () => {
    const created: string[] = [];
    const real = URL.createObjectURL.bind(URL);
    vi.spyOn(URL, 'createObjectURL').mockImplementation((blob) => { const url = real(blob); created.push(url); return url; });
    const revoke = vi.spyOn(URL, 'revokeObjectURL');
    const store = createAiPromptStore({ ...storeDeps, runStream: immediateRun() });
    renderPanel(<AiPromptPanel open onClose={vi.fn()} store={store} />);
    await pick(await png(30, 30, 'drop-me.png'));
    await waitFor(() => expect(created).toHaveLength(1));

    fireEvent.click(screen.getByRole('button', { name: 'Remove drop-me.png' }));
    expect(tiles()).toHaveLength(0);
    expect(store.getSnapshot().pendingAttachments).toEqual([]);
    expect(revoke).toHaveBeenCalledWith(created[0]);
    store.dispose();
  });

  it('opens the existing image preview dialog from an image tile and releases its own URL on close', async () => {
    const created: string[] = [];
    const real = URL.createObjectURL.bind(URL);
    vi.spyOn(URL, 'createObjectURL').mockImplementation((blob) => { const url = real(blob); created.push(url); return url; });
    const revoke = vi.spyOn(URL, 'revokeObjectURL');
    const store = createAiPromptStore({ ...storeDeps, runStream: immediateRun() });
    renderPanel(<AiPromptPanel open onClose={vi.fn()} store={store} />);
    await pick(await png(30, 30, 'plant.png'));

    fireEvent.click(await screen.findByRole('button', { name: /^Enlarge plant\.png/ }));
    const enlarged = await screen.findByRole('img', { name: 'Enlarged attachment' });
    expect(enlarged).toBeInTheDocument();
    const previewUrl = created.at(-1)!;
    // plan-2578 P3 (W12): the preview's own X became RvDialog's X, labelled "Close" —
    // addressed inside the preview dialog, not the panel's own X.
    const previewDialog = enlarged.closest('[role="dialog"]') as HTMLElement;
    expect(previewDialog).not.toBeNull();
    fireEvent.click(within(previewDialog).getByRole('button', { name: 'Close' }));
    await waitFor(() => expect(revoke).toHaveBeenCalledWith(previewUrl));
    store.dispose();
  });

  it('the paper clip opens the picker and names the privacy rule in its tooltip', () => {
    const store = createAiPromptStore({ ...storeDeps, runStream: immediateRun() });
    renderPanel(<AiPromptPanel open onClose={vi.fn()} store={store} />);
    const clip = screen.getByRole('button', { name: 'Attach files' });
    expect(clip).toBeEnabled();
    expect(document.querySelector('[aria-label*="stay on this computer"]')).not.toBeNull();
    expect(document.querySelector('[aria-label*="sends what it reads to its model"]')).not.toBeNull();
    const click = vi.spyOn(fileInput(), 'click');
    fireEvent.click(clip);
    expect(click).toHaveBeenCalledTimes(1);
    store.dispose();
  });

  it('disables the paper clip with a reason when AI control is off and refuses paste and drop', async () => {
    const store = createAiPromptStore({ ...storeDeps, runStream: immediateRun() });
    renderPanel(<AiPromptPanel open onClose={vi.fn()} store={store} />, false);
    expect(screen.getByRole('button', { name: 'Attach files' })).toBeDisabled();
    expect(document.querySelector('[aria-label*="AI control is off"]')).not.toBeNull();

    paste(screen.getByRole('textbox', { name: 'AI prompt' }), transfer([await png(10, 10)]));
    await waitFor(() => expect(document.querySelector('[data-rv-ai="attach-notice"]')).toHaveTextContent('AI control is off'));
    expect(tiles()).toHaveLength(0);

    drag('dragenter', panelRoot(), transfer([new File(['x'], 'a.txt')]));
    expect(document.querySelector('[data-rv-ai="drop-zone"]')).toHaveTextContent('AI control is off');
    store.dispose();
  });
});

describe('sending attachments', () => {
  it('moves the tiles onto the user entry (not removable) and empties the tray; the follow-up is text only', async () => {
    const runStream = immediateRun();
    const store = createAiPromptStore({ ...storeDeps, runStream });
    renderPanel(<AiPromptPanel open onClose={vi.fn()} store={store} />);
    await pick(new File(['%PDF'], 'plan.pdf'));
    await waitFor(() => expect(tiles()).toHaveLength(1));

    fireEvent.change(screen.getByRole('textbox', { name: 'AI prompt' }), { target: { value: 'Read the plan' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    await waitFor(() => expect(runStream).toHaveBeenCalledTimes(1));
    expect(runStream.mock.calls[0]![0].attachments?.map((item) => item.name)).toEqual(['plan.pdf']);

    await waitFor(() => expect(store.getSnapshot().status).toBe('idle'));
    expect(store.getSnapshot().pendingAttachments).toEqual([]);
    expect(tiles()).toHaveLength(1); // the one on the user entry
    expect(tiles()[0]).toHaveTextContent('plan.pdf');
    expect(screen.queryByRole('button', { name: 'Remove plan.pdf' })).toBeNull();

    fireEvent.change(screen.getByRole('textbox', { name: 'AI prompt' }), { target: { value: 'And the second page?' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    await waitFor(() => expect(runStream).toHaveBeenCalledTimes(2));
    const [first, second] = runStream.mock.calls.map(([options]) => options);
    expect(second!.attachments).toEqual([]);
    expect(second!.conversationId).toBe(first!.conversationId);
    expect(first!.conversationId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    store.dispose();
  });

  it('releases the pending preview URL when the image is sent; the sent tile owns a new one', async () => {
    const created: string[] = [];
    const real = URL.createObjectURL.bind(URL);
    vi.spyOn(URL, 'createObjectURL').mockImplementation((blob) => { const url = real(blob); created.push(url); return url; });
    const revoked: string[] = [];
    const realRevoke = URL.revokeObjectURL.bind(URL);
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation((url) => { revoked.push(url); realRevoke(url); });
    const store = createAiPromptStore({ ...storeDeps, runStream: immediateRun() });
    renderPanel(<AiPromptPanel open onClose={vi.fn()} store={store} />);
    await pick(await png(30, 30, 'sent.png'));
    await waitFor(() => expect(created).toHaveLength(1));
    const pendingUrl = created[0]!;

    fireEvent.change(screen.getByRole('textbox', { name: 'AI prompt' }), { target: { value: 'Describe it' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    await waitFor(() => expect(revoked).toContain(pendingUrl));
    await waitFor(() => expect(created.length).toBeGreaterThan(1));
    expect(tiles()).toHaveLength(1);
    expect(revoked).not.toContain(created.at(-1));
    store.dispose();
  });

  it('shows the refusal of CONNECT in the transcript and gives the files back to the tray', async () => {
    const runStream = vi.fn(async (_options: RunAiPromptStreamOptions) => {
      const { AiPromptStreamError } = await import('../../realvirtual-WebViewer-Private~/src/plugins/ai-prompt/ai-prompt-stream');
      throw new AiPromptStreamError(400, 'attachment-rejected', '"plan.pdf" is a file type that cannot be attached.');
    });
    const store = createAiPromptStore({ ...storeDeps, runStream });
    renderPanel(<AiPromptPanel open onClose={vi.fn()} store={store} />);
    await pick(new File(['%PDF'], 'plan.pdf'));
    fireEvent.change(screen.getByRole('textbox', { name: 'AI prompt' }), { target: { value: 'Read it' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    expect(await screen.findByText('"plan.pdf" is a file type that cannot be attached.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Remove plan.pdf' })).toBeInTheDocument();
    store.dispose();
  });
});

describe('conversation cleanup on CONNECT', () => {
  const deleteCalls = () => vi.mocked(connectRestFetch).mock.calls
    .filter(([, init]) => init?.method === 'DELETE')
    .map(([url, init]) => ({ url: String(url), headers: init?.headers as Record<string, string> }));

  async function sendOnce(store: ReturnType<typeof createAiPromptStore>): Promise<string> {
    fireEvent.change(screen.getByRole('textbox', { name: 'AI prompt' }), { target: { value: 'hello' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    await waitFor(() => expect(store.getSnapshot().status).toBe('idle'));
    return store.getConversationId();
  }

  it('DELETEs the conversation with the tab key on New session, and uses a fresh id afterwards', async () => {
    setBridgeTabKey('tab-key-9');
    const store = createAiPromptStore({ ...storeDeps, runStream: immediateRun() });
    renderPanel(<AiPromptPanel open onClose={vi.fn()} store={store} />);

    // Nothing was sent yet: no folder can exist, so no call.
    fireEvent.click(screen.getByRole('button', { name: 'New session' }));
    expect(deleteCalls()).toEqual([]);

    const first = await sendOnce(store);
    fireEvent.click(screen.getByRole('button', { name: 'New session' }));
    await waitFor(() => expect(deleteCalls()).toHaveLength(1));
    expect(deleteCalls()[0]!.url).toMatch(new RegExp(`/ai/attachments/${first}$`));
    expect(deleteCalls()[0]!.headers).toEqual({ 'X-RV-Tab-Key': 'tab-key-9' });
    expect(store.getConversationId()).not.toBe(first);
    store.dispose();
  });

  it('DELETEs on a workspace change and on a backend switch', async () => {
    setBridgeTabKey('tab-key-9');
    const store = createAiPromptStore({ ...storeDeps, runStream: immediateRun() });
    renderPanel(<AiPromptPanel open onClose={vi.fn()} store={store} />);

    const first = await sendOnce(store);
    health.workspaceKey = 'another-workspace';
    listeners.forEach((listener) => listener());
    await waitFor(() => expect(deleteCalls()).toHaveLength(1));
    expect(deleteCalls()[0]!.url).toMatch(new RegExp(`/ai/attachments/${first}$`));

    const second = await sendOnce(store);
    expect(second).not.toBe(first);
    store.setBackend('codex');
    await waitFor(() => expect(deleteCalls()).toHaveLength(2));
    expect(deleteCalls()[1]!.url).toMatch(new RegExp(`/ai/attachments/${second}$`));
    store.dispose();
  });

  it('drops the pending files with the conversation', async () => {
    const store = createAiPromptStore({ ...storeDeps, runStream: immediateRun() });
    renderPanel(<AiPromptPanel open onClose={vi.fn()} store={store} />);
    await pick(new File(['x'], 'notes.txt'));
    await waitFor(() => expect(tiles()).toHaveLength(1));
    fireEvent.click(screen.getByRole('button', { name: 'New session' }));
    await waitFor(() => expect(tiles()).toHaveLength(0));
    store.dispose();
  });
});
