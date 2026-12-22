// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2464 D5b: arrival / departure over the robot-loading demo (RobotHandling, reservation batches,
 * IndexingConveyor, PathTransport, Station, Sink): exactly one arrival per visit over 400 s. Own file
 * because the demo scene registers its own Conveyor, which the transport worlds of
 * mu-data-des-arrival.node.test.ts replace.
 */

import { describe, expect, it } from 'vitest';
import type { MuArrival } from '../../src/core/sim-mu-lifecycle';
import type { SimEventFacade } from '../../src/core/sim-event-facade';
import { robotDemoWorld } from './continuation-world-fixture';

describe('D5b PathTransport and the robot demo', () => {
  it('arrives at the end of the path: exactly one arrival per visit over 400 s', () => {
    const r = robotDemoWorld();
    const names = new Map<string, string>(); const types = new Map<string, number>();
    const log: Array<'A' | 'D'> = []; const per = new Map<string, string>();
    const keyOf = (key: string | null) => names.get(key ?? '') ?? `?${key}`;
    for (const c of (r.runner as unknown as { liveInstances: Array<{ adapter: { desId: string | null; node: { name: string }; def: { type: string } } }> }).liveInstances) {
      if (c.adapter.desId) names.set(c.adapter.desId, `${c.adapter.node.name}#${c.adapter.def.type}`);
    }
    const note = (kind: 'A' | 'D') => (e: MuArrival) => {
      log.push(kind); const k = `${keyOf(e.componentKey)}|${e.id}:${e.generation}`; per.set(k, (per.get(k) ?? '') + kind);
      if (kind === 'A') types.set(keyOf(e.componentKey).split('#')[1], (types.get(keyOf(e.componentKey).split('#')[1]) ?? 0) + 1);
    };
    const events = (r.runner as unknown as { simEvents: SimEventFacade }).simEvents;
    events.onMuArrived!('#arrival/Robot', note('A'));
    events.onMuDeparted!('#arrival/Robot', note('D'));
    r.step(400);
    expect(per.size).toBeGreaterThan(10);
    // The demo's first parts exist before the listeners are registered (they spawn inside start): a
    // visit may therefore show only its departure; a second arrival or departure never.
    for (const [k, v] of per) expect(['A', 'AD', 'D'], k).toContain(v);
    for (const t of ['PathTransport', 'RobotHandling', 'IndexingConveyor', 'Station', 'Sink']) expect(types.get(t) ?? 0, t).toBeGreaterThan(0);
  });
});

