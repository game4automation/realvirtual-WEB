// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { CommandImpl } from '../../core/hmi/rv-command-registry';
import { setKeepSimulatingInBackground } from '../../core/sim-background-settings-store';
import { isRenderingMode, setRenderingMode } from '../../core/sim-rendering-settings-store';

export const backgroundSimulation: CommandImpl<never, unknown> = {
  enabled: (_ctx, args) => typeof (args as { enabled?: unknown })?.enabled === 'boolean'
    ? true : { reason: 'enabled must be a boolean' },
  run: (_ctx, args) => {
    const enabled = (args as { enabled: boolean }).enabled;
    setKeepSimulatingInBackground(enabled);
    return { enabled };
  },
};

export const rendering: CommandImpl<never, unknown> = {
  enabled: (_ctx, args) => isRenderingMode((args as { mode?: unknown })?.mode)
    ? true : { reason: 'mode must be full, reduced or off' },
  run: (_ctx, args) => {
    const mode = (args as { mode: 'full' | 'reduced' | 'off' }).mode;
    setRenderingMode(mode);
    return { renderingMode: mode };
  },
};
