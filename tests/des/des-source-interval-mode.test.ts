// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

// DES gap #10 (2026-11-20): "the first pallet source produced nothing in DES; only after
// it was placed again did the flow run". Two causes, one test each:
//  A  A Source in interval mode (AutomaticGeneration=false, Interval>0 - the continuous
//     and Unity meaning: one MU every Interval seconds) was treated as "generation off".
//  B  An authored field edit reached the engine component but never the DES runner,
//     which keeps the values it seeded at bind - so setting the field back did not help.

import { expect, it } from 'vitest';
import type { RVViewer } from '../../src/core/rv-viewer';
import { reapplySchemaForComponent } from '../../src/core/hmi/scene/rv-scene-executors';
import { sourceFixture } from './phase4-source-fixture';

const INTERVAL_MODE = { AutomaticGeneration: false, Interval: 5 };

it.each(['fastforward', 'animated'] as const)('A %s: interval mode generates one MU per Interval', mode => {
  const f = sourceFixture(mode, 0, false, false, INTERVAL_MODE);
  f.connect('Source', 'Storage'); f.connect('Storage', 'Sink');
  f.start(); f.advance(28);
  // t = 0, 5, 10, 15, 20, 25 - not as fast as the line can take parts.
  expect(f.created).toHaveBeenCalledTimes(6);
  expect(f.part('Storage').currentLoad).toBe(6);
});

it('A: interval mode holds at most one MU while the successor is full', () => {
  const f = sourceFixture('fastforward', 0, false, false, INTERVAL_MODE);
  f.connect('Source', 'SlowConsumer');
  f.start(); f.advance(60);
  // one in the 10000 s station, one held at the source - never a growing backlog
  expect(f.created).toHaveBeenCalledTimes(2);
});

it('A: AutomaticGeneration=false without an Interval still generates nothing', () => {
  const f = sourceFixture('fastforward', 0, false, false, { AutomaticGeneration: false, Interval: 0 });
  f.connect('Source', 'Storage');
  f.start(); f.advance(30);
  expect(f.created).not.toHaveBeenCalled();
});

it('B: an authored Source field edit reaches the bound DES run', () => {
  const f = sourceFixture('fastforward', 0, false, false, { AutomaticGeneration: false, Interval: 0 });
  f.connect('Source', 'Storage');
  f.start(); f.advance(10);
  expect(f.created).not.toHaveBeenCalled();
  // What setFieldForward does: the extras are written, then the one re-apply funnel runs.
  const source = f.scene.getObjectByName('Source')!;
  (source.userData.realvirtual as { Source: Record<string, unknown> }).Source.AutomaticGeneration = true;
  const viewer = {
    registry: { invalidateRobotKinematics() {}, getComponentsAt: () => null, getNode: () => source },
    simulationKernel: { desControl: () => ({ reconfigureFromExtras: () => f.runner.reconfigureFromExtras() }) },
  } as unknown as RVViewer;
  reapplySchemaForComponent(viewer, '/Source', 'Source');
  f.advance(40);
  expect(f.created.mock.calls.length).toBeGreaterThan(0);
});
