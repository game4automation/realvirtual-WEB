// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { expect, vi } from 'vitest';
import type { Booted } from './nested-placement-fixture';

/** Scene readiness can precede the last placement. Fail here if the queue stalls. */
export async function waitForPlacements({ h: { viewer } }: Booted): Promise<void> {
  await viewer.whenSceneReady();
  await vi.waitFor(() => {
    expect(viewer.placements.progress?.pending ?? 0, 'Placements still pending after scene readiness').toBe(0);
  }, { interval: 20, timeout: 2_000 });
}
