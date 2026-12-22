// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import { NodeRegistry } from '../src/core/engine/rv-node-registry';
import { tooltipRegistry } from '../src/core/hmi/tooltip/tooltip-registry';

/**
 * Regression tests for DriveTooltipContent.findDrive.
 *
 * Guards the "empty drive tooltip" bug: the tooltip's data resolver decides to
 * SHOW a drive tooltip using a by-node / registry (findInParent) lookup, so the
 * content component must resolve the drive the SAME way — otherwise the glass
 * bubble renders with no content. This happens for drives that live in the
 * NodeRegistry but not in viewer.drives (e.g. non-simulated CAD imports like
 * Contoso.glb, where 363 drive nodes were registered but viewer.drives was empty).
 */

import { afterEach, describe, it, expect } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { Object3D } from 'three';
import { DriveTooltipContent, findDrive, wrapRotaryAngle } from '../src/core/hmi/tooltip/DriveTooltipContent';
import type { DriveTooltipData } from '../src/core/hmi/tooltip/DriveTooltipContent';

afterEach(cleanup);

describe('drive tooltip position and target readouts', () => {
  it.each([-30.1, -100, -400, 450, -130])('preserves the limited rotary position %s and signed target', async position => {
    const drive = { name: 'Axis2', node: new Object3D(), isRotary: true, Direction: 'RotationY',
      UseLimits: true, LowerLimit: -100, UpperLimit: 110, currentPosition: position,
      targetPosition: -40, currentSpeed: 0, isRunning: true };
    render(<DriveTooltipContent viewer={makeViewer({ drives: [drive] })} data={{ type: 'drive', driveName: 'Axis2' }} />);
    const row = await screen.findByText('Position');
    expect(row.parentElement?.textContent).toBe(`Position${position.toFixed(1)}\u00b0`);
    expect(screen.getByText('Target').parentElement?.textContent).toBe('Target-40.0\u00b0');
    expect(screen.getByText('Limits').parentElement?.textContent).toBe('Limits-100 \u2026 110\u00b0');
  });

  it.each([
    [true, 4344.4, '24.4\u00b0'], [true, -30, '330.0\u00b0'], [false, -400, '-400.0mm'],
  ])('keeps the unlimited display for rotary=%s at %s', async (isRotary, currentPosition, expected) => {
    const drive = { name: 'Axis', node: new Object3D(), isRotary, Direction: isRotary ? 'RotationY' : 'LinearY',
      UseLimits: false, currentPosition, currentSpeed: 0, isRunning: false };
    render(<DriveTooltipContent viewer={makeViewer({ drives: [drive] })} data={{ type: 'drive', driveName: 'Axis' }} />);
    expect((await screen.findByText('Position')).parentElement?.textContent).toBe(`Position${expected}`);
    expect(screen.queryByText('Limits')).toBeNull();
  });
});

describe('wrapRotaryAngle (tooltip rotary position display)', () => {
  it('wraps accumulated jog angles into [0, 360)', () => {
    // Rotary drives accumulate position unbounded while jogging.
    expect(wrapRotaryAngle(2057.9)).toBeCloseTo(257.9, 5);
    expect(wrapRotaryAngle(4344.4)).toBeCloseTo(24.4, 5);
    expect(wrapRotaryAngle(720)).toBe(0);
    expect(wrapRotaryAngle(360)).toBe(0);
    expect(wrapRotaryAngle(359.9)).toBeCloseTo(359.9, 5);
  });

  it('normalizes negative angles into [0, 360)', () => {
    expect(wrapRotaryAngle(-30)).toBe(330);
    expect(wrapRotaryAngle(-400)).toBe(320);
  });

  it('leaves an in-range angle unchanged', () => {
    expect(wrapRotaryAngle(0)).toBe(0);
    expect(wrapRotaryAngle(180)).toBe(180);
  });
});

function makeViewer(opts: {
  drives?: any[];
  nodeForPath?: Object3D | null;
  findInParent?: any;
}): any {
  return {
    drives: opts.drives ?? [],
    registry: {
      getNode: (_p: string) => opts.nodeForPath ?? null,
      findInParent: () => opts.findInParent ?? null,
    },
  };
}

describe('DriveTooltipContent.findDrive', () => {
  it('resolves a registry-only drive by node when viewer.drives is empty (Contoso regression)', () => {
    const node = new Object3D();
    const drive = { name: 'part_000_1', node } as any;
    const viewer = makeViewer({ drives: [], nodeForPath: node, findInParent: drive });
    const data: DriveTooltipData = { type: 'drive', driveName: 'part_000_1', nodePath: '/Scene/part_000_1' };

    // Before the fix this returned null (empty bubble); now it renders the drive.
    expect(findDrive(viewer, data)).toBe(drive);
  });

  it('prefers the exact drive by node identity over a same-named instance', () => {
    const nodeA = new Object3D();
    const nodeB = new Object3D();
    const driveA = { name: 'A1', node: nodeA } as any; // wrong: first by name
    const driveB = { name: 'A1', node: nodeB } as any; // right: the hovered one
    const viewer = makeViewer({ drives: [driveA, driveB], nodeForPath: nodeB });
    const data: DriveTooltipData = { type: 'drive', driveName: 'A1', nodePath: '/Scene/B' };

    expect(findDrive(viewer, data)).toBe(driveB);
  });

  it('falls back to by-name lookup when no nodePath is supplied', () => {
    const node = new Object3D();
    const drive = { name: 'Axis1', node } as any;
    const viewer = makeViewer({ drives: [drive] });
    const data: DriveTooltipData = { type: 'drive', driveName: 'Axis1' };

    expect(findDrive(viewer, data)).toBe(drive);
  });

  it('returns null when the drive cannot be resolved by node or name', () => {
    const viewer = makeViewer({ drives: [], nodeForPath: null });
    const data: DriveTooltipData = { type: 'drive', driveName: 'ghost', nodePath: '/Scene/ghost' };

    expect(findDrive(viewer, data)).toBeNull();
  });
});


describe('robot link drive tooltip gate', () => {
  it('hides robot axes until the Drive itself is selected and preserves conveyor tooltips', () => {
    const registry = new NodeRegistry();
    const robot = new Object3D(), axis = new Object3D(), link = new Object3D(), conveyor = new Object3D();
    robot.add(axis); axis.add(link);
    for (const [path, node] of [['Robot', robot], ['Robot/A1', axis], ['Robot/A1/Link', link], ['Conveyor', conveyor]] as const)
      registry.registerNode(path, node);
    const drive = { node: axis, name: 'A1' }, belt = { node: conveyor, name: 'Belt' };
    registry.register('RobotIK', 'Robot', { node: robot, getAxisDrives: () => [drive] });
    registry.register('Drive', 'Robot/A1', drive);
    registry.register('Drive', 'Conveyor', belt);
    let nodes: Object3D[] = [robot];
    const viewer = { registry, drives: [drive, belt], selectionManager: { getSnapshot: () => ({ nodes }) } } as any;
    const resolve = tooltipRegistry.getDataResolver('drive')!;
    expect(resolve(link, viewer)).toBeNull();
    expect(resolve(axis, viewer)).toBeNull();
    expect(resolve(conveyor, viewer)).toMatchObject({ driveName: 'Belt' });
    nodes = [axis];
    expect(resolve(axis, viewer)).toMatchObject({ driveName: 'A1' });
    expect(resolve(link, viewer)).toBeNull();
  });

  it('keeps the tooltip of a gripper drive mounted below a robot axis', () => {
    const registry = new NodeRegistry();
    const robot = new Object3D(), axis = new Object3D(), gripper = new Object3D();
    robot.add(axis); axis.add(gripper);
    registry.registerNode('Robot', robot);
    registry.registerNode('Robot/A2', axis);
    registry.registerNode('Robot/A2/Gripper', gripper);
    const drive = { node: axis, name: 'A2' }, grip = { node: gripper, name: 'Gripper' };
    registry.register('RobotIK', 'Robot', { node: robot, getAxisDrives: () => [drive] });
    registry.register('Drive', 'Robot/A2', drive);
    registry.register('Drive', 'Robot/A2/Gripper', grip);
    const viewer = { registry, drives: [drive, grip] } as any;
    expect(tooltipRegistry.getDataResolver('drive')!(gripper, viewer)).toMatchObject({ driveName: 'Gripper' });
  });
});
