// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  connectRestFetch: vi.fn(),
  getConnectSnapshot: vi.fn(() => ({ serverUrl: 'http://localhost:5100/' })),
  getViewerMode: vi.fn(() => 'hmi'),
}));

vi.mock('../src/core/hmi/connect-rest', async (importOriginal) => ({
  ...await importOriginal<typeof import('../src/core/hmi/connect-rest')>(),
  connectRestFetch: mocks.connectRestFetch,
}));
vi.mock('../src/core/hmi/connect-state', async (importOriginal) => ({
  ...await importOriginal<typeof import('../src/core/hmi/connect-state')>(),
  getConnectSnapshot: mocks.getConnectSnapshot,
  getViewerMode: mocks.getViewerMode,
}));

import {
  AiPromptStreamError,
  MAX_AI_PROMPT_LINE_BYTES,
  deleteAiAttachments,
  runAiPromptStream,
  type RunAiPromptStreamOptions,
} from '../../realvirtual-WebViewer-Private~/src/plugins/ai-prompt/ai-prompt-stream';
import { createAiPromptStore } from '../../realvirtual-WebViewer-Private~/src/plugins/ai-prompt/ai-prompt-store';
import { setBridgeTabKey } from '../src/plugins/mcp-bridge/rv-mcp-tab-key';

function chunkedResponse(chunks: string[]): Response {
  const encoder = new TextEncoder();
  return new Response(new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      controller.close();
    },
  }), { status: 200, headers: { 'Content-Type': 'application/x-ndjson' } });
}

describe('ai-prompt-stream', () => {
  it('reassembles lines split across chunk boundaries and sends the session', async () => {
    mocks.connectRestFetch.mockResolvedValueOnce(chunkedResponse([
      '{"type":"system","sub',
      'type":"init"}\n{"type":"result"}\r',
      '\n{"type":"connect_exit","code":0}',
    ]));
    const lines: string[] = [];
    const controller = new AbortController();

    await runAiPromptStream({
      prompt: 'Build the cell', sessionId: 'session-1', backend: 'claude', signal: controller.signal,
      onLine: (line) => lines.push(line),
    });

    expect(lines).toEqual([
      '{"type":"system","subtype":"init"}',
      '{"type":"result"}',
      '{"type":"connect_exit","code":0}',
    ]);
    expect(mocks.connectRestFetch).toHaveBeenLastCalledWith('http://localhost:5100/ai/prompt', expect.objectContaining({
      method: 'POST',
      signal: controller.signal,
      body: JSON.stringify({ prompt: 'Build the cell', sessionId: 'session-1', backend: 'claude' }),
    }));
  });

  it.each([
    [403, {}, 'origin-not-allowed'],
    [409, { error: 'busy' }, 'busy'],
    [503, { error: 'disabled' }, 'disabled'],
    [400, { error: 'prompt-too-long' }, 'prompt-too-long'],
  ] as const)('maps HTTP %i to a typed error', async (status, body, reason) => {
    mocks.connectRestFetch.mockResolvedValueOnce(new Response(JSON.stringify(body), {
      status, headers: { 'Content-Type': 'application/json' },
    }));
    const pending = runAiPromptStream({
      prompt: 'x', sessionId: null, backend: 'codex', signal: new AbortController().signal, onLine: vi.fn(),
    });
    await expect(pending).rejects.toMatchObject({ status, reason });
  });

  it.each([
    [409, { error: 'busy' }, 'busy', 'Another AI prompt is already running in this tab, or CONNECT is running its limit of 4 AI prompts. Wait for one to finish.'],
    [409, { error: 'busy', reason: 'CONNECT is running its limit of 4 AI prompts.' }, 'busy', 'CONNECT is running its limit of 4 AI prompts.'],
    [403, { error: 'invalid-tab-key' }, 'invalid-tab-key', 'CONNECT does not know this tab any more. Reload the page or reconnect the CONNECT channel, then try again.'],
    [403, null, 'origin-not-allowed', 'This viewer origin is not allowed by CONNECT'],
  ] as const)('presents HTTP %i body %j with its typed reason and message', async (status, body, reason, message) => {
    mocks.connectRestFetch.mockResolvedValueOnce(new Response(body === null ? null : JSON.stringify(body), {
      status, headers: { 'Content-Type': 'application/json' },
    }));
    const pending = runAiPromptStream({
      prompt: 'x', sessionId: null, backend: 'codex', signal: new AbortController().signal, onLine: vi.fn(),
    });
    await expect(pending).rejects.toMatchObject({ status, reason, message });
  });

  it.each(['claude', 'codex'] as const)('serializes the %s backend', async (backend) => {
    mocks.connectRestFetch.mockResolvedValueOnce(chunkedResponse(['{"type":"connect_exit","code":0}']));
    await runAiPromptStream({
      prompt: 'x', sessionId: null, backend, signal: new AbortController().signal, onLine: vi.fn(),
    });
    const init = mocks.connectRestFetch.mock.calls.at(-1)?.[1] as RequestInit;
    expect(JSON.parse(String(init.body))).toEqual({ prompt: 'x', backend });
  });

  it("presents this tab's CONNECT key (plan-2220) so only the owner tab's own opt-ins count", async () => {
    setBridgeTabKey('tab-key-123');
    try {
      mocks.connectRestFetch.mockResolvedValueOnce(chunkedResponse(['{"type":"connect_exit","code":0}\n']));
      await runAiPromptStream({
        prompt: 'Model a bracket', sessionId: null, backend: 'claude', signal: new AbortController().signal,
        onLine: () => undefined,
      });
      expect(mocks.connectRestFetch).toHaveBeenLastCalledWith('http://localhost:5100/ai/prompt', expect.objectContaining({
        body: JSON.stringify({ prompt: 'Model a bracket', backend: 'claude', tabKey: 'tab-key-123' }),
      }));
    } finally {
      setBridgeTabKey(null);
    }
  });

  it('drops an oversized chunked line without retaining more than eight MB and continues', async () => {
    const chunk = 'x'.repeat(256 * 1024);
    const chunks = Array.from({ length: 33 }, () => chunk);
    chunks.push('\n{"type":"turn.completed"}\n');
    mocks.connectRestFetch.mockResolvedValueOnce(chunkedResponse(chunks));
    const lines: string[] = [];
    let maximumBuffered = 0;

    await runAiPromptStream({
      prompt: 'x', sessionId: null, backend: 'codex', signal: new AbortController().signal,
      onLine: (line) => lines.push(line),
      onBufferedBytes: (bytes) => { maximumBuffered = Math.max(maximumBuffered, bytes); },
    });

    expect(maximumBuffered).toBeLessThanOrEqual(MAX_AI_PROMPT_LINE_BYTES);
    expect(JSON.parse(lines[0]!)).toEqual({ type: 'connect_line_dropped', bytes: 33 * chunk.length });
    expect(lines[1]).toBe('{"type":"turn.completed"}');
  });

  it('drops an aborted older generation without creating a ghost error', async () => {
    const runStream = vi.fn((options: Parameters<typeof runAiPromptStream>[0]) => {
      if (options.prompt === 'first') {
        return new Promise<void>((_resolve, reject) => {
          options.signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true });
        });
      }
      options.onLine('{"type":"result","is_error":false}');
      options.onLine('{"type":"connect_exit","code":0}');
      return Promise.resolve();
    });
    let nextFrame = 0;
    const queued = new Map<number, FrameRequestCallback>();
    const store = createAiPromptStore({
      runStream,
      requestFrame: (callback) => { const id = ++nextFrame; queued.set(id, callback); return id; },
      cancelFrame: (id) => { queued.delete(id); },
    });

    const first = store.submit('first');
    await Promise.resolve();
    store.cancel();
    // A run stays "stopping" until its stream has settled, so the next prompt waits for that.
    await first;
    await store.submit('second');

    const state = store.getSnapshot();
    expect(state.status).toBe('idle');
    expect(state.error).toBeNull();
    expect(state.entries.filter((entry) => entry.kind === 'error')).toEqual([]);
    expect(state.entries.filter((entry) => entry.kind === 'user').map((entry) => entry.text))
      .toEqual(['first', 'second']);
  });
});

describe('ai-prompt-stream attachments (plan-2479)', () => {
  const attachment = (id: string, name: string, text: string) => ({
    id, name, size: new Blob([text]).size, kind: 'text' as const, blob: new Blob([text], { type: 'text/plain' }),
  });
  const ID_A = '11111111-1111-4111-8111-111111111111';
  const ID_B = '22222222-2222-4222-8222-222222222222';
  const CONVERSATION = '33333333-3333-4333-8333-333333333333';
  const MESSAGE = '44444444-4444-4444-8444-444444444444';
  const HEALTH_FIXTURE = {
    available: true, reason: null, workspaceKey: 'workspace-test',
    backends: { claude: { available: true, reason: null }, codex: { available: true, reason: null } },
  };
  const storeDeps = {
    getHealth: () => HEALTH_FIXTURE, subscribeHealth: () => () => undefined,
    refreshHealth: async () => HEALTH_FIXTURE, setBusy: () => undefined, deleteAttachments: async () => undefined,
  };

  it('sends multipart: the request part first, one file part per attachment, no JSON content type', async () => {
    setBridgeTabKey('tab-key-1');
    mocks.connectRestFetch.mockResolvedValueOnce(chunkedResponse(['{"type":"connect_exit","code":0}\n']));
    try {
      await runAiPromptStream({
        prompt: 'What is in the file?', sessionId: 's-1', backend: 'claude', signal: new AbortController().signal,
        conversationId: CONVERSATION, messageId: MESSAGE,
        attachments: [attachment(ID_A, 'cell.st', 'PROGRAM main'), attachment(ID_B, 'plan.pdf', '%PDF')],
        onLine: vi.fn(),
      });
    } finally {
      setBridgeTabKey(null);
    }
    const init = mocks.connectRestFetch.mock.calls.at(-1)![1] as RequestInit;
    expect(init.body).toBeInstanceOf(FormData);
    const form = init.body as FormData;
    expect([...form.keys()]).toEqual(['request', `file:${ID_A}`, `file:${ID_B}`]);
    expect(JSON.parse(form.get('request') as string)).toEqual({
      prompt: 'What is in the file?', sessionId: 's-1', backend: 'claude', tabKey: 'tab-key-1',
      conversationId: CONVERSATION, messageId: MESSAGE,
      attachments: [{ id: ID_A, name: 'cell.st', size: 12 }, { id: ID_B, name: 'plan.pdf', size: 4 }],
    });
    expect((form.get(`file:${ID_B}`) as File).name).toBe('plan.pdf');
    expect(new Headers(init.headers).has('Content-Type')).toBe(false);
  });

  it('keeps the JSON path for a prompt without attachments and adds only the conversation id', async () => {
    mocks.connectRestFetch.mockResolvedValueOnce(chunkedResponse(['{"type":"connect_exit","code":0}\n']));
    await runAiPromptStream({
      prompt: 'Hi', sessionId: null, backend: 'codex', signal: new AbortController().signal,
      conversationId: CONVERSATION, attachments: [], onLine: vi.fn(),
    });
    const init = mocks.connectRestFetch.mock.calls.at(-1)![1] as RequestInit;
    expect(init.body).toBe(JSON.stringify({ prompt: 'Hi', backend: 'codex', conversationId: CONVERSATION }));
    expect(new Headers(init.headers).get('Content-Type')).toBe('application/json');
  });

  it.each([
    [413, 'too-large', 'cad.zip', '"cad.zip" is larger than 25 MB.'],
    [413, 'total-too-large', undefined, 'The attachments together are larger than 100 MB.'],
    [400, 'type-not-allowed', 'tool.exe', '"tool.exe" is a file type that cannot be attached.'],
    [400, 'too-many', undefined, 'Too many attachments (at most 8 per message).'],
    [409, 'attachment-exists', 'a.png', '"a.png" was already sent. Attach it again.'],
  ] as const)('shows the refusal %i %s as a clear message, not a raw code', async (status, reason, name, message) => {
    mocks.connectRestFetch.mockResolvedValueOnce(new Response(JSON.stringify({ error: 'attachment-rejected', reason, name }), {
      status, headers: { 'Content-Type': 'application/json' },
    }));
    await expect(runAiPromptStream({
      prompt: 'x', sessionId: null, backend: 'claude', signal: new AbortController().signal, onLine: vi.fn(),
    })).rejects.toMatchObject({ status, reason: 'attachment-rejected', message });
  });

  it.each([
    [403, 'conversation-not-owned'],
    [403, 'attachments-require-tab-key'],
    [409, 'conversation-deleted'],
    [503, 'shutting-down'],
  ] as const)('maps %i %s to its own typed error', async (status, error) => {
    mocks.connectRestFetch.mockResolvedValueOnce(new Response(JSON.stringify({ error }), {
      status, headers: { 'Content-Type': 'application/json' },
    }));
    const failure = await runAiPromptStream({
      prompt: 'x', sessionId: null, backend: 'claude', signal: new AbortController().signal, onLine: vi.fn(),
    }).catch((caught: unknown) => caught);
    expect(failure).toMatchObject({ status, reason: error });
    expect((failure as Error).message).not.toContain(error);
  });

  it('DELETEs the conversation with the tab key and never throws', async () => {
    setBridgeTabKey('tab-key-2');
    try {
      mocks.connectRestFetch.mockResolvedValueOnce(new Response('{"status":"deleted"}', { status: 200 }));
      await deleteAiAttachments(CONVERSATION);
      expect(mocks.connectRestFetch).toHaveBeenLastCalledWith(
        `http://localhost:5100/ai/attachments/${CONVERSATION}`,
        { method: 'DELETE', headers: { 'X-RV-Tab-Key': 'tab-key-2' } },
      );
      mocks.connectRestFetch.mockRejectedValueOnce(new TypeError('offline'));
      await expect(deleteAiAttachments(CONVERSATION)).resolves.toBeUndefined();
    } finally {
      setBridgeTabKey(null);
    }
  });

  it('puts the conversation id on every store run and carries pending files in the first one only', async () => {
    const runStream = vi.fn(async (_options: RunAiPromptStreamOptions) => undefined);
    const store = createAiPromptStore({ runStream, ...storeDeps });
    store.addAttachments([attachment(ID_A, 'a.st', 'x')]);
    await store.submit('with file');
    await store.submit('text only');
    const [first, second] = runStream.mock.calls.map(([options]) => options);
    expect(first!.conversationId).toBe(store.getConversationId());
    expect(first!.attachments?.map((item) => item.name)).toEqual(['a.st']);
    expect(first!.messageId).toMatch(/^[0-9a-f-]{36}$/);
    expect(second!.conversationId).toBe(first!.conversationId);
    expect(second!.attachments).toEqual([]);
    expect(second!.messageId).not.toBe(first!.messageId);
    store.dispose();
  });

  it('gives the files back to the tray when CONNECT refuses the request before answering', async () => {
    const runStream = vi.fn(async (_options: RunAiPromptStreamOptions) => {
      throw new AiPromptStreamError(413, 'attachment-rejected', '"a.st" is larger than 25 MB.');
    });
    const store = createAiPromptStore({ runStream, ...storeDeps });
    store.addAttachments([attachment(ID_A, 'a.st', 'x')]);
    await store.submit('with file');
    expect(store.getSnapshot().status).toBe('error');
    expect(store.getSnapshot().pendingAttachments?.map((item) => item.name)).toEqual(['a.st']);
    store.dispose();
  });
});
