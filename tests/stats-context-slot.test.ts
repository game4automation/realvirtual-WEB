// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { expect, it } from 'vitest';

it('every loader context reads the active statistics slot', async () => {
  const source = await fetch('/src/core/engine/rv-scene-loader.ts').then(r => r.text());
  const manager = /kinematicManager:\s*getKinematicManager\(\)/g;
  const stats = /statsRegistry:\s*getActiveStatsRegistry\(\)/g;
  const managers = source.match(manager) ?? [];
  expect(managers).toHaveLength(2);
  expect(source.match(stats)).toHaveLength(managers.length);

  const runtime = source.match(/function runtimeComponentContext\([\s\S]*?\n\}/)?.[0];
  expect(runtime).toMatch(manager);
  expect(runtime).toMatch(stats);

  const signals = await fetch('/src/core/engine/rv-signal-construction.ts').then(r => r.text());
  expect(signals.match(/statsRegistry:\s*getActiveStatsRegistry\(\)/g)).toHaveLength(1);
});
