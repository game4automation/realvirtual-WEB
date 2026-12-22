// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import React from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen, fireEvent } from '@testing-library/react';
import { ConnectUpdateSection } from '../src/core/hmi/ConnectUpdateSection';
import { ConnectUpdateNotice } from '../src/core/hmi/ConnectUpdateNotice';
import { connectUpdateStore, __resetConnectUpdateStore, __setConnectUpdateTimings, parseUpdateOverview, type UpdateChannelOffer } from '../src/core/hmi/connect-update-store';
import { setServerUrl } from '../src/core/hmi/connect-store';
import { CONNECT_STABLE_DOWNLOAD_URL, __setConnectDownloadsForTest, __resetConnectDownloadsForTest } from '../src/core/hmi/connect-downloads';

const entry = (id: string, blockedReason: string | null = null, canInstall = false) => ({
  id, installed: '1', available: '2', updateAvailable: true, canInstall, blockedReason,
});
let status: Record<string, unknown>;
let requests: Array<{ url: string; init?: RequestInit }>;
beforeEach(() => {
  __resetConnectUpdateStore();
  __resetConnectDownloadsForTest();
  __setConnectDownloadsForTest({
    stable: { url: CONNECT_STABLE_DOWNLOAD_URL, version: null, build: null, buildDate: null },
    beta: null,
    loaded: true,
  });
  setServerUrl('http://overview.test:5100');
  status = { updateSupported: true, current: { semver: '1', channel: 'stable', build: 1 }, channels: {
    stable: { candidate: { channel: 'stable', semver: '2', build: 2, sha256: 'a'.repeat(64), url: 'https://downloads.test/stable.exe' },
      isNewer: true, isCurrent: false, isDowngrade: false, isChannelSwitch: false, buildDate: null, sizeBytes: null },
  }, state: 'idle', overview: { checkedAt: 'today', entries: [
    entry('connect', 'registration-required'), entry('webBuild', null, true),
    entry('workspace', 'display-only'), entry('hostedViewer', 'display-only'),
  ] } };
  requests = [];
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    requests.push({ url, init });
    return new Response(JSON.stringify(url.endsWith('/health') ? { updateSupported: true }
      : url.endsWith('/update/check') ? { ok: true, overview: status.overview }
        : url.endsWith('/update/apply') ? { ok: true, state: 'downloading' } : status), { status: 200 });
  }));
});
afterEach(() => { cleanup(); __resetConnectUpdateStore(); __resetConnectDownloadsForTest(); vi.unstubAllGlobals(); });

it('parses overview, ignoring unknown ids and reasons and malformed entries', () => {
  const parsed = parseUpdateOverview({ checkedAt: 'today', entries: [entry('webBuild', null, true), entry('future'), entry('connect', 'future'), null] });
  expect(parsed?.entries).toEqual([entry('webBuild', null, true)]);
  expect(parseUpdateOverview(undefined)).toBeNull();
});

it('keeps the old status behavior when overview is absent', async () => {
  delete status.overview;
  await connectUpdateStore.refresh();
  expect(connectUpdateStore.getSnapshot().overview).toBeNull();
  expect(connectUpdateStore.getSnapshot().supported).toBe(true);
});

it('renders entries, only permits installable targets, and checks explicitly', async () => {
  await connectUpdateStore.refresh();
  render(<ConnectUpdateSection />);
  expect(screen.getByText(/registration required/)).toBeTruthy();
  expect(screen.getByRole('link', { name: 'Licence page' }).getAttribute('href')).toBe('http://overview.test:5100/setup');
  expect(screen.getByText('New version in the repository')).toBeTruthy();
  expect(screen.getByText('Hosted version 2')).toBeTruthy();
  expect((screen.getByRole('button', { name: 'Download' }) as HTMLButtonElement).disabled).toBe(true);
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Check now' })); });
  expect(requests.find(r => r.url.endsWith('/update/check'))?.init?.method).toBe('POST');
  expect(connectUpdateStore.getSnapshot().supported).toBe(true);
  expect(connectUpdateStore.getSnapshot().channels).toEqual(status.channels);
  expect(connectUpdateStore.getSnapshot().current).toEqual(status.current);
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Install Web build' })); });
  expect(requests.some(r => r.url.endsWith('/update/apply'))).toBe(false);
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Install' })); });
  expect(JSON.parse(requests.find(r => r.url.endsWith('/update/apply'))!.init!.body as string)).toEqual({ target: 'webBuild' });
});

it('keeps the downloaded receipt and paths when an overview is present and checked', async () => {
  Object.assign(status, { state: 'downloaded', downloadedPath: 'C:/CONNECT/new.exe', pinPath: 'C:/workspace/connect.lock.json' });
  await connectUpdateStore.refresh();
  render(<ConnectUpdateSection />);
  expect(screen.getByText(/New version downloaded to C:\/CONNECT\/new.exe/).textContent).toContain('Stop CONNECT');
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Check now' })); });
  expect(connectUpdateStore.getSnapshot()).toMatchObject({ supported: true, phase: 'downloaded',
    channels: status.channels, downloadedPath: status.downloadedPath, pinPath: status.pinPath });
});

it('keeps beta and back-to-stable actions alongside the overview and confirms the beta candidate', async () => {
  const stable = (status.channels as Record<string, UpdateChannelOffer>).stable;
  const candidate = { ...stable.candidate, channel: 'beta', semver: '3-beta', build: 3 };
  status.current = { semver: '2-beta', channel: 'beta', build: 2 };
  status.channels = { stable: { ...stable, isNewer: false, isDowngrade: true, isChannelSwitch: true },
    beta: { ...stable, candidate } };
  status.overview = { checkedAt: 'today', entries: [{ ...entry('connect', null, true), available: '3-beta+3' }] };
  await connectUpdateStore.refresh();
  render(<ConnectUpdateSection />);
  expect(screen.getByText('Running as Beta 2-beta')).toBeTruthy();
  expect(screen.getByText('Back to Stable 2')).toBeTruthy();
  expect(screen.getAllByRole('button', { name: 'Download' })).toHaveLength(2);
  expect(screen.getAllByRole('button', { name: 'Download' }).every(button => !(button as HTMLButtonElement).disabled)).toBe(true);
  const row = screen.getByText('Beta 3-beta').parentElement!;
  await act(async () => { fireEvent.click(row.querySelector('button')!); });
  const dialog = screen.getByRole('dialog');
  await act(async () => { fireEvent.click(Array.from(dialog.querySelectorAll('button')).find(b => b.textContent === 'Download')!); });
  expect(JSON.parse(requests.find(r => r.url.endsWith('/update/apply'))!.init!.body as string)).toEqual({ candidate });
});

it('polls a webBuild job to its terminal outcome after the section is closed', async () => {
  vi.useFakeTimers();
  try {
    __setConnectUpdateTimings({ activePollMs: 10 });
    await connectUpdateStore.refresh();
    const section = render(<ConnectUpdateSection />);
    await act(async () => { expect(await connectUpdateStore.apply(undefined, 'webBuild')).toBe(true); });
    section.unmount();
    Object.assign(status, { state: 'downloading', jobTarget: 'webBuild' });
    await vi.advanceTimersByTimeAsync(10);
    expect(connectUpdateStore.getSnapshot().phase).toBe('downloading');
    Object.assign(status, { state: 'succeeded' });
    // A timer launches tick() without awaiting it; native Response.json() can still be pending
    // after fake time advances. Wait for the polled state while advancing subsequent ticks too.
    await vi.waitFor(() => {
      expect(connectUpdateStore.getSnapshot()).toMatchObject({ phase: 'succeeded', expected: null, jobTarget: 'webBuild' });
    }, { interval: 10, timeout: 2_000 });
    const count = requests.length;
    await vi.advanceTimersByTimeAsync(100);
    expect(requests).toHaveLength(count);
    render(<ConnectUpdateSection />);
    expect(screen.getByText('Web build updated.')).toBeTruthy();
    expect((screen.getByRole('button', { name: 'Download' }) as HTMLButtonElement).disabled).toBe(true); // registration gate still applies
  } finally { cleanup(); __resetConnectUpdateStore(); vi.useRealTimers(); }
});

it.each(['succeeded', 'failed', 'rolled-back'])('keeps the %s outcome with an overview', async phase => {
  Object.assign(status, { state: phase, jobReason: phase === 'succeeded' ? null : 'swap-failed' });
  await connectUpdateStore.refresh();
  render(<ConnectUpdateSection />);
  expect(screen.getByText(phase === 'succeeded' ? /Updated to 1/ : /could not be replaced/)).toBeTruthy();
});

it.each(['succeeded', 'failed'])('keeps CONNECT offers enabled after a webBuild %s and puts the outcome in its own row', async phase => {
  status.overview = { checkedAt: 'today', entries: [entry('connect', null, true), entry('webBuild', null, true)] };
  Object.assign(status, { state: phase, jobTarget: 'webBuild', jobReason: phase === 'failed' ? 'offline' : null });
  await connectUpdateStore.refresh();
  render(<ConnectUpdateSection />);
  const download = screen.getByRole('button', { name: 'Download' });
  expect((download as HTMLButtonElement).disabled).toBe(false);
  const webRow = screen.getByText('Web build: 1 → 2').parentElement!;
  expect(webRow.textContent).toContain(phase === 'succeeded' ? 'Web build updated.' : 'The update server could not be reached. Try again later.');
  expect(screen.queryByText(/Updated to 1/)).toBeNull();
});

it('keeps CONNECT offers visible but disabled while webBuild is running', async () => {
  Object.assign(status, { state: 'downloading', jobTarget: 'webBuild' });
  status.overview = { checkedAt: 'today', entries: [entry('connect', null, true), entry('webBuild', null, true)] };
  await connectUpdateStore.refresh();
  render(<ConnectUpdateSection />);
  expect(screen.getByText('Updating Web build…')).toBeTruthy();
  expect((screen.getByRole('button', { name: 'Download' }) as HTMLButtonElement).disabled).toBe(true);
});

it('keeps a downloaded CONNECT receipt visible after a later webBuild', async () => {
  Object.assign(status, { state: 'downloaded', jobTarget: 'connect', downloadedPath: 'C:/CONNECT/new.exe' });
  await connectUpdateStore.refresh();
  render(<ConnectUpdateSection />);
  await act(async () => { expect(await connectUpdateStore.apply(undefined, 'webBuild')).toBe(true); });
  // CONNECT gives its downloaded receipt priority when projecting the later web job.
  await act(async () => { await connectUpdateStore.refresh(); });
  expect(screen.getByText(/New version downloaded to C:\/CONNECT\/new.exe/).textContent).toContain('Stop CONNECT');
  expect(connectUpdateStore.getSnapshot().jobTarget).toBe('connect');
});

it.each([null, 'not-supported'])('permits manual Windows download with a headless overview block of %s', async blockedReason => {
  status.overview = { checkedAt: 'today', entries: [entry('connect', blockedReason, blockedReason === null)] };
  await connectUpdateStore.refresh();
  render(<ConnectUpdateSection />);
  expect((screen.getByRole('button', { name: 'Download' }) as HTMLButtonElement).disabled).toBe(false);
  expect(screen.queryByText('Updates are not supported')).toBeNull();
});

it('does not offer CONNECT downloads on an unsupported Linux gateway', async () => {
  Object.assign(status, { updateSupported: false, reason: 'not-supported' });
  status.overview = { checkedAt: 'today', entries: [entry('connect', 'not-supported')] };
  await connectUpdateStore.refresh();
  render(<ConnectUpdateSection />);
  expect(screen.queryByRole('button', { name: 'Download' })).toBeNull();
});

it('shows licence renewal blocks', async () => {
  status.overview = { checkedAt: 'today', entries: [entry('connect', 'license-renewal-required')] };
  await connectUpdateStore.refresh();
  render(<ConnectUpdateSection />);
  expect(screen.getByText(/licence renewal required/)).toBeTruthy();
  expect((screen.getByRole('button', { name: 'Download' }) as HTMLButtonElement).disabled).toBe(true);
});

it('announces any overview update and only opens settings with no requests', async () => {
  status.overview = { checkedAt: 'today', entries: [entry('workspace', 'display-only')] };
  await connectUpdateStore.refresh();
  requests.length = 0;
  const open = vi.fn();
  render(<ConnectUpdateNotice onOpenSettings={open} />);
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Update available' })); });
  expect(open).toHaveBeenCalledOnce();
  expect(requests).toEqual([]);
});
