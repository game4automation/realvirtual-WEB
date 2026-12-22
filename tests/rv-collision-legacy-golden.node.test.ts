// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
// Run the unchanged legacy fixture under the explicit Node runner as well.
import { vi } from 'vitest';
// The browser command only reads this checked-in JSON in normal runs. Supply
// that same transport in Node, with no recording or baseline-write capability.
vi.mock('vitest/browser', async () => {
  const { readFileSync } = await import('node:fs');
  return { commands: { collisionLegacyGolden: async (rendered?: string) => {
    if (rendered !== undefined) throw new Error('The Node golden adapter is read-only.');
    return { writeEnabled: false, json: readFileSync(new URL('./fixtures/collision-legacy-golden.json', import.meta.url), 'utf8') };
  } } };
});
import './rv-collision-legacy-golden.test';
