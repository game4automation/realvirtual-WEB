// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2464 F3: in a reservation batch the target's `onAccept` may hand a batch MU
 * on (demo relay, Station with ProcessingTime 0). When a LATER MU of the same batch
 * is refused, the rollback used to detach the MU that had already moved on and put
 * it back into the holder: two owners, `currentComponent` null. The batch is
 * all-or-nothing, so an MU must not leave the target before the batch committed.
 */

import { describe, it, expect } from 'vitest';
import type { MaterialFlowDefinition } from '../../src/core/material-flow/define-material-flow';
import type { MU } from '../../src/core/material-flow/material-flow-self';
import { flow, transferFixture } from './phase2-transfer-fixture';

type Self = { prop: Record<string, unknown>; transfer(mu: MU): unknown };
type Hold = { commitMany(mus: readonly MU[]): boolean; record: { id: number } };

/** Relay that forwards every accepted MU at once; refuses the MU on `refuseAt` (0-based accept index). */
function relay(refuseAt: number | null): MaterialFlowDefinition {
  let n = 0;
  return flow({
    kind: 'storage',
    schema: { MaxCapacity: { type: 'number', default: 3 } },
    capacity: (self: Self) => self.prop.MaxCapacity as number,
    des: {
      onAccept(self: Self, mu: MU): boolean {
        if (n++ === refuseAt) return false;
        self.transfer(mu);
        return true;
      },
    },
  } as never);
}

function build(refuseAt: number | null) {
  const f = transferFixture([
    { type: flow({ kind: 'storage', schema: { MaxCapacity: { type: 'number', default: 3 } },
      capacity: (self: Self) => self.prop.MaxCapacity as number } as never), props: { MaxCapacity: 3 } },
    { type: relay(refuseAt), props: { MaxCapacity: 3 } },
    { type: flow({ kind: 'sink' }) },
  ]);
  const [holder, target, sink] = f.parts;
  const a = f.runner.createMU();
  const b = f.runner.createMU();
  expect(holder.acceptMU(a)).toBe(true);
  expect(holder.acceptMU(b)).toBe(true);
  const reservation = holder.reserveDownstream(2) as unknown as Hold;
  return { f, holder, target, sink, a, b, reservation };
}

describe('reservation batch rollback after a forward in onAccept (plan-2464 F3)', () => {
  it('MU#2 refused: MU#1 is not left behind in the target and nothing is duplicated', () => {
    const { f, holder, target, sink, a, b, reservation } = build(1);
    expect(reservation.commitMany([a, b] as unknown as MU[])).toBe(false);
    // all-or-nothing: both MUs are back at the holder, none anywhere else
    expect(holder.heldMUs).toContain(a);
    expect(holder.heldMUs).toContain(b);
    expect(holder.heldMUs.length).toBe(2);
    expect(a.currentComponent).toBe(holder);
    expect(b.currentComponent).toBe(holder);
    expect(target.heldMUs.length).toBe(0);
    expect(sink.heldMUs.length).toBe(0);
    expect(sink.totalProcessed).toBe(0);
    expect(target.reservedLoad).toBe(0);
    f.advance(5);
    expect(sink.totalProcessed).toBe(0);
  });

  it('committed batch: both MUs are forwarded exactly once, after the commit', () => {
    const { f, holder, sink, a, b, reservation } = build(null);
    expect(reservation.commitMany([a, b] as unknown as MU[])).toBe(true);
    f.advance(5);
    expect(holder.heldMUs.length).toBe(0);
    expect(sink.totalProcessed).toBe(2);
  });
});
