// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-562 §9.9 — the Add-Interface dialog asks for the write permission.
 *
 * CONNECT's own default stays `false` for the API and for config files: a live
 * machine is never written to because somebody forgot a flag. But the one moment
 * a human DECIDES what a new PLC link may do is the moment he creates it, so the
 * dialog asks there, with "yes" preselected — virtual commissioning is what
 * nearly every new interface is for, and a viewer that cannot write is the exact
 * failure this plan exists to remove.
 *
 * Pinned: picking a type no longer creates anything on its own, the question step
 * appears with the checkbox on and the live-machine hint beside it, and the
 * answer reaches the POST body as `allowWebToPlc` either way.
 */

import React from 'react';
import { getProjectStore, type ProjectSnapshot } from '../src/core/project/project-store';
import type { ProjectBackend } from '../src/core/project/backends/project-backend';
import type { RvProject } from '../src/core/project/rv-project-types';
import { documentBase, setOpenDocumentBase } from '../src/core/editor/active-asset-store';
import { configureDocumentLease, setConnectLeaseTransport, transitionConnectDocument } from '../src/core/hmi/connect-document-lease';
import { _resetConnectFileSync } from '../src/core/hmi/connect-file-sync';
import { connectToServer } from '../src/core/hmi/connect-store';
import { commandRegistry } from '../src/core/hmi/rv-command-registry';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { ThemeProvider } from '@mui/material/styles';
import {
  fetchInterfaceTypes,
  _resetConnectStore,
} from '../src/core/hmi/connect-store';
import { RVViewerProvider } from '../src/hooks/use-viewer';
import { LeftPanelManager } from '../src/core/hmi/left-panel-manager';
import { AddInterfaceDialog, ConnectPanel } from '../src/core/hmi/ConnectPanel';
import { rvDarkTheme } from '../src/core/hmi/theme';

const manualSchema = {
  supportsDiscovery: true, supportsManualAdd: true, addressValidatable: false,
  directionFromAddress: false, addressLabel: 'Address', addressHint: '',
  addressExamples: ['%I0.0'], dataTypes: ['Bool'],
};

interface Posted { url: string; body: Record<string, unknown> }

let posts: Posted[] = [];
let listedInterfaces: import('../src/core/hmi/connect-store').ConnectInterface[] = [];
let webDocument: { projectId: string; documentId: string } | null = null;

function installCatalog(): void {
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    const json = (body: unknown) =>
      new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
    if (url.endsWith('/health')) return json({ status: 'ok' });
    if (url.endsWith('/status')) return json({ interfaces: [] });
    if (url.endsWith('/config')) return new Response(JSON.stringify({ interfaces: listedInterfaces, mirrors: [], mappings: [], webDocument }), { headers: { 'Content-Type': 'application/json', 'X-Config-Instance': 'test', 'X-Config-Revision': '1' } });
    // Lease activation reloads the separate bridge endpoints too; both return lists.
    if (url.endsWith('/config/mirrors') || url.endsWith('/config/mappings')) return json([]);
    if (url.endsWith('/interface-types')) {
      return json({ types: [{
        type: 'PlcSimAdvanced',
        label: 'Siemens PLCSIM Advanced',
        description: 'Virtual S7 controller',
        defaults: { updateCycleMs: 10 },
        signals: manualSchema,
      }, { type: 'Staubli', label: 'Staubli', description: 'Read-only SOAP I/O', defaults: {}, signals: manualSchema, beta: true },
      { type: 'MQTT', label: 'Ignition Sparkplug B (MQTT)', description: 'Read Sparkplug B edge nodes', preset: 'SparkplugB',
        defaults: { brokerUrl: 'mqtt://localhost:1883' }, signals: manualSchema, beta: true }] });
    }
    if (url.endsWith('/config/interfaces') && (init?.method ?? 'GET') === 'GET') return json(listedInterfaces);
    if (url.endsWith('/config/interfaces') && (init?.method ?? 'GET').toUpperCase() === 'POST') {
      const body = JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as Record<string, unknown>;
      posts.push({ url, body });
      return json({ ...body, signals: [] });
    }
    return json({});
  }));
}

function renderDialog() {
  const onCreated = vi.fn();
  render(
    <ThemeProvider theme={rvDarkTheme}>
      <AddInterfaceDialog open onClose={() => {}} onCreated={onCreated} />
    </ThemeProvider>,
  );
  return onCreated;
}

async function pickType(): Promise<void> {
  await act(async () => { screen.getByTestId('add-interface-row-PlcSimAdvanced').click(); });
}

/** The checkbox input of the write-permission question. */
function allowCheckbox(): HTMLInputElement {
  return screen.getByTestId('add-interface-allow-writes').querySelector('input') as HTMLInputElement;
}

beforeEach(async () => {
  vi.stubGlobal('__RV_RELEASED_GATES__', ['connect.mqttSparkplugB']);
  commandRegistry.attachViewer({ modes: { activeMode: '' } } as unknown as import('../src/core/rv-viewer').RVViewer);
  posts = [];
  webDocument = null;
  listedInterfaces = [];
  setOpenDocumentBase(null);
  _resetConnectFileSync();
  localStorage.clear();
  _resetConnectStore();
  installCatalog();
  await fetchInterfaceTypes();
});

afterEach(() => {
  cleanup();
  _resetConnectFileSync();
  setOpenDocumentBase(null);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  _resetConnectStore();
  localStorage.clear();
});

describe('AddInterfaceDialog — write permission question (plan-562 §9.9)', () => {
  it('Staubli offers no write permission and creates a read-only interface', async () => {
    const onCreated = renderDialog();
    await act(async () => { screen.getByTestId('add-interface-row-Staubli').click(); });
    expect(screen.getByText('Staubli I/O is read-only.')).toBeTruthy();
    expect(screen.queryByTestId('add-interface-allow-writes')).toBeNull();
    expect(screen.queryByText('Allow realvirtual to write inputs to the PLC?')).toBeNull();
    await act(async () => { screen.getByRole('button', { name: 'Create' }).click(); });
    await waitFor(() => expect(posts).toHaveLength(1));
    expect(posts[0].body).toMatchObject({ type: 'Staubli', allowWebToPlc: false });
    await waitFor(() => expect(onCreated).toHaveBeenCalledTimes(1));
  });

  it('Sparkplug B (read-only) offers no write permission and creates the interface with allowWebToPlc: false', async () => {
    // Ignition rig 2026-12-03: the dialog preselected "Allow realvirtual to write inputs to the PLC?" for Sparkplug B.
    const onCreated = renderDialog();
    await act(async () => { screen.getByTestId('add-interface-row-MQTT:SparkplugB').click(); });
    expect(screen.getByTestId('add-interface-read-only').textContent).toMatch(/Sparkplug B is read-only/);
    expect(screen.queryByTestId('add-interface-allow-writes')).toBeNull();
    await act(async () => { screen.getByRole('button', { name: 'Add and browse' }).click(); });
    await waitFor(() => expect(posts).toHaveLength(1));
    expect(posts[0].body).toMatchObject({ type: 'MQTT', preset: 'SparkplugB', enabled: true, allowWebToPlc: false, brokerUrl: 'mqtt://localhost:1883' });
    await waitFor(() => expect(onCreated).toHaveBeenCalledTimes(1));
  });

  it('shows the Beta badge only on types the gateway catalog marks as beta', () => {
    renderDialog();
    expect(screen.getByTestId('add-interface-beta-Staubli').textContent).toBe('Beta');
    expect(screen.queryByTestId('add-interface-beta-PlcSimAdvanced')).toBeNull();
  });

  it('asks after the type pick instead of creating the interface right away', async () => {
    renderDialog();
    await pickType();

    expect(screen.getByText('Allow realvirtual to write inputs to the PLC?')).toBeTruthy();
    expect(screen.getByText(
      'Leave on for virtual commissioning. Turn off if the target is a live machine.',
    )).toBeTruthy();
    // Preselected — and nothing has been created yet.
    expect(allowCheckbox().checked).toBe(true);
    expect(posts).toEqual([]);
  });

  it('posts allowWebToPlc: true with the checkbox left on', async () => {
    const onCreated = renderDialog();
    await pickType();
    await act(async () => { screen.getByRole('button', { name: 'Create' }).click(); });

    await waitFor(() => expect(posts).toHaveLength(1));
    expect(posts[0].body.allowWebToPlc).toBe(true);
    expect(posts[0].body.type).toBe('PlcSimAdvanced');
    // The type defaults still ride along (nothing was replaced by the question).
    expect(posts[0].body.updateCycleMs).toBe(10);
    await waitFor(() => expect(onCreated).toHaveBeenCalledTimes(1));
  });

  it('posts allowWebToPlc: false when the user turns it off for a live machine', async () => {
    renderDialog();
    await pickType();
    await act(async () => { allowCheckbox().click(); });
    expect(allowCheckbox().checked).toBe(false);
    await act(async () => { screen.getByRole('button', { name: 'Create' }).click(); });

    await waitFor(() => expect(posts).toHaveLength(1));
    expect(posts[0].body.allowWebToPlc).toBe(false);
  });

  it('Back returns to the type list and leaves the answer at its default', async () => {
    renderDialog();
    await pickType();
    await act(async () => { allowCheckbox().click(); });
    await act(async () => { screen.getByRole('button', { name: 'Back' }).click(); });

    expect(screen.getByTestId('add-interface-row-PlcSimAdvanced')).toBeTruthy();
    await pickType();
    expect(allowCheckbox().checked).toBe(true);
    expect(posts).toEqual([]);
  });
});


async function managedProject(readOnly = false) {
  await connectToServer();
  let project = { id: 'p', name: 'Project', documents: [{ id: 'd', name: 'Line', path: 'models/Line.glb' }] } as RvProject;
  const files = new Map<string, Uint8Array>();
  const backend = { id: 'mem', kind: 'folder', writable: !readOnly,
    async writeDocument(path: string, bytes: Uint8Array) { files.set(path, bytes); return { revision: 'r1' }; },
    async readDocument(path: string) { return files.has(path) ? { bytes: files.get(path), revision: 'r1' } : null; },
  } as unknown as ProjectBackend;
  const store = getProjectStore();
  vi.spyOn(store, 'getBackend').mockReturnValue(backend);
  vi.spyOn(store, 'getSnapshot').mockImplementation(() => ({ project, documents: project.documents, writable: !readOnly } as ProjectSnapshot));
  vi.spyOn(store, 'applyManifestDelta').mockImplementation(async apply => { project = apply(project); return project; });
  setOpenDocumentBase(documentBase('d', 'Line', 'models/Line.glb'));
  configureDocumentLease(true);
  setConnectLeaseTransport(async () => ({ type: 'lease_result', requestId: 'r', ok: true, leaseId: 'L', webDocument }));
  await transitionConnectDocument({ projectId: 'p', documentId: 'd' });
  return { files, project: () => project };
}

describe('first interface destination', () => {
  async function ask(title = "Save this model's CONNECT configuration in the project?") {
    renderDialog(); await pickType();
    await act(async () => { screen.getByRole('button', { name: 'Create' }).click(); });
    await waitFor(() => expect(screen.getByText(title)).toBeTruthy());
    expect(posts).toEqual([]);
  }
  it('does nothing until Save in project, then creates and binds the file', async () => {
    const project = await managedProject(); await ask();
    expect(project.files.size).toBe(0);
    await act(async () => { screen.getByRole('button', { name: 'Save in project' }).click(); });
    await waitFor(() => expect(posts).toHaveLength(1));
    expect(project.project().documents![0].connectRef).toBe('models/Line.connect.json');
  });
  it('Keep only on CONNECT creates no project file or binding', async () => {
    const project = await managedProject(); await ask();
    await act(async () => { screen.getByRole('button', { name: 'Keep only on CONNECT' }).click(); });
    await waitFor(() => expect(posts).toHaveLength(1));
    expect(project.files.size).toBe(0);
    expect(project.project().documents![0].connectRef).toBeUndefined();
  });
  it('Cancel changes nothing', async () => {
    const project = await managedProject(); await ask();
    await act(async () => { screen.getByRole('button', { name: 'Cancel' }).click(); });
    expect(posts).toEqual([]); expect(project.files.size).toBe(0);
  });
  it('offers only Keep on CONNECT in read-only projects and says why', async () => {
    await managedProject(true); await ask('Where should this CONNECT configuration be kept?');
    expect(screen.queryByRole('button', { name: 'Save in project' })).toBeNull();
    expect(screen.getByText(/read-only project/)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Keep on CONNECT' })).toBeTruthy();
  });
  it('asks again before replacing another model gateway-only configuration', async () => {
    webDocument = { projectId: 'other', documentId: 'Other model' };
    await managedProject(); await ask();
    await act(async () => { screen.getByRole('button', { name: 'Keep only on CONNECT' }).click(); });
    await waitFor(() => expect(screen.getByText('This replaces the configuration stored on CONNECT for Other model.')).toBeTruthy());
    expect(posts).toEqual([]);
    await act(async () => { screen.getByRole('button', { name: 'Replace' }).click(); });
    await waitFor(() => expect(posts).toHaveLength(1));
  });
});


describe('CONNECT configuration origin in the panel', () => {
  async function panel() {
    const lpm = new LeftPanelManager();
    const viewer = { leftPanelManager: lpm, signalStore: null, registry: null, loadTrust: { trusted: true },
      lastLoadResult: null, getPlugin: () => undefined } as unknown as import('../src/core/rv-viewer').RVViewer;
    render(<ThemeProvider theme={rvDarkTheme}><RVViewerProvider value={viewer}><ConnectPanel /></RVViewerProvider></ThemeProvider>);
    await act(async () => { lpm.open('connect', 360); });
  }
  it('an unbound model shows no interfaces from the preceding WEB model', async () => {
    listedInterfaces = [{ id: 'previous-model-interface', type: 'MQTT', enabled: true, signals: [] }];
    webDocument = { projectId: 'p', documentId: 'previous' };
    await managedProject(); await panel();
    await waitFor(() => expect(screen.getByText('No CONNECT configuration is active for this model.')).toBeTruthy());
    expect(screen.getByText('No interfaces configured.')).toBeTruthy();
    const add = screen.getByRole('button', { name: 'Add interface' });
    expect(add.hasAttribute('data-rv-add-action')).toBe(true);
    expect(add).toBe(screen.getByTestId('connect-add-interface'));
    expect(add.classList.contains('MuiButton-contained')).toBe(true);
    const row = add.closest<HTMLElement>('.rv-add-action-row')!;
    expect(row.parentElement!.classList.contains('rv-scroll')).toBe(true);
    expect(row.parentElement!.lastElementChild).toBe(row);
    expect(screen.getByText('Interfaces (0)').parentElement!.contains(add)).toBe(false);
    expect(screen.queryByText('previous-model-interface')).toBeNull();
  });
  it('offers Save in project for a gateway-only configuration only when the project is writable', async () => {
    listedInterfaces = [{ id: 'gw-interface', type: 'MQTT', enabled: true, signals: [] }];
    webDocument = { projectId: 'p', documentId: 'd' };
    await managedProject(); await panel();
    await waitFor(() => expect(screen.getByRole('button', { name: /Save in project/ })).toBeTruthy());
  });
  it('does not offer Save in project for a gateway-only configuration in a read-only project', async () => {
    listedInterfaces = [{ id: 'gw-interface', type: 'MQTT', enabled: true, signals: [] }];
    webDocument = { projectId: 'p', documentId: 'd' };
    await managedProject(true); await panel();
    await waitFor(() => expect(screen.getByTestId('connect-file-section')).toBeTruthy());
    expect(screen.queryByRole('button', { name: /Save in project/ })).toBeNull();
  });
  it('labels a non-empty host set as a gateway configuration outside the project', async () => {
    listedInterfaces = [{ id: 'host-interface', type: 'MQTT', enabled: true, signals: [] }];
    await managedProject(); await panel();
    await waitFor(() => expect(screen.getByText('Not from this project.')).toBeTruthy());
    expect(screen.getByText('CONNECT gateway')).toBeTruthy();
    expect(screen.getByText('host-interface')).toBeTruthy();
    const configuration = screen.getByTestId('connect-file-section');
    const gateway = screen.getByText('Gateway connected');
    const interfaces = screen.getByText('Interfaces (1)');
    expect(configuration.compareDocumentPosition(gateway) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(gateway.compareDocumentPosition(interfaces) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });
});
