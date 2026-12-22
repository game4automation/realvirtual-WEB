// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DiagnosticsDialog } from '../src/core/hmi/DiagnosticsDialog';
import { createDiagnosticsSnapshot, diagnosticsSendErrorMessage, type DiagnosticsSnapshot } from '../src/core/diagnostics/rv-diagnostics-send';
import { flushDiagnosticsStreamer, queueTabStateSnapshot } from '../src/core/diagnostics/rv-diagnostics-streamer';

vi.mock('../src/core/diagnostics/rv-diagnostics-streamer', async importOriginal => ({
  ...await importOriginal<typeof import('../src/core/diagnostics/rv-diagnostics-streamer')>(),
  queueTabStateSnapshot: vi.fn(), flushDiagnosticsStreamer: vi.fn().mockResolvedValue(true),
}));

vi.setConfig({ testTimeout: 10_000 });

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), {
  status, headers: { 'Content-Type': 'application/json' },
});
let diagSuggest: boolean | undefined;
let snapshotNumber: number;
let snapshotLifetime: number;
let snapshotFailure: boolean;
let sendFailure: string | null;
let api: ReturnType<typeof vi.fn<typeof fetch>>;
const save = vi.fn().mockResolvedValue({ ok: true, file: 'local.json', source: 'browser' });
const preview = vi.fn().mockResolvedValue({
  lines: 1, errors: 1, warnings: 0, sources: { browser: true, connect: false }, first: [], last: [],
});
const consent = () => screen.getByRole('checkbox', { name: /I consent/ }) as HTMLInputElement;
const logBox = () => screen.getByRole('checkbox', { name: 'Include diagnostic log' }) as HTMLInputElement;
const sendButton = () => screen.getByRole('button', { name: 'Send to realvirtual support' }) as HTMLButtonElement;
const callsTo = (path: string) => api.mock.calls.filter(([url]) => String(url) === path);
const snapshotBody = () => JSON.parse(String(callsTo('/diag/snapshot').at(-1)![1]?.body));
const scope = () => screen.getByTestId('diagnostics-scope').textContent ?? '';
const ready = () => waitFor(() => expect(consent().disabled).toBe(false), { timeout: 5000 });
const chooseSuggestion = () => fireEvent.click(screen.getByRole('button', { name: 'Suggest an improvement' }));
const writeNote = (value = 'Please add a clearer status indicator.') => fireEvent.change(
  screen.getByRole('textbox', { name: /What would you like to see improved|What happened/ }), { target: { value } },
);

function snapshot(id: string, minutes: number, includeLog: boolean): DiagnosticsSnapshot {
  return {
    snapshotId: id, snapshotHash: 'a'.repeat(64), sizeBytes: 400,
    expiresAt: new Date(Date.now() + snapshotLifetime).toISOString(),
    scope: { tabs: includeLog ? 2 : 0, windowMinutes: minutes, lines: includeLog ? 42 : 0, droppedLines: 0 },
    preview: includeLog ? ['Filtered warning'] : [],
  };
}

async function openDialog(sendTimeoutMs?: number): Promise<void> {
  render(<DiagnosticsDialog open mode="send" onClose={() => {}} save={save} preview={preview} sendTimeoutMs={sendTimeoutMs} />);
  await ready();
}

async function openSuggestion(sendTimeoutMs?: number): Promise<void> {
  await openDialog(sendTimeoutMs);
  chooseSuggestion();
  writeNote();
  await ready();
}

beforeEach(() => {
  diagSuggest = true;
  snapshotNumber = 0;
  snapshotLifetime = 15 * 60_000;
  snapshotFailure = false;
  sendFailure = null;
  save.mockClear();
  preview.mockClear();
  vi.mocked(flushDiagnosticsStreamer).mockClear().mockResolvedValue(true);
  vi.mocked(queueTabStateSnapshot).mockClear();
  vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:diagnostics');
  vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
  api = vi.fn<typeof fetch>(async (url, init) => {
    const path = String(url);
    if (path === '/health') return json({ status: 'ok', capabilities: { diagSend: true, diagSuggest } });
    if (path === '/diag/prefill') return json({ email: 'engineer@example.com', licenseId: 'prefilled-license' });
    if (path === '/diag/snapshot') {
      if (snapshotFailure) throw new TypeError('offline');
      const body = JSON.parse(String(init?.body));
      return json(snapshot(`snapshot-${++snapshotNumber}`, body.minutes, body.includeLog !== false));
    }
    if (path.endsWith('/consent')) return json({ nonce: 'fresh-nonce', expiresAt: new Date(Date.now() + 60_000).toISOString() });
    if (path === '/diag/send') return sendFailure
      ? json({ error: sendFailure, retryAfterSeconds: 60 }, 502)
      : json({ ticketId: 'DX-20261115-ABCDEFGH', expiresAt: '2027-02-13T12:00:00Z' });
    if (path.endsWith('/file')) return new Response('frozen zip');
    throw new Error(`Unexpected request: ${path}`);
  });
  vi.stubGlobal('fetch', api);
});

afterEach(() => { cleanup(); vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe('DiagnosticsDialog suggestions', () => {
  it.each([undefined, false])('keeps the legacy dialog and request when diagSuggest is %s', async capability => {
    diagSuggest = capability;
    await openDialog();
    expect(screen.queryByRole('group', { name: 'Report type' })).toBeNull();
    expect(screen.queryByRole('checkbox', { name: 'Include diagnostic log' })).toBeNull();
    expect(screen.getByRole('dialog').textContent).toContain('Report a problem');
    expect(snapshotBody()).toEqual({ minutes: 15, note: '', email: 'engineer@example.com', licenseId: 'prefilled-license' });
    expect(screen.getByLabelText('License ID (optional)')).toBeTruthy();
    expect(screen.getByRole('textbox', { name: 'What happened?' })).toBeTruthy();
  });

  it('resets log defaults, snapshot and consent on each type change', async () => {
    await openDialog();
    expect(logBox().checked).toBe(true);
    fireEvent.click(consent());
    expect(sendButton().disabled).toBe(false);
    chooseSuggestion();
    expect(screen.getByRole('heading', { name: 'Suggest an improvement' })).toBeTruthy();
    expect(logBox().checked).toBe(false);
    expect(consent().checked).toBe(false);
    expect(sendButton().disabled).toBe(true);
    expect(scope()).not.toContain('42 lines');
    await ready();
    expect(snapshotBody()).toMatchObject({ kind: 'suggestion', includeLog: false });
    fireEvent.click(consent());
    fireEvent.click(screen.getByRole('button', { name: 'Report a problem' }));
    expect(logBox().checked).toBe(true);
    expect(consent().checked).toBe(false);
    expect(sendButton().disabled).toBe(true);
    await ready();
    expect(snapshotBody().includeLog).toBe(true);
    expect(snapshotBody()).not.toHaveProperty('kind');
    expect(callsTo('/diag/send')).toHaveLength(0);
  });

  it('requires a non-whitespace suggestion, a valid e-mail and consent before sending', async () => {
    await openDialog();
    chooseSuggestion();
    await ready();
    const note = screen.getByRole('textbox', { name: /What would you like to see improved/ }) as HTMLTextAreaElement;
    expect(note.required).toBe(true);
    fireEvent.click(consent());
    expect(sendButton().disabled).toBe(true);
    writeNote('   ');
    await ready();
    fireEvent.click(consent());
    expect(sendButton().disabled).toBe(true);
    writeNote();
    await ready();
    expect(sendButton().disabled).toBe(true);
    expect(callsTo('/diag/send')).toHaveLength(0);
    fireEvent.click(consent());
    expect(sendButton().disabled).toBe(false);
    fireEvent.change(screen.getByRole('textbox', { name: /Your e-mail address/ }), { target: { value: 'invalid' } });
    expect(consent().checked).toBe(false);
    expect(sendButton().disabled).toBe(true);
    fireEvent.change(screen.getByRole('textbox', { name: /Your e-mail address/ }), { target: { value: 'reply@example.com' } });
    await ready();
    fireEvent.click(consent());
    fireEvent.click(sendButton());
    await screen.findByText('DX-20261115-ABCDEFGH');
    expect(callsTo('/diag/send')).toHaveLength(1);
    expect(snapshotBody()).toMatchObject({ kind: 'suggestion', includeLog: false, email: 'reply@example.com' });
  });

  it('omits licence and flush without a log, keeps Save file and changes the content and consent text', async () => {
    await openDialog();
    expect(screen.getByText(/Contains node and signal names/).textContent).toContain('Includes your license ID');
    expect(consent().labels?.[0].textContent).toContain('this preview');
    vi.mocked(flushDiagnosticsStreamer).mockClear().mockResolvedValue(false);
    vi.mocked(queueTabStateSnapshot).mockClear();
    chooseSuggestion();
    writeNote();
    await ready();
    expect(screen.queryByLabelText('License ID (optional)')).toBeNull();
    expect(snapshotBody()).not.toHaveProperty('licenseId');
    expect(flushDiagnosticsStreamer).not.toHaveBeenCalled();
    expect(queueTabStateSnapshot).not.toHaveBeenCalled();
    expect(screen.queryByText(/Newest browser entries may be missing/)).toBeNull();
    expect(screen.getByText(/Sends: your note/).textContent).toContain('No log, no model data');
    expect(consent().labels?.[0].textContent).toContain('note, e-mail address and version numbers');
    for (const value of ['5', '15', '30', '60']) {
      expect((screen.getByRole('button', { name: value }) as HTMLButtonElement).disabled).toBe(true);
    }
    const id = `snapshot-${snapshotNumber}`;
    fireEvent.click(screen.getByRole('button', { name: 'Save file' }));
    await waitFor(() => expect(HTMLAnchorElement.prototype.click).toHaveBeenCalledOnce());
    expect(callsTo(`/diag/snapshot/${id}/file`)).toHaveLength(1);
    expect(save).not.toHaveBeenCalled();
    expect(callsTo('/diag/send')).toHaveLength(0);
    fireEvent.click(logBox());
    await ready();
    expect(snapshotBody()).toMatchObject({ kind: 'suggestion', includeLog: true, licenseId: 'prefilled-license' });
    expect(screen.getByLabelText('License ID (optional)')).toBeTruthy();
    expect(screen.getByText(/Newest browser entries may be missing/)).toBeTruthy();
    expect(consent().labels?.[0].textContent).toContain('this preview');
  });

  it('invalidates a problem on checkbox changes and omits kind for a problem without a log', async () => {
    await openDialog();
    fireEvent.click(consent());
    fireEvent.click(logBox());
    expect(consent().checked).toBe(false);
    expect(consent().disabled).toBe(true);
    expect(sendButton().disabled).toBe(true);
    await ready();
    expect(snapshotBody()).toEqual({ minutes: 15, note: '', email: 'engineer@example.com', includeLog: false });
    fireEvent.click(consent());
    fireEvent.click(sendButton());
    await screen.findByText('DX-20261115-ABCDEFGH');
    expect(callsTo('/diag/send')).toHaveLength(1);
  });

  it.each(['checkbox', 'type'] as const)('discards a late log snapshot after changing the %s', async change => {
    await openDialog();
    writeNote();
    await ready();
    fireEvent.click(consent());
    const original = api.getMockImplementation()!;
    const pending: Array<{ release: (response: Response) => void; signal: AbortSignal | null | undefined }> = [];
    api.mockImplementation(async (url, init) => String(url) === '/diag/snapshot'
      ? new Promise<Response>(release => { pending.push({ release, signal: init?.signal }); }) : original(url, init));
    fireEvent.click(screen.getByRole('button', { name: 'Refresh preview' }));
    await waitFor(() => expect(pending).toHaveLength(1));
    if (change === 'checkbox') fireEvent.click(logBox()); else chooseSuggestion();
    expect(pending[0].signal?.aborted).toBe(true);
    await waitFor(() => expect(pending).toHaveLength(2));
    await act(async () => {
      pending[0].release(json({ ...snapshot('stale-with-log', 15, true), scope: { tabs: 99, windowMinutes: 15, lines: 999, droppedLines: 0 } }));
    });
    expect(scope()).not.toContain('99 tabs');
    expect(scope()).not.toContain('999 lines');
    expect(consent().checked).toBe(false);
    expect(consent().disabled).toBe(true);
    expect(sendButton().disabled).toBe(true);
    fireEvent.click(sendButton());
    expect(callsTo('/diag/send')).toHaveLength(0);
    await act(async () => { pending[1].release(json(snapshot('fresh-without-log', 15, false))); });
    await ready();
    fireEvent.click(consent());
    fireEvent.click(sendButton());
    await screen.findByText('DX-20261115-ABCDEFGH');
    expect(JSON.parse(String(callsTo('/diag/send')[0][1]?.body)).snapshotId).toBe('fresh-without-log');
    expect(callsTo('/diag/snapshot/stale-with-log/consent')).toHaveLength(0);
  });

  it.each(['expired', 'failed', 'invalid-email'] as const)('never exports a local log when the no-log snapshot is %s', async condition => {
    await openSuggestion();
    if (condition === 'expired') {
      snapshotLifetime = 800;
      fireEvent.click(screen.getByRole('button', { name: 'Refresh preview' }));
      await ready();
      await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('This preview has expired'), { timeout: 3000 });
      snapshotLifetime = 15 * 60_000;
    } else if (condition === 'failed') {
      snapshotFailure = true;
      writeNote('Updated suggestion');
      await screen.findByRole('alert');
    } else {
      fireEvent.change(screen.getByRole('textbox', { name: /Your e-mail address/ }), { target: { value: 'invalid' } });
    }
    const count = callsTo('/diag/snapshot').length;
    fireEvent.click(screen.getByRole('button', { name: 'Save file' }));
    if (condition === 'expired') {
      await waitFor(() => expect(HTMLAnchorElement.prototype.click).toHaveBeenCalledOnce());
      expect(callsTo('/diag/snapshot')).toHaveLength(count + 1);
      expect(callsTo(`/diag/snapshot/snapshot-${snapshotNumber}/file`)).toHaveLength(1);
    } else {
      await waitFor(() => expect((screen.getByRole('button', { name: 'Save file' }) as HTMLButtonElement).disabled).toBe(false));
      expect(screen.getAllByText(condition === 'failed' ? /CONNECT could not be reached/ : /Enter a valid e-mail address/).length).toBeGreaterThan(0);
      if (condition === 'failed') expect(callsTo('/diag/snapshot')).toHaveLength(count + 1);
      expect(HTMLAnchorElement.prototype.click).not.toHaveBeenCalled();
    }
    expect(save).not.toHaveBeenCalled();
    expect(callsTo('/diag/send')).toHaveLength(0);
  });

  it.each([
    ['offline', 'CONNECT could not be reached'],
    ['timeout', 'diagnostics request timed out'],
    ['rate-limited', 'Try again in 60 seconds'],
    ['portal-rejected', 'support portal rejected the report'],
    ['suggestions-unavailable', 'Suggestions are not available yet on this server'],
  ])('shows the %s error in suggestion mode and keeps the frozen file available', async (code, message) => {
    await openSuggestion(code === 'timeout' ? 100 : undefined);
    const id = `snapshot-${snapshotNumber}`;
    sendFailure = code;
    if (code === 'offline' || code === 'timeout') {
      const original = api.getMockImplementation()!;
      api.mockImplementation(async (url, init) => {
        if (String(url) !== '/diag/send') return original(url, init);
        if (code === 'offline') throw new TypeError('offline');
        return new Promise<Response>(() => {});
      });
    }
    fireEvent.click(consent());
    fireEvent.click(sendButton());
    await waitFor(() => expect(screen.getByRole('alert').textContent).toContain(message));
    if (code === 'suggestions-unavailable') expect(screen.getByRole('alert').textContent).toBe(message);
    expect(consent().checked).toBe(false);
    expect(sendButton().disabled).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'Save file' }));
    await waitFor(() => expect(HTMLAnchorElement.prototype.click).toHaveBeenCalledOnce());
    expect(callsTo(`/diag/snapshot/${id}/file`)).toHaveLength(1);
    expect(save).not.toHaveBeenCalled();
    expect(callsTo('/diag/send')).toHaveLength(1);
  });

  it('fails closed if diagSuggest disappears before a no-log snapshot is requested', async () => {
    diagSuggest = false;
    await expect(createDiagnosticsSnapshot(15, 'Suggestion', 'reply@example.com', 'licence', undefined,
      { kind: 'suggestion', includeLog: false })).rejects.toMatchObject({ code: 'suggestions-unavailable' });
    expect(callsTo('/diag/snapshot')).toHaveLength(0);
    expect(flushDiagnosticsStreamer).not.toHaveBeenCalled();
  });

  describe.each([
    ['a suggestion', { kind: 'suggestion' as const, includeLog: false }],
    ['a problem without log', { kind: 'problem' as const, includeLog: false }],
  ])('when the capability probe itself fails for %s', (_name, options) => {
    const probeFails = (mode: 'offline' | 'http500' | 'timeout') => {
      const original = api.getMockImplementation()!;
      api.mockImplementation(async (url, init) => {
        if (String(url) !== '/health') return original(url, init);
        if (mode === 'offline') throw new TypeError('offline');
        if (mode === 'http500') return new Response('boom', { status: 500 });
        return new Promise<Response>(() => {});
      });
    };
    const create = () => createDiagnosticsSnapshot(15, 'Note', 'reply@example.com', 'licence', undefined, options);
    const untouched = () => {
      expect(callsTo('/diag/snapshot')).toHaveLength(0);
      expect(flushDiagnosticsStreamer).not.toHaveBeenCalled();
    };

    it('passes an offline CONNECT through instead of claiming suggestions are unavailable', async () => {
      probeFails('offline');
      const error = await create().then(() => null, (e: unknown) => e);
      expect(error).toBeInstanceOf(TypeError);
      expect(diagnosticsSendErrorMessage(error)).toBe('CONNECT could not be reached. Try Save file to keep a local copy.');
      untouched();
    });

    it('maps an HTTP 500 of /health to the portal-unreachable error', async () => {
      probeFails('http500');
      await expect(create()).rejects.toMatchObject({ code: 'portal-unreachable' });
      untouched();
    });

    it('maps a /health timeout to request-timeout', async () => {
      vi.useFakeTimers();
      probeFails('timeout');
      const outcome = create().then(() => null, (e: unknown) => e);
      await vi.advanceTimersByTimeAsync(5001);
      expect(await outcome).toMatchObject({ code: 'request-timeout' });
      untouched();
    });

    it('still reports suggestions-unavailable when /health answers without the capability', async () => {
      diagSuggest = false;
      await expect(create()).rejects.toMatchObject({ code: 'suggestions-unavailable' });
      untouched();
    });
  });

  it('keeps Settings save mode unchanged even on a capable server', async () => {
    render(<DiagnosticsDialog open onClose={() => {}} preview={preview} save={save} />);
    await screen.findByTestId('diagnostics-counts');
    expect(screen.queryByRole('group', { name: 'Report type' })).toBeNull();
    expect(screen.queryByRole('checkbox')).toBeNull();
    expect(callsTo('/health')).toHaveLength(0);
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(save).toHaveBeenCalledWith({ minutes: 15 });
  });

  // The guard against a send command lives in tests/diagnostics-command-registrations.node.test.ts (whole source tree).
});
