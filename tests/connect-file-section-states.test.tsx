// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { userEvent } from 'vitest/browser';
import ConnectFileSection from '../src/core/hmi/ConnectFileSection';
import { getProjectStore, type ProjectSnapshot } from '../src/core/project/project-store';
import type { ProjectBackend } from '../src/core/project/backends/project-backend';
import { getConnectSnapshot } from '../src/core/hmi/connect-store';
import { resetConnectFileStatus, setConnectFileStatus } from '../src/core/hmi/connect-file-status';
import {
  configureDocumentLease, LEASE_HELD_ELSEWHERE, resetConnectDocumentLease,
  setConnectLeaseTransport, transitionConnectDocument, type ConnectDocumentKey,
} from '../src/core/hmi/connect-document-lease';
import { commandRegistry } from '../src/core/hmi/rv-command-registry';
import { CONNECT_INTERFACE_CREATE_COMMAND } from '../src/core/hmi/connect-commands';
import { ERROR, INK_HIGH, INK_LOW, INK_MID, MONO, WARN } from '../src/core/hmi/shared-sx';

vi.mock('../src/core/hmi/connect-state', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/core/hmi/connect-state')>();
  return { ...actual, getConnectSnapshot: vi.fn(actual.getConnectSnapshot) };
});

const OPEN = { projectId: 'p1', documentId: 'd1' };
const PATH = 'models/line.connect.json';
const CONFLICT = {
  conflict: true as const, document: 'd1', ref: PATH, fileRevision: 'r0',
  gatewayRevision: 'inst-a:10', diffSummary: 'different: s7-1', actions: ['load', 'keep'] as Array<'load' | 'keep'>,
};
let project: ProjectSnapshot;
let backend: ProjectBackend;

beforeEach(() => {
  resetConnectDocumentLease();
  resetConnectFileStatus();
  const store = getProjectStore();
  project = {
    ...store.getSnapshot(), project: { id: 'p1' }, writable: true,
    documents: [{ id: 'd1', path: 'models/line.glb', name: 'Line', tier: 'user' }],
  } as ProjectSnapshot;
  backend = { writable: true } as ProjectBackend;
  vi.spyOn(store, 'getSnapshot').mockImplementation(() => project);
  vi.spyOn(store, 'getBackend').mockImplementation(() => backend);
  vi.mocked(getConnectSnapshot).mockReturnValue({ ...getConnectSnapshot(), interfaces: [] });
});

afterEach(() => {
  cleanup();
  resetConnectDocumentLease();
  resetConnectFileStatus();
  vi.restoreAllMocks();
});

async function activate(webDocument: ConnectDocumentKey | null = OPEN, heldElsewhere = false) {
  configureDocumentLease(true);
  setConnectLeaseTransport(async () => ({
    type: 'lease_result', requestId: 'r', ok: !heldElsewhere,
    ...(heldElsewhere ? { reason: 'held-by-other' } : { leaseId: 'L', webDocument }),
  }));
  await transitionConnectDocument(OPEN);
}

function cssColor(token: string) {
  const probe = document.createElement('span');
  probe.style.color = token;
  return probe.style.color;
}

function expectDisplay(value: string, explanation: string, tone = INK_MID) {
  expect(screen.getByText('Configuration')).toBeTruthy();
  expect(getComputedStyle(screen.getByText('Configuration')).color).toBe(cssColor(INK_LOW));
  expect(getComputedStyle(screen.getByText(value)).color).toBe(cssColor(INK_HIGH));
  const status = screen.getByTestId('connect-file-status');
  expect(status.textContent).toBe(explanation);
  expect(getComputedStyle(status).color).toBe(cssColor(tone));
  // Apply the English-only check to every state, including expanded decisions.
  expectEnglishOnly();
}

function expectEnglishOnly() {
  expect(screen.getByTestId('connect-file-section').textContent)
    .not.toMatch(/\b(Konfiguration|Gespeichert|Speichern|Schreibgeschützt|Abbrechen|Auflösen)\b/i);
}

function expectNoProblems() {
  expect(screen.queryByTestId('connect-file-error')).toBeNull();
  expect(screen.queryByTestId('WarningAmberIcon')).toBeNull();
  for (const line of screen.getByTestId('connect-file-section').querySelectorAll('.MuiTypography-root')) {
    expect(getComputedStyle(line).color).not.toBe(cssColor(ERROR));
    expect(getComputedStyle(line).color).not.toBe(cssColor(WARN));
  }
}

describe('Configuration block states', () => {
  it('a: renders the linked path separately from its neutral Saved explanation', async () => {
    await activate();
    setConnectFileStatus({ pushMode: true, documentId: 'd1', path: PATH, state: 'saved' });
    render(<ConnectFileSection viewer={null} />);
    expectDisplay(PATH, 'Saved');
    expect(getComputedStyle(screen.getByText(PATH)).fontFamily).toBe(MONO);
    expect(screen.queryByRole('button')).toBeNull();
    expectNoProblems();
  });

  it.each([
    ['saving', 'Saving...', INK_MID],
    ['not-saved', 'Not saved: Disk write failed', ERROR],
  ] as const)('b: shows %s with the appropriate tone', async (state, explanation, tone) => {
    await activate();
    setConnectFileStatus({ pushMode: true, documentId: 'd1', path: PATH, state, reason: 'Disk write failed' });
    render(<ConnectFileSection viewer={null} />);
    expectDisplay(PATH, explanation, tone);
    expect(screen.queryByRole('button')).toBeNull();
    if (state === 'saving') expectNoProblems();
  });

  it('c: offers one quiet Save action for a writable gateway-only configuration', async () => {
    await activate();
    const execute = vi.spyOn(commandRegistry, 'execute').mockResolvedValue({ ok: true, value: { created: true } } as never);
    render(<ConnectFileSection viewer={null} />);
    expectDisplay('CONNECT gateway only', 'Not saved in project.');
    const save = screen.getByRole('button', { name: 'Save in project...' });
    expect(screen.getAllByRole('button')).toHaveLength(1);
    expect(getComputedStyle(save).textTransform).toBe('none');
    expect(getComputedStyle(save).minWidth).toBe('0px');
    await act(async () => { fireEvent.click(save); });
    expect(execute).toHaveBeenCalledWith(CONNECT_INTERFACE_CREATE_COMMAND,
      { document: 'd1', destination: 'project' }, { origin: 'ui' });
    expectNoProblems();
  });

  it.each(['backend', 'snapshot', 'bundled'] as const)('d: hides Save and uses no problem colour for %s read-only state', async source => {
    await activate();
    if (source === 'backend') backend = { writable: false } as ProjectBackend;
    if (source === 'snapshot') project = { ...project, writable: false };
    if (source === 'bundled') project = { ...project, documents: project.documents.map(d => ({ ...d, tier: 'bundled' })) };
    render(<ConnectFileSection viewer={null} />);
    expectDisplay('CONNECT gateway only', 'Not saved in project. This project is read-only.');
    expect(screen.getByTestId('connect-file-readonly').textContent).toBe('Not saved in project. This project is read-only.');
    expect(screen.queryByRole('button')).toBeNull();
    expectNoProblems();
  });

  it('updates Save visibility when the project becomes read-only', async () => {
    await activate();
    const view = render(<ConnectFileSection viewer={null} />);
    expect(screen.getByRole('button', { name: 'Save in project...' })).toBeTruthy();
    project = { ...project, writable: false };
    view.rerender(<ConnectFileSection viewer={null} />);
    expectDisplay('CONNECT gateway only', 'Not saved in project. This project is read-only.');
    expect(screen.queryByRole('button')).toBeNull();
    expectNoProblems();
  });

  it('e: distinguishes host configuration from this model’s gateway-only configuration', async () => {
    await activate(null);
    vi.mocked(getConnectSnapshot).mockReturnValue({ ...getConnectSnapshot(), interfaces: [{ id: 'host', type: 'S7', enabled: true, signals: [] }] });
    render(<ConnectFileSection viewer={null} />);
    expectDisplay('CONNECT gateway', 'Not from this project.');
    expect(screen.queryByRole('button')).toBeNull();
    expectNoProblems();
  });

  it('f: keeps the block visible when no configuration is active for the open model', async () => {
    await activate({ projectId: 'p1', documentId: 'other' });
    render(<ConnectFileSection viewer={null} />);
    expectDisplay('None active', 'No CONNECT configuration is active for this model.');
    expect(screen.queryByRole('button')).toBeNull();
    expectNoProblems();
  });

  it('g: expands the existing three conflict decisions with the keyboard', async () => {
    await activate();
    setConnectFileStatus({ documentId: 'd1', path: PATH, conflict: CONFLICT });
    render(<ConnectFileSection viewer={null} />);
    expectDisplay(PATH, "Gateway configuration differs from the model's file.", WARN);
    expect(screen.getByTestId('WarningAmberIcon')).toBeTruthy();
    const resolve = screen.getByRole('button', { name: 'Resolve...' });
    expect(resolve.getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByTestId('connect-file-load')).toBeNull();
    resolve.focus();
    await act(async () => { await userEvent.keyboard('{Enter}'); });
    expect(resolve.getAttribute('aria-expanded')).toBe('true');
    expect(screen.getByTestId('connect-file-conflict').id).toBe(resolve.getAttribute('aria-controls'));
    expect(screen.getByTestId('connect-file-load').textContent).toBe('Load from file');
    expect(screen.getByTestId('connect-file-keep').textContent).toBe('Keep gateway and save to file');
    expect(screen.getByTestId('connect-file-cancel').textContent).toBe('Cancel');
    expectEnglishOnly();
  });

  it('g: explains replacement of another model and exposes the reason Keep is disabled', async () => {
    await activate({ projectId: 'p1', documentId: 'other' });
    const reason = "The configuration on CONNECT belongs to another model and is not saved into this model's file.";
    setConnectFileStatus({ documentId: 'd1', path: PATH, conflict: {
      ...CONFLICT, actions: ['load'], keepDisabledReason: reason,
      otherDocument: { projectId: 'p1', documentId: 'other', name: 'Other line' },
    } });
    render(<ConnectFileSection viewer={null} />);
    expectDisplay('CONNECT gateway', 'CONNECT holds the configuration of "Other line".', WARN);
    fireEvent.click(screen.getByRole('button', { name: 'Resolve...' }));
    expect(screen.getByText('Loading this model\'s file replaces it. It is stored only on this CONNECT gateway and is not saved in the project of "Other line".')).toBeTruthy();
    const keep = screen.getByTestId('connect-file-keep') as HTMLButtonElement;
    expect(keep.disabled).toBe(true);
    expect(document.getElementById(keep.getAttribute('aria-describedby')!)?.textContent).toBe(reason);
    expectEnglishOnly();
  });

  it('explains why the other session cannot supply live values for this model', async () => {
    configureDocumentLease(true);
    setConnectLeaseTransport(async () => ({ type: 'lease_result', requestId: 'r', ok: false, reason: 'seat',
      webDocument: OPEN, configDocument: { ...OPEN, documentId: 'd2' }, holder: 'tab 2' }));
    await transitionConnectDocument(OPEN);
    render(<ConnectFileSection viewer={null} />);
    expectDisplay('Controlled by another session',
      'CONNECT is controlled by another browser session (tab 2). No CONNECT configuration is active for this model.', WARN);
    expect(screen.getByRole('button', { name: 'Retry' })).toBeTruthy();
  });

  it('g: offers Retry while another session holds control and recovers on click', async () => {
    await activate(null, true);
    render(<ConnectFileSection viewer={null} />);
    expectDisplay('Controlled by another session', LEASE_HELD_ELSEWHERE, WARN);
    expect(screen.getByTestId('WarningAmberIcon')).toBeTruthy();
    const retry = screen.getByRole('button', { name: 'Retry' });
    expect(screen.getAllByRole('button')).toHaveLength(1);
    expect(getComputedStyle(retry).textTransform).toBe('none');
    const activateLease = vi.fn(async () => ({ type: 'lease_result' as const, requestId: 'retry', ok: true, leaseId: 'L', webDocument: OPEN }));
    setConnectLeaseTransport(activateLease);
    await act(async () => { fireEvent.click(retry); });
    expect(activateLease).toHaveBeenCalledWith({ type: 'lease_activate', ...OPEN });
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
    expectDisplay('CONNECT gateway only', 'Not saved in project.');
  });

  it('explains a read-only linked file neutrally while retaining genuine save failures', async () => {
    await activate();
    project = { ...project, writable: false };
    setConnectFileStatus({ pushMode: true, documentId: 'd1', path: PATH, state: 'saved' });
    render(<ConnectFileSection viewer={null} />);
    expectDisplay(PATH, 'Project file is read-only. Live changes are not saved to this file.');
    expectNoProblems();
    act(() => setConnectFileStatus({ state: 'not-saved', reason: 'Disk write failed' }));
    expectDisplay(PATH, 'Project file is read-only. Live changes are not saved to this file.');
    expect(getComputedStyle(screen.getByText('Not saved: Disk write failed')).color).toBe(cssColor(ERROR));
  });

  it('keeps previous save errors, credentials and refused interfaces visible', () => {
    setConnectFileStatus({ pushMode: true, path: PATH, state: 'saved', ignoredLogins: true,
      previousSaveError: 'Previous file could not be saved', refused: [{ interfaceId: 's7-1', reason: 'Not supported' }] });
    render(<ConnectFileSection viewer={null} />);
    expectDisplay(PATH, 'Saved');
    expect(getComputedStyle(screen.getByText('Previous file could not be saved')).color).toBe(cssColor(ERROR));
    expect(screen.getByTestId('connect-file-credentials').textContent).toContain('Credentials are kept on this gateway');
    expect(screen.getByTestId('connect-file-refused').textContent).toBe('s7-1: Not supported');
  });

  it('lets long paths wrap in a narrow panel', () => {
    const path = `models/${'long-directory/'.repeat(12)}line.connect.json`;
    setConnectFileStatus({ pushMode: true, path, state: 'saved' });
    render(<div style={{ width: 240 }}><ConnectFileSection viewer={null} /></div>);
    expectDisplay(path, 'Saved');
    const value = screen.getByText(path);
    expect(getComputedStyle(value).overflowWrap).toBe('anywhere');
    expect(value.scrollWidth).toBeLessThanOrEqual(value.clientWidth + 1);
  });
});
