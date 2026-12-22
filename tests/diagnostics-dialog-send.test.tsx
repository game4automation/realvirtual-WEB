// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DiagnosticsDialog } from '../src/core/hmi/DiagnosticsDialog';
import { isDiagnosticsEmailValid, prefillDiagnosticsContact, type DiagnosticsSnapshot } from '../src/core/diagnostics/rv-diagnostics-send';
import { flushDiagnosticsStreamer } from '../src/core/diagnostics/rv-diagnostics-streamer';

const clientEvents = vi.hoisted(() => ({
  contact: undefined as (() => void) | undefined,
  snapshot: undefined as (() => void) | undefined,
}));
vi.mock('../src/core/diagnostics/rv-diagnostics-send', async importOriginal => {
  const client = await importOriginal<typeof import('../src/core/diagnostics/rv-diagnostics-send')>();
  return {
    ...client,
    prefillDiagnosticsContact: async (...args: Parameters<typeof client.prefillDiagnosticsContact>) => {
      const contact = await client.prefillDiagnosticsContact(...args);
      clientEvents.contact?.();
      return contact;
    },
    createDiagnosticsSnapshot: async (...args: Parameters<typeof client.createDiagnosticsSnapshot>) => {
      try { return await client.createDiagnosticsSnapshot(...args); }
      finally { clientEvents.snapshot?.(); }
    },
  };
});

vi.mock('../src/core/diagnostics/rv-diagnostics-streamer', async importOriginal => ({
  ...await importOriginal<typeof import('../src/core/diagnostics/rv-diagnostics-streamer')>(),
  queueTabStateSnapshot: vi.fn(), flushDiagnosticsStreamer: vi.fn().mockResolvedValue(true),
}));

vi.setConfig({ testTimeout: 10_000 });

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), {
  status, headers: { 'Content-Type': 'application/json' },
});

let diagSend: boolean | undefined;
let snapshotNumber: number;
let sendFailure: { error: string; detail?: string | { code: string }; retryAfterSeconds?: number } | null;
let prefill: { email: string | null; licenseId: string | null; customerProjectLink?: string };
let prefillStatus: number;
let snapshotFailure: boolean;
let sendStatus: number;
let snapshotLifetime: number;
let fileStatus: number;
let healthUnavailable: boolean;
let api: ReturnType<typeof vi.fn<typeof fetch>>;

const preview = vi.fn().mockResolvedValue({
  lines: 12, errors: 2, warnings: 3, sources: { browser: true, connect: false }, first: [], last: [],
});
const save = vi.fn().mockResolvedValue({ ok: true, file: 'diag.json', source: 'browser' });
const sendButton = () => screen.getByRole('button', { name: 'Send to realvirtual support' }) as HTMLButtonElement;
const consentBox = () => screen.getByRole('checkbox') as HTMLInputElement;
const emailField = () => screen.getByRole('textbox', { name: /Your e-mail address/ }) as HTMLInputElement;
const callsTo = (path: string) => api.mock.calls.filter(([url]) => String(url) === path);

async function openDialog(sendTimeoutMs?: number): Promise<void> {
  render(<DiagnosticsDialog open mode="send" onClose={() => {}} preview={preview} save={save} sendTimeoutMs={sendTimeoutMs} />);
  // The dialog shell renders before the lazy client and snapshot are ready.
  expect(screen.getByRole('dialog')).toBeTruthy();
  await waitFor(() => expect(screen.getByTestId('diagnostics-scope').textContent).toContain('2 tabs'), { timeout: 5000 });
}

function nextClientCompletion(event: keyof typeof clientEvents): Promise<void> {
  return new Promise(resolve => {
    clientEvents[event] = () => { clientEvents[event] = undefined; resolve(); };
  });
}

async function renderDialogWithFakeTimers(sendTimeoutMs?: number): Promise<void> {
  vi.useFakeTimers();
  const contactReady = nextClientCompletion('contact');
  render(<DiagnosticsDialog open mode="send" onClose={() => {}} preview={preview} save={save} sendTimeoutMs={sendTimeoutMs} />);
  await act(async () => { await contactReady; });
}

async function openDialogWithFakeTimers(sendTimeoutMs?: number): Promise<void> {
  const snapshotReady = nextClientCompletion('snapshot');
  await renderDialogWithFakeTimers(sendTimeoutMs);
  await act(async () => { await vi.advanceTimersByTimeAsync(300); });
  await act(async () => { await snapshotReady; });
  expect(scopeText()).toContain('2 tabs');
}

beforeEach(() => {
  clientEvents.contact = undefined;
  clientEvents.snapshot = undefined;
  diagSend = true;
  snapshotNumber = 0;
  sendFailure = null;
  sendStatus = 200;
  snapshotLifetime = 15 * 60_000;
  fileStatus = 200;
  healthUnavailable = false;
  prefill = { email: 'engineer@example.com', licenseId: null };
  prefillStatus = 200;
  snapshotFailure = false;
  vi.mocked(flushDiagnosticsStreamer).mockClear().mockResolvedValue(true);
  preview.mockClear();
  save.mockClear();
  api = vi.fn<typeof fetch>(async (url, init) => {
    const path = String(url);
    if (path === '/health') {
      if (healthUnavailable) throw new TypeError('offline');
      return json({ status: 'ok', capabilities: { diagSend } });
    }
    if (path === '/diag/prefill') {
      if (prefillStatus === 0) throw new TypeError('offline');
      return json(prefill, prefillStatus);
    }
    if (path === '/diag/snapshot') {
      if (snapshotFailure) return json({ error: 'email-invalid' }, 400);
      const { minutes } = JSON.parse(String(init?.body)) as { minutes: number };
      const id = ++snapshotNumber;
      const snapshot: DiagnosticsSnapshot = {
        snapshotId: `snapshot-${id}`, snapshotHash: String(id).repeat(64),
        expiresAt: new Date(Date.now() + snapshotLifetime).toISOString(), sizeBytes: 500,
        scope: { tabs: 2, windowMinutes: minutes, lines: 41 + id, droppedLines: 3 },
        preview: [`Filtered warning ${id}`, '<script>literal preview</script>'],
      };
      return json(snapshot);
    }
    if (/^\/diag\/snapshot\/[^/]+\/consent$/.test(path)) return json({ nonce: 'one-use-nonce', expiresAt: new Date(Date.now() + 60_000).toISOString() });
    if (path === '/diag/send') return json(sendFailure ?? { ticketId: 'DX-20261112-ABCDEFGH', expiresAt: '2027-02-10T12:00:00Z' }, sendStatus);
    if (/^\/diag\/snapshot\/[^/]+\/file$/.test(path)) return new Response('zip bytes', { status: fileStatus });
    throw new Error(`Unexpected diagnostics request: ${path}`);
  });
  vi.stubGlobal('fetch', api);
});

afterEach(() => { cleanup(); vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

const scopeText = () => screen.getByTestId('diagnostics-scope').textContent ?? '';

describe('DiagnosticsDialog support snapshots', () => {
  it('adds and removes pasted images, rejects more than five, and sends the current images', async () => {
    await openDialog();
    await waitFor(() => expect(consentBox().disabled).toBe(false));
    const canvas = document.createElement('canvas'); canvas.width = 2; canvas.height = 2;
    const blob = await new Promise<Blob>(resolve => canvas.toBlob(value => resolve(value!), 'image/png'));
    const file = new File([blob], 'shared.png', { type: 'image/png' });
    // Construct native events: fireEvent.paste/drop's init path rebuilds DataTransfer
    // from own properties, losing Chromium's internal file list even for a real transfer.
    const transfer = (files: File[]) => { const t = new DataTransfer(); for (const f of files) t.items.add(f); return t; };
    const strip = screen.getByRole('group', { name: 'Report images' });
    fireEvent.click(screen.getByRole('button', { name: 'Refresh preview' }));
    fireEvent(strip, new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: transfer([file]) }));
    // Editing during decoding must invalidate the snapshot without losing the pasted image.
    fireEvent.change(screen.getByRole('textbox', { name: 'What happened?' }), { target: { value: 'With an image' } });
    // Bound the wait for real decoding via the UI. Awaiting a callback inside act
    // would leave React's act queue open across tests if preparation never starts.
    await screen.findByText('Images (1/5) · Paste or drop PNG, JPEG or WebP files', {}, { timeout: 5000 });
    fireEvent.click(screen.getByRole('button', { name: 'Remove image 1' }));
    expect(screen.getByText('Images (0/5) · Paste or drop PNG, JPEG or WebP files')).toBeTruthy();
    fireEvent(strip, new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: transfer(Array.from({ length: 5 }, () => file)) }));
    await screen.findByText('Images (5/5) · Paste or drop PNG, JPEG or WebP files', {}, { timeout: 5000 });
    fireEvent(strip, new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: transfer([file]) }));
    // addImages may load the send client first, so the rejection appears asynchronously.
    expect((await screen.findByRole('alert', {}, { timeout: 5000 })).textContent).toContain('up to 5');
    await waitFor(() => expect(consentBox().disabled).toBe(false));
    const body = JSON.parse(String(callsTo('/diag/snapshot').at(-1)![1]?.body));
    expect(body.images).toHaveLength(5);
    expect(body.images[0]).toEqual(expect.objectContaining({ name: 'shared.png', mime: 'image/png', dataBase64: expect.any(String) }));
    fireEvent.click(consentBox());
    fireEvent.click(sendButton());
    await screen.findByText('DX-20261112-ABCDEFGH');
    expect(JSON.parse(String(callsTo('/diag/send')[0][1]?.body)).snapshotId)
      .toBe(`snapshot-${snapshotNumber}`);
  });

  it('shows the ticket and configured project link after sending', async () => {
    prefill.customerProjectLink = 'https://portal.example/p/customer';
    await openDialog();
    fireEvent.click(consentBox()); fireEvent.click(sendButton());
    await screen.findByText(/Sent · Ticket/);
    expect(screen.getByText('DX-20261112-ABCDEFGH')).toBeTruthy();
    const link = screen.getByRole('link', { name: 'Open reports' });
    expect(link.getAttribute('href')).toBe(prefill.customerProjectLink);
    expect(link.getAttribute('target')).toBe('_blank');
    expect(link.getAttribute('rel')).toBe('noopener');
  });

  it('waits for the browser watermark before requesting a snapshot and reports a timeout in its scope', async () => {
    let finishFlush!: (acknowledged: boolean) => void;
    let flushStarted!: () => void;
    const flushing = new Promise<void>(resolve => { flushStarted = resolve; });
    vi.mocked(flushDiagnosticsStreamer).mockImplementationOnce(() => new Promise(resolve => {
      finishFlush = resolve;
      flushStarted();
    }));
    const snapshotReady = nextClientCompletion('snapshot');
    // The watermark-start event and its controlled acknowledgement replace real debounce/polling time.
    await renderDialogWithFakeTimers();
    await act(async () => { await vi.advanceTimersByTimeAsync(300); });
    await act(async () => { await flushing; });
    expect(flushDiagnosticsStreamer).toHaveBeenCalled();
    expect(callsTo('/diag/snapshot')).toHaveLength(0);
    await act(async () => { finishFlush(false); await snapshotReady; });
    expect(screen.getByText(/Newest browser entries may be missing/).textContent).toContain('2 tabs');
    expect(callsTo('/diag/snapshot')).toHaveLength(1);
  });

  it('releases preview controls after a snapshot fetch never resolves and requires a manual refresh', async () => {
    // Contact/snapshot completion events precede the fake debounce and snapshot-deadline events.
    await openDialogWithFakeTimers();
    const defaultRequest = api.getMockImplementation()!;
    let snapshotStarted!: () => void;
    const requested = new Promise<void>(resolve => { snapshotStarted = resolve; });
    api.mockImplementation(async (url, init) => {
      if (String(url) !== '/diag/snapshot') return defaultRequest(url, init);
      snapshotStarted();
      return new Promise<Response>(() => {});
    });
    fireEvent.click(screen.getByRole('button', { name: 'Refresh preview' }));
    await act(async () => { await vi.advanceTimersByTimeAsync(300); });
    await act(async () => { await requested; });
    expect(callsTo('/diag/snapshot')).toHaveLength(2);
    await act(async () => { await vi.advanceTimersByTimeAsync(20_000); });
    expect(screen.getByRole('alert').textContent).toContain('timed out');
    expect((screen.getByRole('button', { name: 'Refresh preview' }) as HTMLButtonElement).disabled).toBe(false);
    expect((screen.getByLabelText('What happened?') as HTMLInputElement).disabled).toBe(false);
    expect(scopeText()).toContain('42 lines');
    expect((screen.getByRole('button', { name: 'Save file' }) as HTMLButtonElement).disabled).toBe(false);
    expect(sendButton().disabled).toBe(true);
    expect(callsTo('/diag/snapshot')).toHaveLength(2);
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
    expect(callsTo('/diag/snapshot')).toHaveLength(2);
    api.mockImplementation(defaultRequest);
    const refreshed = nextClientCompletion('snapshot');
    fireEvent.click(screen.getByRole('button', { name: 'Refresh preview' }));
    await act(async () => { await vi.advanceTimersByTimeAsync(300); });
    await act(async () => { await refreshed; });
    expect(scopeText()).toContain('43 lines');
  });

  it('says "not reachable" for a bare 5xx from the gateway, never "rejected"', async () => {
    await openDialog();
    const defaultRequest = api.getMockImplementation()!;
    api.mockImplementation(async (url, init) => String(url) === '/diag/send'
      ? new Response('Bad Gateway', { status: 502 }) : defaultRequest(url, init));
    fireEvent.click(consentBox());
    fireEvent.click(sendButton());
    await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('support portal is not reachable right now'));
    expect(screen.getByRole('alert').textContent).not.toContain('rejected');
  });
  it.each(['consent', 'send'] as const)('keeps the snapshot and releases controls after a never-resolving %s fetch', async stage => {
    const sendTimeoutMs = 100;
    // Snapshot completion and the fake consent/send deadline replace real polling and the late-response sleep.
    await openDialogWithFakeTimers(sendTimeoutMs);
    const defaultRequest = api.getMockImplementation()!;
    let release!: (response: Response) => void;
    let requestStarted!: () => void;
    const requested = new Promise<void>(resolve => { requestStarted = resolve; });
    api.mockImplementation(async (url, init) => {
      if (!String(url).endsWith(`/${stage}`)) return defaultRequest(url, init);
      return new Promise<Response>(resolve => { release = resolve; requestStarted(); });
    });
    fireEvent.click(consentBox());
    fireEvent.click(sendButton());
    await act(async () => { await requested; });
    await act(async () => { await vi.advanceTimersByTimeAsync(sendTimeoutMs); });
    expect(screen.getByRole('alert').textContent).toContain('timed out');
    expect(screen.getByRole('alert').textContent).toContain('There is no automatic retry');
    expect(scopeText()).toContain('42 lines');
    expect(consentBox().checked).toBe(false);
    expect(consentBox().disabled).toBe(false);
    expect((screen.getByRole('button', { name: 'Save file' }) as HTMLButtonElement).disabled).toBe(false);
    expect((screen.getByRole('button', { name: 'Refresh preview' }) as HTMLButtonElement).disabled).toBe(false);
    expect(callsTo('/diag/snapshot')).toHaveLength(1);
    const sent = callsTo('/diag/send').length;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(sendTimeoutMs);
      release(json(stage === 'consent' ? { nonce: 'late-nonce' } : { ticketId: 'late-ticket' }));
    });
    expect(callsTo('/diag/send')).toHaveLength(sent);
    expect(callsTo('/diag/snapshot/snapshot-1/consent')).toHaveLength(1);
    expect(screen.queryByText('late-ticket')).toBeNull();
    fireEvent.click(consentBox());
    expect(sendButton().disabled).toBe(false);
  });

  it('shows scope, no content preview and privacy notice with consent initially off', async () => {
    await openDialog();
    expect(consentBox().checked).toBe(false);
    expect(sendButton().disabled).toBe(true);
    expect(screen.getByTestId('diagnostics-scope').textContent).toBe('2 tabs · 15 min · 42 lines · 3 dropped lines');
    expect(screen.queryByLabelText('Report preview')).toBeNull();
    expect(screen.queryByText('Filtered warning 1')).toBeNull();
    expect(screen.queryByText('<script>literal preview</script>')).toBeNull();
    expect(screen.getByText(/Isolated numbers in error messages may remain/).textContent).toContain('90 days, then deleted');
    expect(callsTo('/diag/snapshot')[0][1]?.method).toBe('POST');
    expect(JSON.parse(String(callsTo('/diag/snapshot')[0][1]?.body))).toEqual({ minutes: 15, note: '', email: prefill.email });
    expect(emailField().type).toBe('email');
    expect(emailField().required).toBe(true);
    expect(screen.getByText(/Used only to reply to your report/).textContent).toContain('deleted after 90 days');
    expect(screen.getByText(/Isolated numbers/).textContent).toContain('Your e-mail address is stored with the report for 90 days, then deleted');
    expect(screen.getByText(/Isolated numbers/).textContent).toContain('including your e-mail address and your note, goes to realvirtual support');
    expect(screen.getByText(/Isolated numbers/).textContent).toContain('unverified sender');
    expect(screen.getByText(/Isolated numbers/).textContent).toContain('Nothing is sent until you click');
    expect(callsTo('/diag/send')).toHaveLength(0);
  });

  it('never requests a nonce or sends on open, consent or note changes without a send click', async () => {
    await openDialog();
    fireEvent.click(consentBox());
    expect(sendButton().disabled).toBe(false);
    expect(api.mock.calls.some(([url]) => String(url).endsWith('/consent'))).toBe(false);
    fireEvent.change(screen.getByRole('textbox', { name: 'What happened?' }), { target: { value: 'The conveyor stopped.' } });
    expect(consentBox().checked).toBe(false);
    expect(sendButton().disabled).toBe(true);
    fireEvent.click(sendButton());
    await waitFor(() => expect(scopeText()).toContain('43 lines'));
    expect(callsTo('/diag/send')).toHaveLength(0);
    expect(api.mock.calls.some(([url]) => String(url).endsWith('/consent'))).toBe(false);
    expect(JSON.parse(String(callsTo('/diag/snapshot')[1][1]?.body)).note).toBe('The conveyor stopped.');
  });

  it('invalidates consent immediately on a time-window change and keeps it off for the new snapshot', async () => {
    await openDialog();
    fireEvent.click(consentBox());
    fireEvent.click(screen.getByRole('button', { name: '30' }));
    expect(consentBox().checked).toBe(false);
    expect(sendButton().disabled).toBe(true);
    await waitFor(() => expect(screen.getByTestId('diagnostics-scope').textContent).toContain('30 min'));
    expect(consentBox().checked).toBe(false);
    expect(callsTo('/diag/send')).toHaveLength(0);
  });

  it('caps the note at 2000 characters and includes it in the debounced snapshot', async () => {
    await openDialog();
    fireEvent.change(screen.getByRole('textbox', { name: 'What happened?' }), { target: { value: 'x'.repeat(2001) } });
    expect(screen.getByText('2000 / 2000 characters')).toBeTruthy();
    await waitFor(() => expect(callsTo('/diag/snapshot')).toHaveLength(2));
    expect(JSON.parse(String(callsTo('/diag/snapshot')[1][1]?.body)).note).toHaveLength(2000);
  });

  it('binds the nonce to the displayed hash, sends once after a click, and shows a copyable ticket', async () => {
    const copy = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue(undefined);
    await openDialog();
    fireEvent.click(consentBox());
    fireEvent.click(sendButton());
    await screen.findByText('DX-20261112-ABCDEFGH');
    const consentCall = callsTo('/diag/snapshot/snapshot-1/consent')[0];
    expect(consentCall[1]?.method).toBe('POST');
    expect(JSON.parse(String(consentCall[1]?.body))).toEqual({ snapshotHash: '1'.repeat(64) });
    expect(JSON.parse(String(callsTo('/diag/send')[0][1]?.body))).toEqual({ snapshotId: 'snapshot-1', nonce: 'one-use-nonce' });
    expect(api.mock.calls.indexOf(consentCall)).toBeLessThan(api.mock.calls.indexOf(callsTo('/diag/send')[0]));
    expect(callsTo('/diag/send')).toHaveLength(1);
    expect(sendButton().disabled).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'Copy ticket' }));
    expect(copy).toHaveBeenCalledWith('DX-20261112-ABCDEFGH');
  });

  it('expires the preview, resets consent and requires a fresh preview', async () => {
    snapshotLifetime = 800;
    await openDialog();
    fireEvent.click(consentBox());
    await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('preview has expired'), { timeout: 3000 });
    expect(consentBox().checked).toBe(false);
    expect(sendButton().disabled).toBe(true);
    snapshotLifetime = 15 * 60_000;
    fireEvent.click(screen.getByRole('button', { name: 'Refresh preview' }));
    await waitFor(() => expect(scopeText()).toContain('43 lines'));
    expect(consentBox().checked).toBe(false);
  });

  it('does not send when CONNECT rejects the consent request', async () => {
    await openDialog();
    const defaultRequest = api.getMockImplementation()!;
    api.mockImplementation(async (url, init) => String(url).endsWith('/consent')
      ? json({ error: 'consent-required' }, 403) : defaultRequest(url, init));
    fireEvent.click(consentBox());
    fireEvent.click(sendButton());
    await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('Your consent has expired'));
    expect(callsTo('/diag/send')).toHaveLength(0);
    expect(consentBox().checked).toBe(false);
  });

  it('does not send if the user closes while a consent nonce is being requested', async () => {
    await openDialog();
    const defaultRequest = api.getMockImplementation()!;
    let releaseConsent!: (response: Response) => void;
    api.mockImplementation(async (url, init) => String(url).endsWith('/consent')
      ? new Promise<Response>(resolve => { releaseConsent = resolve; }) : defaultRequest(url, init));
    fireEvent.click(consentBox());
    fireEvent.click(sendButton());
    expect(callsTo('/diag/snapshot/snapshot-1/consent')).toHaveLength(1);
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await act(async () => {
      releaseConsent(json({ nonce: 'late-nonce', expiresAt: new Date(Date.now() + 60_000).toISOString() }));
    });
    expect(callsTo('/diag/send')).toHaveLength(0);
  });

  it.each(['absent', 'false', 'offline'] as const)('offers Save file and the support address when capability is %s', async condition => {
    diagSend = condition === 'absent' ? undefined : false;
    healthUnavailable = condition === 'offline';
    render(<DiagnosticsDialog open mode="send" onClose={() => {}} preview={preview} save={save} />);
    await screen.findByText('Send the file to professional@realvirtual.io');
    expect(screen.queryByRole('checkbox')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Send to realvirtual support' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Save file' }));
    expect(save).toHaveBeenCalledWith({ minutes: 15 });
    expect(callsTo('/diag/snapshot')).toHaveLength(0);
    expect(callsTo('/diag/send')).toHaveLength(0);
  });

  it('saves the exact preview snapshot instead of exporting a new bundle', async () => {
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:diagnostics');
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    await openDialog();
    fireEvent.click(screen.getByRole('button', { name: 'Save file' }));
    await waitFor(() => expect(click).toHaveBeenCalledOnce());
    expect(callsTo('/diag/snapshot/snapshot-1/file')).toHaveLength(1);
    expect(save).not.toHaveBeenCalled();
    expect(callsTo('/diag/send')).toHaveLength(0);
  });

  it('requires a fresh preview for sending but still offers a local export after the snapshot expires', async () => {
    fileStatus = 404;
    await openDialog();
    fireEvent.click(consentBox());
    fireEvent.click(screen.getByRole('button', { name: 'Save file' }));
    expect((await screen.findByRole('alert')).textContent).toContain('This preview has expired');
    expect(save).not.toHaveBeenCalled();
    expect(consentBox().checked).toBe(false);
    expect(sendButton().disabled).toBe(true);
    expect((screen.getByRole('button', { name: 'Save file' }) as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(screen.getByRole('button', { name: 'Save file' }));
    expect(save).toHaveBeenCalledWith({ minutes: 15 });
    await waitFor(() => expect((screen.getByRole('button', { name: 'Save file' }) as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByRole('button', { name: 'Refresh preview' }));
    await waitFor(() => expect(scopeText()).toContain('43 lines'));
  });

  it('keeps the snapshot and allows a manual download retry after a transient failure', async () => {
    fileStatus = 503;
    await openDialog();
    fireEvent.click(consentBox());
    fireEvent.click(screen.getByRole('button', { name: 'Save file' }));
    expect((await screen.findByRole('alert')).textContent).toContain('the same preview is kept');
    expect(save).not.toHaveBeenCalled();
    expect(consentBox().checked).toBe(true);
    expect(scopeText()).toContain('42 lines');
    expect(sendButton().disabled).toBe(false);
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:diagnostics');
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    fileStatus = 200;
    fireEvent.click(screen.getByRole('button', { name: 'Save file' }));
    await waitFor(() => expect(click).toHaveBeenCalledOnce());
    expect(callsTo('/diag/snapshot/snapshot-1/file')).toHaveLength(2);
    expect(callsTo('/diag/snapshot')).toHaveLength(1);
    expect(save).not.toHaveBeenCalled();
  });

  it('releases Save file after a never-resolving download while keeping the preview and consent', async () => {
    // Snapshot completion precedes the fake download-deadline event; no timers are installed after render.
    await openDialogWithFakeTimers();
    const defaultRequest = api.getMockImplementation()!;
    api.mockImplementation(async (url, init) => String(url).endsWith('/file')
      ? new Promise<Response>(() => {}) : defaultRequest(url, init));
    fireEvent.click(consentBox());
    fireEvent.click(screen.getByRole('button', { name: 'Save file' }));
    await act(async () => { await vi.advanceTimersByTimeAsync(20_000); });
    expect(screen.getByRole('alert').textContent).toContain('the same preview is kept');
    expect(scopeText()).toContain('42 lines');
    expect(consentBox().checked).toBe(true);
    expect((screen.getByRole('button', { name: 'Save file' }) as HTMLButtonElement).disabled).toBe(false);
    expect(sendButton().disabled).toBe(false);
    expect(save).not.toHaveBeenCalled();
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
    expect(callsTo('/diag/snapshot/snapshot-1/file')).toHaveLength(1);
    expect(callsTo('/diag/snapshot')).toHaveLength(1);
  });

  it.each([
    [403, 'consent-required', 'Your consent has expired'],
    [404, 'snapshot-expired', 'This preview has expired'],
    [429, 'rate-limited', 'Try again in 60 seconds'],
    [503, 'rate-limited', 'Try again in 60 seconds'],
    [502, 'portal-unreachable', 'support portal is not reachable right now'],
    [502, 'portal-rejected', 'support portal rejected the report'],
  ])('explains %s / %s, resets consent and keeps Save file working', async (status, code, message) => {
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:diagnostics');
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    sendStatus = status as number;
    sendFailure = { error: code as string, retryAfterSeconds: 60 };
    await openDialog();
    fireEvent.click(consentBox());
    fireEvent.click(sendButton());
    await waitFor(() => expect(screen.getByRole('alert').textContent).toContain(message));
    expect(consentBox().checked).toBe(false);
    expect(sendButton().disabled).toBe(true);
    expect((screen.getByRole('button', { name: 'Save file' }) as HTMLButtonElement).disabled).toBe(false);
    expect(callsTo('/diag/send')).toHaveLength(1);
    if (code === 'rate-limited') expect(screen.getByRole('alert').textContent).toContain('There is no automatic retry');
    fireEvent.click(screen.getByRole('button', { name: 'Save file' }));
    if (code === 'snapshot-expired') expect(save).toHaveBeenCalledWith({ minutes: 15 });
    else {
      await waitFor(() => expect(click).toHaveBeenCalledOnce());
      expect(callsTo('/diag/snapshot/snapshot-1/file')).toHaveLength(1);
    }
    expect(callsTo('/diag/send')).toHaveLength(1);
  });

  it.each(['', 'missing-at.example.com', 'user@example.c', 'a'.repeat(243) + '@example.com'])('blocks an invalid e-mail: %s', async email => {
    await openDialog();
    fireEvent.click(consentBox());
    fireEvent.change(emailField(), { target: { value: email } });
    expect(sendButton().disabled).toBe(true);
    expect(consentBox().checked).toBe(false);
    fireEvent.click(sendButton());
    expect(callsTo('/diag/send')).toHaveLength(0);
    expect(callsTo('/diag/snapshot')).toHaveLength(1);
    fireEvent.click(screen.getByRole('button', { name: 'Save file' }));
    expect(save).toHaveBeenCalledWith({ minutes: 15 });
  });

  it.each([200, 404, 503, 0])('leaves an unavailable prefill empty (%s) and accepts manual entry', async status => {
    prefill = { email: null, licenseId: null };
    prefillStatus = status;
    // Contact completion and the fake debounce event precede the manual snapshot-completion event.
    await renderDialogWithFakeTimers();
    expect(screen.getByRole('textbox', { name: /Your e-mail address/ })).toBeTruthy();
    expect(emailField().value).toBe('');
    expect(sendButton().disabled).toBe(true);
    expect(callsTo('/diag/snapshot')).toHaveLength(0);
    expect(screen.queryByLabelText('License ID (optional)')).toBeNull();
    const snapshotReady = nextClientCompletion('snapshot');
    fireEvent.change(emailField(), { target: { value: 'manual@example.com' } });
    await act(async () => { await vi.advanceTimersByTimeAsync(300); });
    await act(async () => { await snapshotReady; });
    expect(scopeText()).toContain('42 lines');
    fireEvent.click(consentBox());
    expect(sendButton().disabled).toBe(false);
  });

  it('bounds an unresponsive prefill and leaves the contact fields empty', async () => {
    api.mockImplementation(() => new Promise<Response>(() => {}));
    vi.useFakeTimers();
    const pending = prefillDiagnosticsContact();
    await vi.advanceTimersByTimeAsync(5000);
    expect(await pending).toEqual({ email: null, licenseId: null });
    expect(api).toHaveBeenCalledTimes(1);
  });

  it('discards malformed prefill hints instead of forwarding a token as a license ID', async () => {
    prefill = { email: 'invalid', licenseId: 'eyJhbGci.eyJzdWI.signature/'.repeat(4) };
    render(<DiagnosticsDialog open mode="send" onClose={() => {}} preview={preview} save={save} />);
    await screen.findByRole('textbox', { name: /Your e-mail address/ });
    expect(emailField().value).toBe('');
    expect(screen.queryByLabelText('License ID (optional)')).toBeNull();
    expect(callsTo('/diag/snapshot')).toHaveLength(0);
  });

  it('prefills the editable e-mail and optional read-only license ID and binds edits to a new snapshot', async () => {
    prefill.licenseId = 'license-123';
    await openDialog();
    expect(callsTo('/diag/prefill')[0][1]?.method ?? 'GET').toBe('GET');
    expect(emailField().value).toBe(prefill.email);
    expect(emailField().readOnly).toBe(false);
    expect((screen.getByLabelText('License ID (optional)') as HTMLInputElement).readOnly).toBe(true);
    expect(JSON.parse(String(callsTo('/diag/snapshot')[0][1]?.body)).licenseId).toBe('license-123');
    fireEvent.click(consentBox());
    fireEvent.change(emailField(), { target: { value: 'other@example.com' } });
    expect(consentBox().checked).toBe(false);
    expect(sendButton().disabled).toBe(true);
    await waitFor(() => expect(scopeText()).toContain('43 lines'));
    expect(consentBox().checked).toBe(false);
    expect(JSON.parse(String(callsTo('/diag/snapshot')[1][1]?.body))).toEqual({
      minutes: 15, note: '', email: 'other@example.com', licenseId: 'license-123',
    });
    expect(callsTo('/diag/send')).toHaveLength(0);
    expect(api.mock.calls.some(([url]) => String(url).endsWith('/consent'))).toBe(false);
  });

  it('shows a snapshot email-invalid response at the field and keeps local saving available', async () => {
    snapshotFailure = true;
    render(<DiagnosticsDialog open mode="send" onClose={() => {}} preview={preview} save={save} />);
    await screen.findByText(/Enter a valid e-mail address/);
    expect(emailField().getAttribute('aria-invalid')).toBe('true');
    expect(sendButton().disabled).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'Save file' }));
    expect(save).toHaveBeenCalledWith({ minutes: 15 });
    expect(callsTo('/diag/send')).toHaveLength(0);
    await waitFor(() => expect((screen.getByRole('button', { name: 'Save file' }) as HTMLButtonElement).disabled).toBe(false));
    snapshotFailure = false;
    fireEvent.change(emailField(), { target: { value: 'corrected@example.com' } });
    await waitFor(() => expect(scopeText()).toContain('42 lines'));
    expect(emailField().getAttribute('aria-invalid')).toBe('false');
  });

  it.each(['email-invalid', 'proof-invalid', 'proof-expired', 'proof-reused', 'rate-limited'])(
    'handles portal detail %s and saves the same snapshot after rejection', async code => {
      sendFailure = { error: 'portal-rejected', detail: code, retryAfterSeconds: 60 };
      sendStatus = 502;
      vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:diagnostics');
      vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
      const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
      await openDialog();
      fireEvent.click(consentBox());
      fireEvent.click(sendButton());
      if (code === 'email-invalid') {
        await screen.findByText(/Enter a valid e-mail address/);
        expect(emailField().getAttribute('aria-invalid')).toBe('true');
      } else await waitFor(() => expect(screen.getByRole('alert').textContent).toContain(
        code === 'rate-limited' ? 'Try again in 60 seconds' : 'support portal rejected the report'));
      expect(consentBox().checked).toBe(false);
      fireEvent.click(screen.getByRole('button', { name: 'Save file' }));
      await waitFor(() => expect(click).toHaveBeenCalledOnce());
      expect(callsTo('/diag/snapshot/snapshot-1/file')).toHaveLength(1);
      expect(callsTo('/diag/send')).toHaveLength(1);
    });

  it('handles a direct 400 email-invalid send response as a field error', async () => {
    sendStatus = 400;
    sendFailure = { error: 'email-invalid' };
    await openDialog();
    fireEvent.click(consentBox());
    fireEvent.click(sendButton());
    await screen.findByText(/Enter a valid e-mail address/);
    expect(emailField().getAttribute('aria-invalid')).toBe('true');
    expect(sendButton().disabled).toBe(true);
  });

  it('validates the contract regex, control characters and 254-character boundary before trimming', () => {
    expect(isDiagnosticsEmailValid(' user+tag@example.com ')).toBe(true);
    expect(isDiagnosticsEmailValid('a'.repeat(242) + '@example.com')).toBe(true);
    for (const email of ['', 'a@b.c', 'a@@b.com', 'a b@example.com', 'a'.repeat(243) + '@example.com',
      'user@example.com\r\n', 'user\u0000@example.com', 'user\u007f@example.com', 'user\u0085@example.com']) {
      expect(isDiagnosticsEmailValid(email), JSON.stringify(email)).toBe(false);
    }
  });
});
