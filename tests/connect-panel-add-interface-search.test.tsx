// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import React, { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { ThemeProvider } from '@mui/material/styles';
import { AddInterfaceDialog } from '../src/core/hmi/ConnectPanel';
import { AddInterfaceList } from '../src/core/hmi/AddInterfaceList';
import { readRecentKeys } from '../src/core/hmi/add-interface-catalog';
import {
  _resetConnectStore, fetchInterfaceTypes, getAvailableInterfaceTypes,
  MODEL_MANAGED_INTERFACE_HINT, type ConnectInterfaceTypeDef,
} from '../src/core/hmi/connect-store';
import { _resetConnectFileSync } from '../src/core/hmi/connect-file-sync';
import { setOpenDocumentBase } from '../src/core/editor/active-asset-store';
import { commandRegistry } from '../src/core/hmi/rv-command-registry';
import { rvDarkTheme } from '../src/core/hmi/theme';

const catalog: ConnectInterfaceTypeDef[] = [
  {
    type: 'S7', label: 'Siemens S7', description: 'S7 TCP/IP controllers', defaults: {},
    group: 'PLCs', keywords: ['siemens', 'tia', 'plc'], docSlug: 'siemens-s7',
  },
  {
    type: 'PlcSimAdvanced', label: 'PLCSIM Advanced', description: 'Virtual S7 controller', defaults: {},
    group: 'PLCs', keywords: ['siemens', 'plcsim', 'simulation'], docSlug: 'plcsim-advanced', beta: true,
  },
  {
    type: 'MQTT', label: 'MQTT Broker', description: 'Publish and subscribe', defaults: {},
    group: 'Fieldbus & IT', keywords: ['mqtt', 'broker'], docSlug: 'mqtt',
  },
  {
    type: 'Udp', label: 'UDP', description: 'Datagram I/O', defaults: {},
    group: 'Fieldbus & IT', keywords: ['udp'], docSlug: 'udp',
  },
  {
    type: 'Udp', preset: 'SEW-UDP', label: 'SEW MOVI-C (UDP)', description: 'SEW drive preset', defaults: {},
    group: 'Fieldbus & IT', keywords: ['sew', 'udp'], docSlug: 'udp',
  },
  {
    type: 'Kuka', label: 'KUKA OfficeLite', description: 'Virtual robot controller', defaults: {},
    group: 'Robotics', keywords: ['kuka', 'robot'], docSlug: 'kuka-officelite',
  },
  {
    type: 'Ros', label: 'ROS 2', description: 'Robot topics', defaults: {},
    group: 'Robotics', keywords: ['ros', 'robot'], docSlug: 'ros2', beta: true,
  },
  {
    type: 'Staubli', label: 'Staubli', description: 'Read-only SOAP I/O', defaults: {},
    group: 'Robotics', keywords: ['staubli', 'robot'], docSlug: 'staubli', beta: true,
  },
  {
    type: 'FMI', label: 'FMU (FMI 2.0 Co-Simulation)', description: 'Run a trusted FMU', defaults: {},
    group: 'Tracking & simulation', keywords: ['fmi', 'simulation'],
  },
  {
    type: 'DTrack', label: 'ART DTrack', description: 'Optical tracking', defaults: {},
    group: 'Tracking & simulation', keywords: ['tracking'], docSlug: 'dtrack',
  },
];

let posts: Record<string, unknown>[];
let catalogStatus: number;
let createStatus: number;
let servedCatalog: ConnectInterfaceTypeDef[];

function installGateway() {
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), {
      status, headers: { 'Content-Type': 'application/json' },
    });
    if (url.endsWith('/interface-types')) return json({ types: servedCatalog }, catalogStatus);
    if (url.endsWith('/health')) return json({ status: 'ok' });
    if (url.endsWith('/status')) return json({ interfaces: [] });
    if (url.endsWith('/config')) return json({ interfaces: [], mirrors: [], mappings: [], webDocument: null });
    if (url.endsWith('/config/mirrors') || url.endsWith('/config/mappings')) return json([]);
    if (url.endsWith('/config/interfaces')) {
      if ((init?.method ?? 'GET').toUpperCase() === 'POST') {
        const body = JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as Record<string, unknown>;
        posts.push(body);
        return createStatus === 200
          ? json({ ...body, signals: [] })
          : json({ error: 'Creation refused' }, createStatus);
      }
      return json([]);
    }
    return json({});
  }));
}

function renderDialog() {
  const onCreated = vi.fn();
  const onClose = vi.fn();
  function Host() {
    const [open, setOpen] = useState(true);
    return <ThemeProvider theme={rvDarkTheme}>
      <button onClick={() => setOpen(true)}>Open add interface</button>
      <AddInterfaceDialog open={open} onClose={() => { onClose(); setOpen(false); }} onCreated={onCreated} />
    </ThemeProvider>;
  }
  render(<Host />);
  return { onCreated, onClose };
}

function search(): HTMLInputElement {
  return screen.getByTestId('add-interface-search') as HTMLInputElement;
}

function filter(query: string) {
  fireEvent.change(search(), { target: { value: query } });
}

function press(key: string) {
  fireEvent.keyDown(search(), { key });
}

function activeId() {
  return search().getAttribute('aria-activedescendant');
}

async function reopen() {
  // The closing MUI transition keeps the host aria-hidden until it exits.
  const openButton = await screen.findByRole('button', { name: 'Open add interface' });
  await act(async () => { openButton.click(); });
  await waitFor(() => expect(screen.getByTestId('add-interface-search')).toBeTruthy());
}

beforeEach(async () => {
  commandRegistry.attachViewer({ modes: { activeMode: '' } } as unknown as import('../src/core/rv-viewer').RVViewer);
  setOpenDocumentBase(null);
  _resetConnectFileSync();
  _resetConnectStore();
  localStorage.clear();
  posts = [];
  catalogStatus = 200;
  createStatus = 200;
  servedCatalog = catalog;
  installGateway();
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

describe('Add interface search and groups', () => {
  it('focuses the combobox and shows the gateway groups in catalog order', async () => {
    renderDialog();
    await waitFor(() => expect(document.activeElement).toBe(search()));
    expect(search().getAttribute('role')).toBe('combobox');
    expect(search().getAttribute('aria-controls')).toBe(screen.getByRole('listbox').id);
    expect(screen.getByRole('dialog').classList.contains('MuiDialog-paperWidthSm')).toBe(true);
    const headings = screen.getAllByTestId(/^add-interface-group-/);
    expect(headings.map(heading => heading.textContent)).toEqual([
      'PLCs', 'Fieldbus & IT', 'Robotics', 'Tracking & simulation',
    ]);
    expect(screen.queryByTestId('add-interface-group-recent')).toBeNull();
    expect(screen.getByTestId('add-interface-row-Udp')).toBeTruthy();
    expect(screen.getByTestId('add-interface-row-Udp:SEW-UDP')).toBeTruthy();
  });

  it('filters siemens and robot immediately and selects the first matching option', () => {
    renderDialog();
    filter('SIEMENS');
    expect(screen.getAllByRole('option').map(row => row.dataset.testid)).toEqual([
      'add-interface-row-S7', 'add-interface-row-PlcSimAdvanced',
    ]);
    expect(activeId()).toBe('add-interface-opt-plcs-S7');
    expect(screen.getByTestId('add-interface-row-S7').getAttribute('aria-selected')).toBe('true');
    expect(screen.queryByTestId('add-interface-group-robotics')).toBeNull();
    filter('robot');
    expect(screen.getAllByRole('option').map(row => row.dataset.testid)).toEqual([
      'add-interface-row-Kuka', 'add-interface-row-Ros', 'add-interface-row-Staubli',
    ]);
    expect(activeId()).toBe('add-interface-opt-robotics-Kuka');
    filter('siemens simulation');
    expect(screen.getAllByRole('option')).toHaveLength(1);
    expect(activeId()).toBe('add-interface-opt-plcs-PlcSimAdvanced');
  });

  it('reports no matches and ignores navigation and Enter on an empty result', () => {
    renderDialog();
    filter('no-such-protocol');
    expect(screen.getByTestId('add-interface-empty').textContent).toBe('No interface matches');
    expect(screen.queryAllByRole('option')).toHaveLength(0);
    press('ArrowDown');
    press('ArrowUp');
    press('Enter');
    expect(activeId()).toBeNull();
    expect(screen.queryByTestId('add-interface-allow-writes')).toBeNull();
    expect(posts).toEqual([]);
  });

  it('resets the search on Cancel and the next opening, and Escape closes the dialog', async () => {
    const { onClose } = renderDialog();
    filter('robot');
    await act(async () => { screen.getByRole('button', { name: 'Cancel' }).click(); });
    expect(onClose).toHaveBeenCalledTimes(1);
    await reopen();
    expect(search().value).toBe('');
    expect(screen.getByTestId('add-interface-group-plcs')).toBeTruthy();
    await act(async () => { press('Escape'); });
    expect(onClose).toHaveBeenCalledTimes(2);
  });

  it('uses Other and name-only search when an older gateway omits metadata', async () => {
    servedCatalog = catalog.map(({ group, keywords, docSlug, ...def }) => def);
    await fetchInterfaceTypes();
    renderDialog();
    expect(screen.getAllByTestId(/^add-interface-group-/).map(heading => heading.textContent)).toEqual(['Other']);
    expect(screen.queryAllByTestId(/^add-interface-doc-/)).toHaveLength(0);
    filter('siemens');
    expect(screen.getAllByRole('option').map(row => row.dataset.testid)).toEqual(['add-interface-row-S7']);
    // "robot" occurs in descriptions, but never in the old catalog's names.
    filter('robot');
    expect(screen.getByTestId('add-interface-empty')).toBeTruthy();
    filter('plcsim');
    expect(activeId()).toBe('add-interface-opt-other-PlcSimAdvanced');
  });

  it('uses the grouped static fallback, keywords and documentation when /interface-types returns 404', async () => {
    catalogStatus = 404;
    await fetchInterfaceTypes();
    renderDialog();
    expect(screen.getAllByTestId(/^add-interface-group-/).map(heading => heading.textContent)).toEqual([
      'PLCs', 'Fieldbus & IT', 'Robotics', 'Tracking & simulation',
    ]);
    filter('siemens');
    expect(screen.getByTestId('add-interface-row-S7')).toBeTruthy();
    expect(screen.getByTestId('add-interface-row-PlcSimAdvanced')).toBeTruthy();
    expect(screen.getByTestId('add-interface-doc-S7').getAttribute('href')).toContain('/siemens-s7/');
    filter('robot');
    expect(screen.getByTestId('add-interface-row-Kuka')).toBeTruthy();
    expect(screen.getByTestId('add-interface-row-Ros')).toBeTruthy();
  });
});

describe('Recently used interface types', () => {
  it('records a Beta type only after successful Create, with unique regular and Recent row/badge/doc IDs', async () => {
    const { onCreated } = renderDialog();
    filter('plcsim');
    await act(async () => { press('Enter'); });
    expect(screen.getByTestId('add-interface-allow-writes')).toBeTruthy();
    expect(posts).toEqual([]);
    expect(readRecentKeys()).toEqual([]);
    await act(async () => { screen.getByRole('button', { name: 'Create' }).click(); });
    await waitFor(() => expect(onCreated).toHaveBeenCalledTimes(1));
    expect(posts[0]).toMatchObject({ type: 'PlcSimAdvanced', allowWebToPlc: true });
    expect(readRecentKeys()).toEqual(['PlcSimAdvanced']);
    await reopen();
    expect(search().value).toBe('');
    expect(screen.getAllByTestId(/^add-interface-group-/)[0].textContent).toBe('Recently used');
    for (const part of ['row', 'beta', 'doc']) {
      expect(screen.getAllByTestId(`add-interface-${part}-PlcSimAdvanced`)).toHaveLength(1);
      expect(screen.getAllByTestId(`add-interface-recent-${part}-PlcSimAdvanced`)).toHaveLength(1);
    }
    const recent = screen.getByTestId('add-interface-recent-row-PlcSimAdvanced');
    const regular = screen.getByTestId('add-interface-row-PlcSimAdvanced');
    expect(recent.id).toBe('add-interface-opt-recent-PlcSimAdvanced');
    expect(regular.id).toBe('add-interface-opt-plcs-PlcSimAdvanced');
    const ids = screen.getAllByRole('option').map(row => row.id);
    expect(new Set(ids).size).toBe(ids.length);
    const testIds = Array.from(screen.getByRole('listbox').querySelectorAll('[data-testid]'))
      .map(element => element.getAttribute('data-testid') ?? '')
      .filter(id => id.startsWith('add-interface-'));
    expect(testIds.filter((id, i) => testIds.indexOf(id) !== i)).toEqual([]);
    filter('plcsim');
    expect(screen.queryByTestId('add-interface-group-recent')).toBeNull();
    expect(screen.getAllByRole('option')).toHaveLength(1);
  });

  it('reads Recent on every opening and retains section identity during keyboard navigation', async () => {
    renderDialog();
    await act(async () => { screen.getByRole('button', { name: 'Cancel' }).click(); });
    localStorage.setItem('rv-connect-recent-interface-types', JSON.stringify(['PlcSimAdvanced']));
    await reopen();
    press('ArrowDown');
    expect(activeId()).toBe('add-interface-opt-recent-PlcSimAdvanced');
    press('ArrowDown');
    expect(activeId()).toBe('add-interface-opt-plcs-S7');
    press('ArrowDown');
    expect(activeId()).toBe('add-interface-opt-plcs-PlcSimAdvanced');
    expect(screen.getByTestId('add-interface-recent-row-PlcSimAdvanced').getAttribute('aria-selected')).toBe('false');
    expect(screen.getByTestId('add-interface-row-PlcSimAdvanced').getAttribute('aria-selected')).toBe('true');
  });

  it('does not record a picked type after Back or a failed Create', async () => {
    createStatus = 500;
    const { onCreated } = renderDialog();
    await act(async () => { screen.getByTestId('add-interface-row-S7').click(); });
    expect(readRecentKeys()).toEqual([]);
    await act(async () => { screen.getByRole('button', { name: 'Back' }).click(); });
    expect(readRecentKeys()).toEqual([]);
    expect(screen.queryByTestId('add-interface-group-recent')).toBeNull();
    await act(async () => { screen.getByTestId('add-interface-row-S7').click(); });
    await act(async () => { screen.getByRole('button', { name: 'Create' }).click(); });
    await waitFor(() => expect(posts).toHaveLength(1));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Create' }).hasAttribute('disabled')).toBe(false));
    expect(onCreated).not.toHaveBeenCalled();
    expect(readRecentKeys()).toEqual([]);
  });
});

describe('Interface catalog keyboard and documentation', () => {
  it('navigates across groups with focus in search, scrolls the active option and enters the write step', async () => {
    const scroll = vi.spyOn(Element.prototype, 'scrollIntoView').mockImplementation(() => {});
    renderDialog();
    await waitFor(() => expect(document.activeElement).toBe(search()));
    expect(activeId()).toBeNull();
    press('ArrowDown');
    expect(activeId()).toBe('add-interface-opt-plcs-S7');
    press('ArrowDown');
    expect(activeId()).toBe('add-interface-opt-plcs-PlcSimAdvanced');
    press('ArrowDown');
    expect(activeId()).toBe('add-interface-opt-fieldbus-it-MQTT');
    expect(document.activeElement).toBe(search());
    expect(screen.getAllByRole('option').filter(row => row.getAttribute('aria-selected') === 'true'))
      .toEqual([screen.getByTestId('add-interface-row-MQTT')]);
    expect(scroll).toHaveBeenLastCalledWith({ block: 'nearest' });
    expect(scroll.mock.contexts[scroll.mock.contexts.length - 1]).toBe(screen.getByTestId('add-interface-row-MQTT'));
    await act(async () => { press('Enter'); });
    expect(screen.getByText('Add MQTT Broker')).toBeTruthy();
    expect(screen.getByTestId('add-interface-allow-writes')).toBeTruthy();
    expect(posts).toEqual([]);
  });

  it('skips FMI in both directions, wraps and refuses Enter or click on a managed-only result', () => {
    renderDialog();
    const managed = screen.getByTestId('add-interface-row-FMI');
    expect(managed.getAttribute('aria-disabled')).toBe('true');
    expect(managed.textContent).toContain(MODEL_MANAGED_INTERFACE_HINT);
    press('ArrowUp');
    expect(activeId()).toBe('add-interface-opt-tracking-simulation-DTrack');
    press('ArrowUp');
    expect(activeId()).toBe('add-interface-opt-robotics-Staubli');
    press('ArrowDown');
    expect(activeId()).toBe('add-interface-opt-tracking-simulation-DTrack');
    press('ArrowDown');
    expect(activeId()).toBe('add-interface-opt-plcs-S7');
    filter('fmi');
    expect(screen.getAllByRole('option')).toHaveLength(1);
    expect(activeId()).toBeNull();
    press('ArrowDown');
    press('ArrowUp');
    press('Enter');
    fireEvent.click(screen.getByTestId('add-interface-row-FMI'));
    expect(screen.queryByTestId('add-interface-allow-writes')).toBeNull();
    expect(posts).toEqual([]);
  });

  it('renders documentation as a sibling link, reachable by Tab without picking an option', async () => {
    const { onClose } = renderDialog();
    const option = screen.getByTestId('add-interface-row-S7');
    const doc = screen.getByTestId('add-interface-doc-S7');
    expect(option.tagName).toBe('DIV');
    expect(option.parentElement?.getAttribute('role')).toBe('presentation');
    expect(doc.tagName).toBe('A');
    expect(doc.parentElement).toBe(option.parentElement);
    expect(doc.getAttribute('href')).toBe('https://realvirtual.io/doc/web/connect/interfaces/protocols/siemens-s7/');
    expect(doc.getAttribute('target')).toBe('_blank');
    expect(doc.getAttribute('rel')).toBe('noopener noreferrer');
    expect(doc.getAttribute('aria-label')).toBe('Documentation for Siemens S7');
    expect(screen.queryByTestId('add-interface-doc-FMI')).toBeNull();
    for (const row of screen.getAllByRole('option')) {
      expect(row.querySelector('button, a, [role="button"]')).toBeNull();
      expect(row.tabIndex).toBe(-1);
    }
    await waitFor(() => expect(document.activeElement).toBe(search()));
    await act(async () => { await userEvent.keyboard('{Tab}'); });
    expect(document.activeElement).toBe(doc);
    // Prevent the real new tab, keeping the click's propagation intact.
    doc.addEventListener('click', event => event.preventDefault(), { once: true });
    await act(async () => { doc.click(); });
    expect(screen.getByTestId('add-interface-search')).toBeTruthy();
    expect(screen.queryByTestId('add-interface-allow-writes')).toBeNull();
    expect(onClose).not.toHaveBeenCalled();
    expect(posts).toEqual([]);
  });

  it('disables click and keyboard picking while creation is pending and displays the supplied error', () => {
    const onPick = vi.fn();
    render(<ThemeProvider theme={rvDarkTheme}>
      <AddInterfaceList defs={getAvailableInterfaceTypes()} recentKeys={[]} creatingType="S7" error="Creation failed" onPick={onPick} />
    </ThemeProvider>);
    filter('siemens');
    press('ArrowDown');
    press('Enter');
    fireEvent.click(screen.getByTestId('add-interface-row-S7'));
    expect(onPick).not.toHaveBeenCalled();
    expect(screen.getByRole('alert').textContent).toBe('Creation failed');
    expect(screen.getByRole('listbox').getAttribute('aria-busy')).toBe('true');
  });
});
