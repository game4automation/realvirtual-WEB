// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { Group } from 'three';
import { ComponentSection } from '../src/core/hmi/rv-component-section';
import ExternalAxisField from '../src/core/hmi/rv-external-axis-field-renderer';
import ExternalAxisSection from '../src/core/hmi/rv-external-axis-section';
import ExternalAxisRobotSection from '../src/core/hmi/rv-external-axis-robot-section';
import { NodeRegistry } from '../src/core/engine/rv-node-registry';
import { RVRobotIK } from '../src/core/engine/rv-robot-ik';
import { RVIKTarget } from '../src/core/engine/rv-ik-target';
import { RVDrive } from '../src/core/engine/rv-drive';
import { registerComponentSchema, loadSchemaFromSpec } from '../src/core/engine/rv-component-registry';
import { setExternalAxisHooks } from '../src/core/engine/rv-external-axis-link';
import { registerExternalAxisLink, resetExternalAxisLinks, usableExternalAxisLink } from '../src/core/engine/rv-external-axis-registry';
import type { ExternalAxisHooks, ExternalAxisUnusable } from '../src/core/engine/rv-external-axis-types';
import { ikSolverRegistry } from '../src/core/engine/rv-ik-solver';
import { ensureUiMeta } from '../src/core/engine/rv-ui-meta';
import type { RVViewer } from '../src/core/rv-viewer';

const weights = ['ExternalAxisTravelWeight', 'ExternalAxisJointReserveWeight', 'ExternalAxisOffsetWeight', 'ExternalAxisPreferredOffset'];

beforeEach(async () => {
  localStorage.clear();
  registerComponentSchema('ExternalAxis', loadSchemaFromSpec('ExternalAxis'));
  const feature = await import('../src/features/external-axis.body');
  await feature.activate({} as RVViewer);
  await ensureUiMeta();
});
afterEach(() => {
  cleanup(); resetExternalAxisLinks(); setExternalAxisHooks(null); vi.restoreAllMocks();
});

function fixture() {
  const registry = new NodeRegistry();
  const root = new Group(); root.name = 'Cell';
  const rail = new Group(); rail.name = 'Rail'; root.add(rail);
  const robotNode = new Group(); robotNode.name = 'Robot'; rail.add(robotNode);
  // Membership, rather than hierarchy, identifies the target's robot.
  const targetNode = new Group(); targetNode.name = 'Target'; root.add(targetNode);
  const robot = new RVRobotIK(robotNode), target = new RVIKTarget(targetNode), drive = new RVDrive(rail);
  drive.UseLimits = true; drive.LowerLimit = -100; drive.UpperLimit = 300;
  const robotPath = 'Cell/Rail/Robot', targetPath = 'Cell/Target', railPath = 'Cell/Rail';
  registry.registerNode('Cell', root); registry.registerNode(railPath, rail);
  registry.registerNode(robotPath, robotNode); registry.registerNode(targetPath, targetNode);
  registry.register('RobotIK', robotPath, robot); registry.register('IKTarget', targetPath, target);
  registry.register('Drive', railPath, drive);
  registry.register('IKPath', 'Cell/Path', { targets: [target], robot });
  const select = vi.fn();
  const viewer = { registry, currentModelRoot: root, selectionManager: { select }, simTime: 0,
    on: () => () => {}, getPlugin: () => undefined } as unknown as RVViewer;
  const link = (unusable: ExternalAxisUnusable | null = null) => {
    setExternalAxisHooks({ linkOf: usableExternalAxisLink } as ExternalAxisHooks);
    return registerExternalAxisLink({ robot, drive, unusable });
  };
  return { registry, robot, target, drive, viewer, robotPath, targetPath, railPath, link, select };
}

function section(f: ReturnType<typeof fixture>, type: string, data: Record<string, unknown>, readOnlyLive = false) {
  const onEdit = vi.fn();
  const nodePath = type === 'RobotIK' ? f.robotPath : type === 'IKTarget' ? f.targetPath : f.railPath;
  const props = { nodePath, componentType: type, data, overriddenFields: new Set<string>(), consumedOnly: true,
    onFieldEdit: onEdit, onFieldReset: vi.fn(), onResetComponent: vi.fn(), viewer: f.viewer, signalStore: null, readOnlyLive };
  return { ...render(<ComponentSection {...props} />), onEdit, props };
}

function field(f: ReturnType<typeof fixture>, fieldName: string, value: unknown, data: Record<string, unknown> = {}) {
  const onEdit = vi.fn();
  const props = { fieldName, value, data, onEdit, componentType: 'IKTarget', nodePath: f.targetPath, viewer: f.viewer, signalStore: null };
  return { ...render(<ExternalAxisField {...props} />), onEdit, props };
}

describe('external axis inspector', () => {
  it('hides all four weights immediately without a link, including when the feature is unloaded', async () => {
    const f = fixture();
    section(f, 'RobotIK', {});
    for (const name of weights) expect(screen.queryByRole('textbox', { name })).toBeNull();
    await waitFor(() => expect(screen.queryByText('External axis')).toBeNull());
    for (const name of weights) expect(screen.queryByRole('textbox', { name })).toBeNull();
  });

  it('shows the schema defaults and drive readout and follows a link added and removed while open', async () => {
    const f = fixture();
    const view = section(f, 'RobotIK', {});
    let unlink = () => {};
    act(() => { unlink = f.link(); });
    for (const name of weights) expect(await screen.findByRole('textbox', { name })).toBeTruthy();
    expect(await screen.findByText('External axis')).toBeTruthy();
    expect(await screen.findByRole('button', { name: 'Select external axis Rail' })).toBeTruthy();
    expect(view.onEdit).not.toHaveBeenCalled();
    act(() => unlink());
    for (const name of weights) await waitFor(() => expect(screen.queryByRole('textbox', { name })).toBeNull());
    await waitFor(() => expect(screen.queryByText('External axis')).toBeNull());
  });

  it('shows the drive name and selects the drive using a keyboard-operable button', async () => {
    const f = fixture(); f.link();
    const view = section(f, 'RobotIK', {});
    const button = await screen.findByRole('button', { name: 'Select external axis Rail' });
    expect(button.tagName).toBe('BUTTON');
    fireEvent.click(button);
    expect(f.select).toHaveBeenCalledWith(f.railPath);
    expect(view.onEdit).not.toHaveBeenCalled();
  });

  it('keeps an unusable link diagnostic visible while its weights are hidden', async () => {
    const f = fixture(); f.link('robot-not-carried');
    section(f, 'RobotIK', {});
    expect(await screen.findByText('robot-not-carried')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Select external axis Rail' })).toBeTruthy();
    for (const name of weights) expect(screen.queryByRole('textbox', { name })).toBeNull();
  });

  it('hides target fields without a link and shows them through IKPath membership with a link', async () => {
    const f = fixture();
    const view = section(f, 'IKTarget', {});
    expect(screen.queryByRole('combobox', { name: 'ExternalAxisMode' })).toBeNull();
    expect(screen.queryByRole('textbox', { name: 'ExternalAxisPos' })).toBeNull();
    act(() => { f.link(); });
    expect(await screen.findByRole('combobox', { name: 'ExternalAxisMode' })).toBeTruthy();
    expect(await screen.findByRole('textbox', { name: 'ExternalAxisPos' })).toBeTruthy();
    expect(view.onEdit).not.toHaveBeenCalled();
  });

  it.each(['-101', '301'])('refuses rail input %s at the editor without a commit', value => {
    const f = fixture(); f.link();
    const view = field(f, 'ExternalAxisPos', 50, { ExternalAxisMode: 'Fixed' });
    const input = screen.getByRole('textbox', { name: 'ExternalAxisPos' });
    fireEvent.change(input, { target: { value } });
    fireEvent.keyDown(input, { key: 'Enter' }); fireEvent.blur(input);
    expect(view.onEdit).not.toHaveBeenCalled();
    expect(screen.getByRole('alert').textContent).toContain('range');
    expect((input as HTMLInputElement).value).toBe(value);
  });

  it('commits an in-range position exactly once through the section callback on Enter then blur', async () => {
    const f = fixture(); f.link();
    const view = section(f, 'IKTarget', { ExternalAxisMode: 'Fixed', ExternalAxisPos: 50 });
    const input = await screen.findByRole('textbox', { name: 'ExternalAxisPos' });
    fireEvent.change(input, { target: { value: '123.5' } });
    expect(view.onEdit).not.toHaveBeenCalled();
    fireEvent.keyDown(input, { key: 'Enter' }); fireEvent.blur(input);
    expect(view.onEdit).toHaveBeenCalledTimes(1);
    expect(view.onEdit).toHaveBeenCalledWith('ExternalAxisPos', 123.5);
    expect(f.target.ExternalAxisPos).toBe(0); // The renderer never mutates runtime state itself.
  });

  it('shows Auto position as a solved readout with no input or reset action', () => {
    const f = fixture(); f.link();
    field(f, 'ExternalAxisPos', 125, { ExternalAxisMode: 'Auto' });
    expect(screen.getByText('125 mm (solved)')).toBeTruthy();
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('offers Auto without a solver, explains playback, and mode changes preserve the rail value', async () => {
    const f = fixture(); f.link();
    vi.spyOn(ikSolverRegistry, 'canSolveExternal', 'get').mockReturnValue(false);
    const view = section(f, 'IKTarget', { ExternalAxisMode: 'Fixed', ExternalAxisPos: 75 });
    const mode = await screen.findByRole('combobox', { name: 'ExternalAxisMode' });
    expect(await screen.findByText('Solver unavailable — stored value is played back')).toBeTruthy();
    fireEvent.mouseDown(mode); fireEvent.click(screen.getByRole('option', { name: 'Auto' }));
    expect(view.onEdit).toHaveBeenCalledTimes(1);
    expect(view.onEdit).toHaveBeenCalledWith('ExternalAxisMode', 'Auto');
    view.onEdit.mockClear();
    view.rerender(<ComponentSection {...view.props} data={{ ExternalAxisMode: 'Auto', ExternalAxisPos: 75 }} />);
    expect(await screen.findByText('75 mm (solved)')).toBeTruthy();
    fireEvent.mouseDown(screen.getByRole('combobox', { name: 'ExternalAxisMode' }));
    fireEvent.click(screen.getByRole('option', { name: 'Fixed' }));
    expect(view.onEdit).toHaveBeenCalledTimes(1);
    expect(view.onEdit).toHaveBeenCalledWith('ExternalAxisMode', 'Fixed');
    expect(f.target.ExternalAxisPos).toBe(0);
  });

  it('changing Fixed to Auto never invokes an available solver', async () => {
    const f = fixture(); f.link();
    vi.spyOn(ikSolverRegistry, 'canSolveExternal', 'get').mockReturnValue(true);
    const solve = vi.spyOn(ikSolverRegistry, 'solveExternal');
    const view = section(f, 'IKTarget', { ExternalAxisMode: 'Fixed', ExternalAxisPos: 75 });
    fireEvent.mouseDown(await screen.findByRole('combobox', { name: 'ExternalAxisMode' }));
    fireEvent.click(screen.getByRole('option', { name: 'Auto' }));
    expect(view.onEdit).toHaveBeenCalledWith('ExternalAxisMode', 'Auto');
    expect(solve).not.toHaveBeenCalled();
    expect(screen.queryByText('Solver unavailable — stored value is played back')).toBeNull();
  });

  it.each(weights.slice(0, 3))('rejects negative %s through the shared number editor', async name => {
    const f = fixture(); f.link();
    const view = section(f, 'RobotIK', {});
    const input = await screen.findByRole('textbox', { name });
    fireEvent.change(input, { target: { value: '-1' } });
    fireEvent.keyDown(input, { key: 'Enter' }); fireEvent.blur(input);
    expect(view.onEdit).not.toHaveBeenCalled();
    expect(screen.getByRole('alert').textContent).toContain('≥ 0');
  });

  it('allows a signed preferred offset, using the mm declared in the schema', async () => {
    const f = fixture(); f.link();
    const view = section(f, 'RobotIK', {});
    const input = await screen.findByRole('textbox', { name: 'ExternalAxisPreferredOffset' });
    fireEvent.change(input, { target: { value: '-25' } }); fireEvent.keyDown(input, { key: 'Enter' });
    expect(view.onEdit).toHaveBeenCalledWith('ExternalAxisPreferredOffset', -25);
  });

  it('renders position and drive range as live read-only values', async () => {
    const f = fixture();
    const view = render(<ExternalAxisSection nodePath={f.railPath} componentType="ExternalAxis" data={{}}
      viewer={f.viewer} readOnly={false} />);
    expect(screen.getByText('0 mm')).toBeTruthy();
    expect(screen.getByText('-100 … 300 mm')).toBeTruthy();
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(screen.queryByRole('combobox')).toBeNull();
    expect(screen.queryByRole('button')).toBeNull();
    Object.defineProperty(f.drive, 'currentPosition', { configurable: true, value: 125 });
    await waitFor(() => expect(screen.getByText('125 mm')).toBeTruthy());
    view.unmount();
  });

  it('keeps Robot pickable when empty and uses the schema Role enum', async () => {
    const f = fixture();
    section(f, 'ExternalAxis', {});
    // plan-2410 P3: an empty Robot field accepts a direct robot or its mount.
    expect(await screen.findByRole('button', { name: 'Robot: choose RobotIK or AssetSocket' })).toBeTruthy();
    const role = screen.getByRole('combobox', { name: 'Role' });
    fireEvent.mouseDown(role);
    expect(screen.getByRole('option', { name: 'RobotBase' })).toBeTruthy();
  });

  it('read-only sections never expose editors, including custom renderers and an empty reference', async () => {
    const f = fixture(); f.link();
    section(f, 'ExternalAxis', { Robot: null, Role: 'RobotBase' }, true);
    expect(await screen.findByText('Position')).toBeTruthy();
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(screen.queryByRole('combobox')).toBeNull();
  });

  it('read-only sections honour visibility without a rail as well', () => {
    const f = fixture();
    section(f, 'IKTarget', { ExternalAxisMode: 'Auto', ExternalAxisPos: 75 }, true);
    expect(screen.queryByText('External axis mode')).toBeNull();
    expect(screen.queryByText('External axis pos')).toBeNull();
  });

  it('the robot readout does not disappear with read-only section content', () => {
    const f = fixture(); f.link('robot-not-carried');
    render(<ExternalAxisRobotSection nodePath={f.robotPath} componentType="RobotIK" data={{}}
      viewer={f.viewer} readOnly />);
    expect(screen.getByText('robot-not-carried')).toBeTruthy();
    expect(screen.queryByRole('textbox')).toBeNull();
  });
});
