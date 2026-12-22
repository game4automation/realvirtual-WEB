// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Object3D } from 'three';
import { DESRunner } from '@rv/plugins/des/des-runner';
import { RVDrive } from '../../src/core/engine/rv-drive';
import { NodeRegistry } from '../../src/core/engine/rv-node-registry';
import { getProblems, resetProblemsForTests } from '../../src/core/hmi/problems-store';
import type { TweenSpec } from '../../src/core/material-flow/material-flow-self';

function fixture() {
  const root = new Object3D(); root.name = 'Cell';
  const robot = new Object3D(); robot.name = 'Robot'; root.add(robot);
  const registry = new NodeRegistry();
  const drives = ['A1', 'A2'].map((name) => {
    const node = new Object3D(); node.name = name; robot.add(node);
    const drive = new RVDrive(node); drive.initDrive();
    registry.register('Drive', `Cell/Robot/${name}`, drive);
    return drive;
  });
  const runner = new DESRunner();
  (runner as unknown as { _topology: unknown })._topology = {
    root,
    host: { drives, registry },
  };
  const attach = (tween: TweenSpec['tween'], duration: number) =>
    (runner as unknown as {
      _attachTweensFromData(data: unknown, duration: number): unknown[];
    })._attachTweensFromData({ tween }, duration);
  return { runner, drives, attach };
}

describe('TweenSpec axes', () => {
  beforeEach(resetProblemsForTests);
  afterEach(resetProblemsForTests);

  it('staggers normalized phase windows while axes in one phase share the window', () => {
    const { runner, drives, attach } = fixture();
    attach({
      kind: 'axes', anchorRef: 'Cell/Robot', ease: 'linear', phases: [
        { at0: 0, at1: 0.25, axes: [
          { driveRef: 'Cell/Robot/A1', from: 0, to: 10 },
          { driveRef: 'Cell/Robot/A2', from: 0, to: 20 },
        ] },
        { at0: 0.5, at1: 1, axes: [
          { driveRef: 'Cell/Robot/A1', from: 10, to: 30 },
          { driveRef: 'Cell/Robot/A2', from: 20, to: 40 },
        ] },
      ],
    }, 4);
    expect(runner.getTweenRegistry().activeCount).toBe(4);
    runner.getTweenRegistry().onRender(0.5, 'animated', false);
    expect(drives[0].currentPosition).toBeCloseTo(5);
    expect(drives[1].currentPosition).toBeCloseTo(10);
    runner.getTweenRegistry().onRender(3, 'animated', false);
    expect(drives[0].currentPosition).toBeCloseTo(20);
    expect(drives[1].currentPosition).toBeCloseTo(30);
  });

  it('is JSON round-trip safe through driveRef paths', () => {
    const spec: TweenSpec = { tween: {
      kind: 'axes', anchorRef: 'Cell/Robot', ease: 'scurve',
      phases: [{ at0: 0, at1: 1, axes: [{ driveRef: 'Cell/Robot/A1', from: 1, to: 2 }] }],
    } };
    expect(JSON.parse(JSON.stringify(spec))).toEqual(spec);
  });

  it('skips a dangling driveRef with one Problems entry while other axes still play', () => {
    const { runner, drives, attach } = fixture();
    const tween: TweenSpec['tween'] = {
      kind: 'axes', anchorRef: 'Cell/Robot', phases: [{ at0: 0, at1: 1, axes: [
        { driveRef: 'Cell/Robot/Missing', from: 0, to: 99 },
        { driveRef: 'Cell/Robot/A1', from: 0, to: 10 },
      ] }],
    };
    attach(tween, 1);
    attach(tween, 1);
    runner.getTweenRegistry().onRender(1, 'animated', false);
    expect(drives[0].currentPosition).toBeCloseTo(10);
    const problems = getProblems().filter((problem) => problem.code === 'des-axis-drive-unresolved');
    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatchObject({
      id: `des-axis-drive-unresolved:${runner.runnerId}:Cell/Robot/Missing`,
      severity: 'warning',
      title: "DES axis tween: drive 'Cell/Robot/Missing' not found",
      nodePath: 'Cell/Robot/Missing',
    });
  });

  it('does not resolve a missing path by an existing drive leaf name', () => {
    const { runner, drives, attach } = fixture();
    const initialPosition = drives[0].currentPosition;
    attach({
      kind: 'axes', anchorRef: 'Cell/Robot', phases: [{ at0: 0, at1: 1, axes: [
        { driveRef: 'Other/Robot/A1', from: 0, to: 99 },
      ] }],
    }, 1);
    runner.getTweenRegistry().onRender(1, 'animated', false);
    expect(drives[0].currentPosition).toBe(initialPosition);
    expect(runner.getTweenRegistry().activeCount).toBe(0);
    const problems = getProblems().filter((problem) => problem.code === 'des-axis-drive-unresolved');
    expect(problems).toHaveLength(1);
    expect(problems[0].nodePath).toBe('Other/Robot/A1');
  });

  it('clears unresolved drive Problems on dispose', () => {
    const { runner, attach } = fixture();
    attach({
      kind: 'axes', anchorRef: 'Cell/Robot', phases: [{ at0: 0, at1: 1, axes: [
        { driveRef: 'Cell/Robot/Missing', from: 0, to: 99 },
      ] }],
    }, 1);
    expect(getProblems().filter((problem) => problem.code === 'des-axis-drive-unresolved')).toHaveLength(1);
    runner.dispose();
    expect(getProblems().filter((problem) => problem.code === 'des-axis-drive-unresolved')).toHaveLength(0);
  });
});
