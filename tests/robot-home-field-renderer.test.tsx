// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { Object3D } from 'three';
import type { RVViewer } from '../src/core/rv-viewer';
import { RobotHomeJointsField } from '../src/core/hmi/rv-robot-home-field-renderer';
import { robotHomeJointsDescriptor } from '../src/core/hmi/robot-home-command';
import { commandRegistry } from '../src/core/hmi/rv-command-registry';
import { setActiveEditTarget, type EditTarget } from '../src/core/hmi/rv-edit-target';
import { setViewLockPolicy } from '../src/core/rv-view-lock-policy';
import { fieldRendererRegistry } from '../src/core/hmi/rv-field-renderer-registry';
import '../src/core/hmi/rv-ik-path-field-renderer';

const mocks = vi.hoisted(() => ({ ensure: vi.fn() }));
vi.mock('../src/plugins/mcp-bridge/rv-mcp-robot-tools', () => ({ ensureIkCommandsRegistered: mocks.ensure }));
const COMMAND = 'ik.robot.setHomeJoints';
let unregister: () => void;
let unlock: (() => void) | undefined;
beforeEach(() => {
  setActiveEditTarget({ available: true, persistsTo: 'scene' } as EditTarget);
  unregister = commandRegistry.register(robotHomeJointsDescriptor());
  vi.spyOn(commandRegistry, 'enabled').mockReturnValue(true);
  mocks.ensure.mockClear();
});
afterEach(() => { cleanup(); unlock?.(); unlock = undefined; unregister(); setActiveEditTarget(null); vi.restoreAllMocks(); });

function setup(value: unknown, onEdit = vi.fn()) {
  const node = new Object3D();
  const robot = { node, getAxisDrives: () => [{ isRotary: true }, { isRotary: false }] };
  const viewer = { registry: { getNode: () => node, getAll: () => [{ instance: robot }], getPathForNode: () => 'Cell/Robot' } } as unknown as RVViewer;
  render(<RobotHomeJointsField value={value} nodePath="Cell/Robot" fieldName="HomeJoints" componentType="RobotIK"
    viewer={viewer} signalStore={null} onEdit={onEdit} />);
  return { viewer, onEdit };
}

describe('robot home value renderer', () => {
  it('uses a registered value editor and shows Not set without inventing joint values', () => {
    expect(fieldRendererRegistry.getRenderer('RobotIK', 'HomeJoints')).toBeTruthy();
    expect(fieldRendererRegistry.isValueEditor('RobotIK', 'HomeJoints')).toBe(true);
    const { onEdit } = setup([]);
    expect(screen.getByText('Not set')).toBeTruthy();
    expect(screen.queryAllByRole('textbox')).toHaveLength(0);
    expect(onEdit).not.toHaveBeenCalled();
  });

  it('shows J1..Jn with drive units and commits a full tuple through onEdit', async () => {
    const { onEdit } = setup([12.5, 40]);
    expect((screen.getByRole('textbox', { name: 'J1' }) as HTMLInputElement).value).toBe('12.5');
    expect(screen.getByText('°')).toBeTruthy(); expect(screen.getByText('mm')).toBeTruthy();
    const input = screen.getByRole('textbox', { name: 'J2' });
    fireEvent.change(input, { target: { value: '55' } }); fireEvent.blur(input);
    await waitFor(() => expect(onEdit).toHaveBeenCalledWith([12.5, 55], true));
  });

  it('keeps every stored value visible with a warning when the axis count differs', () => {
    const { onEdit } = setup([10, 20, 30]);
    expect(screen.getByRole('alert').textContent).toContain('Stored home has 3 values; this robot has 2 axes');
    expect(screen.getAllByRole('textbox').map(input => (input as HTMLInputElement).value)).toEqual(['10', '20', '30']);
    expect(screen.getAllByRole('textbox').every(input => (input as HTMLInputElement).disabled)).toBe(true);
    expect(onEdit).not.toHaveBeenCalled();
  });

  it.each([['a string', 'abc'], ['a number', 7], ['a list with a non-number', [1, null]]] as const)(
    'keeps an invalid stored value (%s) visible with a warning and never rewrites it', (_, value) => {
      const { onEdit } = setup(value);
      expect(screen.getByRole('alert').textContent).toContain(`Stored home is not a list of finite numbers: ${JSON.stringify(value)}`);
      expect(screen.queryByText('Not set')).toBeNull();
      expect(screen.queryAllByRole('textbox')).toHaveLength(0);
      expect(onEdit).not.toHaveBeenCalled();
    });

  it('registers only its own command, never loading the robot MCP module, and dispatches Use current pose without joints', async () => {
    unregister();
    const register = vi.spyOn(commandRegistry, 'register');
    unregister = () => { for (const result of register.mock.results) if (result.type === 'return') (result.value as () => void)(); };
    const execute = vi.spyOn(commandRegistry, 'execute').mockResolvedValue({ ok: true, value: {} });
    const { viewer, onEdit } = setup([]);
    await waitFor(() => expect(commandRegistry.get(COMMAND)).toBeTruthy());
    expect(register).toHaveBeenCalledTimes(1);
    expect(mocks.ensure).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Use current pose' }));
    await waitFor(() => expect(execute).toHaveBeenCalledWith(COMMAND, { robotPath: 'Cell/Robot' }, { origin: 'ui', viewer }));
    expect(onEdit).not.toHaveBeenCalled();
  });

  it('disables the button with the command reason in its tooltip', async () => {
    vi.mocked(commandRegistry.enabled).mockReturnValue({ reason: 'The document is locked' });
    setup([]);
    const button = screen.getByRole('button', { name: 'Use current pose' });
    expect((button as HTMLButtonElement).disabled).toBe(true);
    fireEvent.mouseOver(button.parentElement!);
    expect((await screen.findByRole('tooltip')).textContent).toBe('The document is locked');
  });

  it('disables tuple edits and removes the action when the inspector becomes read-only', () => {
    const { onEdit } = setup([10, 20]);
    act(() => { unlock = setViewLockPolicy({ readOnlyInspector: true }); });
    expect(screen.getAllByRole('textbox').every(input => (input as HTMLInputElement).disabled)).toBe(true);
    expect(screen.queryByRole('button', { name: 'Use current pose' })).toBeNull();
    expect(onEdit).not.toHaveBeenCalled();
  });
});
