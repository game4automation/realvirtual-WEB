// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * conveyor-zone-rule.node.test.ts — the ONE zone rule of the Conveyor (`logic.zoneMayRun`),
 * shared by the continuous tick and the DES hand-over. The chain behaviour (block move,
 * parity of both kernels) is covered by `conveyor-zone-parity.test.ts`.
 */

import { describe, expect, it } from 'vitest';
import { ConveyorFlow, zoneBlocksEntry, zoneMayRun } from '../../src/behaviors/Conveyor';

describe('Conveyor zone rule', () => {
  it('is exported through logic', () => {
    const z = { run: true, partAtSensor: true, successorOccupied: true, successorReleasing: false };
    expect(ConveyorFlow.logic.zoneMayRun(null as never, z)).toBe(zoneMayRun(z));
    expect(ConveyorFlow.logic.zoneMayRun(null as never, { ...z, successorReleasing: true })).toBe(true);
  });

  it('runs unless a part sits at the sensor AND the next zone blocks its entry', () => {
    const z = (run: boolean, partAtSensor: boolean, successorOccupied: boolean, successorReleasing: boolean) =>
      zoneMayRun({ run, partAtSensor, successorOccupied, successorReleasing });
    expect(z(false, false, false, false), 'Run off stops the zone').toBe(false);
    expect(z(true, false, true, false), 'no part at the sensor: run').toBe(true);
    expect(z(true, true, false, false), 'next zone free: hand over').toBe(true);
    expect(z(true, true, true, false), 'next zone holds its part: wait').toBe(false);
    expect(z(true, true, true, true), 'next zone hands its part on: block move').toBe(true);
  });

  it('a zone blocks its entry only while it holds a part it does not hand on', () => {
    expect(zoneBlocksEntry(false, false)).toBe(false);
    expect(zoneBlocksEntry(true, false)).toBe(true);
    expect(zoneBlocksEntry(true, true)).toBe(false);
  });
});
