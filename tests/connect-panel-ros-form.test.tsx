// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/** plan-671 Phase 2b: exercise the real edit-dialog Save path and its camelCase ROS payload. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { ThemeProvider } from '@mui/material/styles';
import {
  _resetConnectStore,
  CONNECT_INTERFACE_TYPES,
  fetchInterfaceTypes,
  getAvailableInterfaceTypes,
  nextInterfaceId,
  ROS_SETTINGS_DEFAULTS,
  ROS_TOPIC_DEFAULTS,
  type ConnectInterface,
  type RosSettings,
} from '../src/core/hmi/connect-store';
import { AddInterfaceDialog, EditInterfaceDialog, interfaceEndpointLabel } from '../src/core/hmi/ConnectPanel';
import { rvDarkTheme } from '../src/core/hmi/theme';

let puts: Array<{ url: string; body: Record<string, unknown> }> = [];

function stubGateway(catalogTypes: string[] = []): void {
  puts = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    const u = String(url);
    if (init?.method === 'PUT') puts.push({ url: u, body: JSON.parse(String(init.body)) });
    const body = u.endsWith('/interface-types')
      ? { types: catalogTypes.map(type => ({ type, label: type, description: '', defaults: {} })) }
      : u.endsWith('/config/interfaces') ? [] : {};
    return new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
  }));
}

function rosIface(ros?: Partial<RosSettings>): ConnectInterface {
  return { id: 'ros-1', type: 'Ros', enabled: true, signals: [], ...(ros ? { ros } : {}) } as ConnectInterface;
}

function renderDialog(ros?: Partial<RosSettings>) {
  return render(
    <ThemeProvider theme={rvDarkTheme}>
      <EditInterfaceDialog iface={rosIface(ros)} open onClose={() => {}} />
    </ThemeProvider>,
  );
}

function change(label: string, value: string): void {
  fireEvent.change(screen.getByLabelText(label), { target: { value } });
}

function pick(label: string, option: string): void {
  fireEvent.mouseDown(screen.getByRole('combobox', { name: label }));
  fireEvent.click(within(screen.getByRole('listbox')).getByText(option));
}

async function saveRos(): Promise<RosSettings> {
  fireEvent.click(screen.getByRole('button', { name: 'Save' }));
  await waitFor(() => expect(puts).toHaveLength(1));
  expect(puts[0].url).toContain('/config/interfaces/ros-1');
  return puts[0].body.ros as RosSettings;
}

beforeEach(() => {
  _resetConnectStore();
  stubGateway();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  _resetConnectStore();
});

describe('Ros type registry', () => {
  it('registers the backend label, defaults, Beta flag and id prefix', () => {
    expect(CONNECT_INTERFACE_TYPES.find(d => d.type === 'Ros')).toMatchObject({
      label: 'ROS 2 (rosbridge)', defaults: { ros: ROS_SETTINGS_DEFAULTS }, beta: true,
    });
    expect(ROS_SETTINGS_DEFAULTS).toEqual({
      url: 'ws://localhost:9090', token: null, axisCount: 0, topics: [], services: [],
    });
    expect(ROS_TOPIC_DEFAULTS).toEqual({
      topic: '', messageType: '', mode: 'Fields', unitMode: 'Si', throttleRateMs: 0,
      queueLength: 1, publishIntervalMs: 100, publishOnChange: false, jointNames: [],
    });
    expect(nextInterfaceId('Ros')).toBe('ros-1');
    expect(getAvailableInterfaceTypes().map(d => d.type)).toContain('Ros');
  });

  it('uses the gateway catalog to decide which types are available', async () => {
    stubGateway(['S7']);
    await fetchInterfaceTypes();
    expect(getAvailableInterfaceTypes().map(d => d.type)).not.toContain('Ros');
    stubGateway(['S7', 'Ros']);
    await fetchInterfaceTypes();
    expect(getAvailableInterfaceTypes().map(d => d.type)).toContain('Ros');
  });

  it('uses the existing Beta badge in the Add dialog', () => {
    render(<ThemeProvider theme={rvDarkTheme}><AddInterfaceDialog open onClose={() => {}} /></ThemeProvider>);
    expect(screen.getByTestId('add-interface-beta-Ros').textContent).toBe('Beta');
  });

  it('shows the ROS URL in the interface card summary', () => {
    expect(interfaceEndpointLabel(rosIface({ url: 'ws://localhost:9091' }))).toBe('ws://localhost:9091');
    expect(interfaceEndpointLabel(rosIface())).toBe('');
  });
});

describe('Ros edit form', () => {
  it('renders defaults, empty tables and the address, mode and unit hints', async () => {
    renderDialog();
    expect((screen.getByLabelText('URL') as HTMLInputElement).value).toBe('ws://localhost:9090');
    expect((screen.getByLabelText('Axis count') as HTMLInputElement).value).toBe('0');
    expect(screen.getByRole('table', { name: 'Topics' })).toBeTruthy();
    expect(screen.getByRole('table', { name: 'Services' })).toBeTruthy();
    expect(screen.queryByLabelText('Topic')).toBeNull();
    expect(screen.queryByLabelText('Service')).toBeNull();
    expect(screen.getByText(/<topic>#<field path>.*\/cmd_vel#linear.x/)).toBeTruthy();
    expect(screen.getByText(/At most one JointState and one Pose/)).toBeTruthy();
    expect(screen.getByText(/Use Raw for linear JointState axes/)).toBeTruthy();
    const { token: _token, ...defaults } = ROS_SETTINGS_DEFAULTS;
    expect(await saveRos()).toEqual(defaults);
  });

  it('adds and edits topic and service rows and saves every field under ros', async () => {
    renderDialog();
    change('URL', 'wss://localhost:9091/bridge');
    change('Axis count', '3');
    fireEvent.click(screen.getByRole('button', { name: 'Add topic' }));
    expect(screen.getByRole('combobox', { name: 'Mode' }).textContent).toBe('Fields');
    expect(screen.getByRole('combobox', { name: 'Unit mode' }).textContent).toBe('Si');
    for (const [label, value] of [['Throttle (ms)', '0'], ['Queue length', '1'], ['Publish interval (ms)', '100']]) {
      expect((screen.getByLabelText(label) as HTMLInputElement).value).toBe(value);
    }
    expect((screen.getByRole('checkbox', { name: 'Publish on change' }) as HTMLInputElement).checked).toBe(false);
    expect(screen.queryByLabelText('Joint names (comma-separated)')).toBeNull();
    change('Topic', '/cmd_vel');
    change('Message type', 'geometry_msgs/msg/Twist');
    pick('Mode', 'Twist');
    pick('Unit mode', 'Raw');
    change('Throttle (ms)', '25');
    change('Queue length', '2');
    change('Publish interval (ms)', '250');
    fireEvent.click(screen.getByRole('checkbox', { name: 'Publish on change' }));
    fireEvent.click(screen.getByRole('button', { name: 'Add service' }));
    change('Service', '/robot/enable');
    change('Service type', 'std_srvs/srv/SetBool');

    expect(await saveRos()).toEqual({
      url: 'wss://localhost:9091/bridge', axisCount: 3,
      topics: [{ topic: '/cmd_vel', messageType: 'geometry_msgs/msg/Twist', mode: 'Twist', unitMode: 'Raw',
        throttleRateMs: 25, queueLength: 2, publishIntervalMs: 250, publishOnChange: true, jointNames: [] }],
      services: [{ service: '/robot/enable', serviceType: 'std_srvs/srv/SetBool' }],
    });
    expect(puts[0].body).not.toHaveProperty('topics');
    expect(puts[0].body).not.toHaveProperty('services');
  });

  it('shows joint names only in JointState mode and saves trimmed names in axis order', async () => {
    renderDialog();
    fireEvent.click(screen.getByRole('button', { name: 'Add topic' }));
    pick('Mode', 'JointState');
    const names = screen.getByLabelText('Joint names (comma-separated)');
    fireEvent.change(names, { target: { value: 'shoulder,' } });
    expect((names as HTMLInputElement).value).toBe('shoulder,');
    fireEvent.change(names, { target: { value: ' shoulder, elbow, , wrist ' } });
    fireEvent.blur(names);
    expect((names as HTMLInputElement).value).toBe('shoulder, elbow, wrist');
    pick('Mode', 'Pose');
    expect(screen.queryByLabelText('Joint names (comma-separated)')).toBeNull();
    pick('Mode', 'JointState');
    expect((screen.getByLabelText('Joint names (comma-separated)') as HTMLInputElement).value).toBe('shoulder, elbow, wrist');
    expect((await saveRos()).topics[0]).toMatchObject({ mode: 'JointState', jointNames: ['shoulder', 'elbow', 'wrist'] });
  });

  it('deletes selected rows without changing the remaining topic or service', async () => {
    renderDialog({ topics: [
      { ...ROS_TOPIC_DEFAULTS, topic: '/remove' },
      { ...ROS_TOPIC_DEFAULTS, topic: '/keep' },
    ], services: [
      { service: '/remove', serviceType: 'std_srvs/Trigger' },
      { service: '/keep', serviceType: 'std_srvs/Empty', unitMode: 'Raw' },
    ] });
    fireEvent.click(screen.getByRole('button', { name: 'Delete topic 1' }));
    fireEvent.click(screen.getByRole('button', { name: 'Delete service 1' }));
    change('Topic', '/kept');
    change('Service', '/kept');
    const ros = await saveRos();
    expect(ros.topics).toEqual([{ ...ROS_TOPIC_DEFAULTS, topic: '/kept' }]);
    expect(ros.services).toEqual([{ service: '/kept', serviceType: 'std_srvs/Empty', unitMode: 'Raw' }]);
  });

  it('adds and removes the last topic and service rows', async () => {
    renderDialog();
    fireEvent.click(screen.getByRole('button', { name: 'Add topic' }));
    fireEvent.click(screen.getByRole('button', { name: 'Add service' }));
    fireEvent.click(screen.getByRole('button', { name: 'Delete topic 1' }));
    fireEvent.click(screen.getByRole('button', { name: 'Delete service 1' }));
    expect(screen.queryByLabelText('Topic')).toBeNull();
    expect(screen.queryByLabelText('Service')).toBeNull();
    expect(await saveRos()).toMatchObject({ topics: [], services: [] });
  });

  it.each([undefined, null, 'stored-token'])('omits an untouched token (%s) so CONNECT preserves the secret', async token => {
    renderDialog({ token });
    const field = screen.getByLabelText('Token') as HTMLInputElement;
    expect(field.type).toBe('password');
    expect(field.value).toBe('');
    expect(field.placeholder).toBe('Unchanged');
    change('Axis count', '2');
    const ros = await saveRos();
    expect(ros).not.toHaveProperty('token');
    expect(ros.axisCount).toBe(2);
  });

  it('sends a replacement token only after it is edited', async () => {
    renderDialog({ token: null });
    change('Token', 'replacement-token');
    expect(screen.getByLabelText('Token').getAttribute('type')).toBe('password');
    expect((await saveRos()).token).toBe('replacement-token');
  });

  it('sends an explicit empty string after editing and clearing the token to delete it', async () => {
    renderDialog({ token: null });
    change('Token', 'temporary-token');
    change('Token', '');
    expect((await saveRos()).token).toBe('');
  });
});
