// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import { expect, it, vi } from 'vitest';
import type { MU } from '../../src/core/material-flow/material-flow-self';
import { flow, transferFixture } from './phase2-transfer-fixture';

function fixture() {
  const sender = flow({ capacity: () => 4, des: { onAccept: () => true } });
  return transferFixture([{ type: sender }, { type: 'Sink' }]);
}

const empty = { gradeOK: 0, gradeRetest: 0, gradeNOK: 0 };
it.each([false, true])('books only confirmed grades before callbacks (reserved=%s)', reserved => {
  const { runner, parts: [sender, sink], manager } = fixture();
  const after = sink.onMUConsumed!;
  const report = vi.fn(() => Number(sink.prop.gradeOK) + Number(sink.prop.gradeRetest) + Number(sink.prop.gradeNOK));
  sink.onMUConsumed = mu => { report(); after(mu); };
  for (const grade of ['OK', 'RETEST', 'NOK', null]) {
    const mu = runner.createMU();
    if (grade) mu.prop.quality = grade;
    expect(sender.acceptMU(mu)).toBe(true);
    if (reserved) {
      const handle = sender.self.reserveDownstream(1);
      expect(handle.commitMany([mu as unknown as MU])).toBe(true);
      expect(handle.commitMany([mu as unknown as MU])).toBe(false);
    } else {
      expect(sender.self.transfer(mu as unknown as MU)).toBe('moved');
    }
    manager.flushRetirements();
  }
  expect(report.mock.results.map(r => r.value)).toEqual([1, 2, 3, 3]);
  const counts = { gradeOK: 1, gradeRetest: 1, gradeNOK: 1 };
  expect(sink.prop).toMatchObject(counts);
  const saved = JSON.parse(runner.snapshotJson());
  manager.resetStatistics();
  expect(sink.prop).toMatchObject(empty);
  runner.restoreFull(saved);
  expect(sink.prop).toMatchObject(counts);
  expect(report).toHaveBeenCalledTimes(4);
  runner.reset();
  expect(sink.prop).toMatchObject(empty);
});

it.each(['rollback', 'failure'])('does not book a cancelled reservation (%s)', reason => {
  const { runner, parts: [sender, sink] } = fixture();
  const mu = runner.createMU();
  mu.prop.quality = 'NOK';
  sender.acceptMU(mu);
  const handle = sender.self.reserveDownstream(1);
  if (reason === 'rollback') handle.rollback();
  else sink.setFailure(true);
  expect(handle.commitMany([mu as unknown as MU])).toBe(false);
  expect(sink.prop).toMatchObject(empty);
  expect(sink.totalProcessed).toBe(0);
  expect(mu.currentComponent).toBe(sender);
});
