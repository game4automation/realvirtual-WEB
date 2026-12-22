// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import { expect, it } from 'vitest';
import { transferFixture } from './phase2-transfer-fixture';

it('keeps duplicate station labels separate by path and reports the same bottleneck label', () => {
  const { parts: [a, b, fallback], runner, advance } = transferFixture([
    { type: 'Station', props: { Name: ' Bench 7 ', ProcessingTime: 10 } },
    { type: 'Station', props: { Name: 'Bench 7' } },
    { type: 'Station', props: { Name: '  ' } },
  ]);
  b.acceptMU(runner.createMU());
  advance(2);
  const { components, bottleneck } = runner.statistics();
  expect(a.path).not.toBe(b.path);
  expect(components.map(c => [c.path, c.name])).toEqual([
    [a.path, 'Bench 7'], [b.path, 'Bench 7'], [fallback.path, fallback.path],
  ]);
  expect(bottleneck).toMatchObject({ name: 'Bench 7', path: b.path });
});
