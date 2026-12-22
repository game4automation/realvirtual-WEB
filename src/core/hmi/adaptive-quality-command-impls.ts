// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import {
  ADAPTIVE_QUALITY_FEATURE, ADAPTIVE_QUALITY_SET_COMMAND, ADAPTIVE_QUALITY_STATUS_COMMAND,
  getAdaptiveQualitySettings, setAdaptiveQuality, type AdaptiveQualityPluginAPI, type AdaptiveQualityStatus,
} from '../adaptive-quality-settings-store';
import type { CommandContext, CommandImpl } from './rv-command-registry';

async function ensureQuality(viewer: CommandContext['viewer'], command: string): Promise<boolean> {
  if (!viewer.features?.isDeclared?.(ADAPTIVE_QUALITY_FEATURE)) return true;
  try {
    await viewer.features.ensure(ADAPTIVE_QUALITY_FEATURE, `command:${command}`);
    return true;
  } catch {
    // The feature loader already reported the failure.
    return false;
  }
}

export const adaptiveQualitySet: CommandImpl<{ enabled: boolean }, { enabled: boolean }> = {
  enabled: (_ctx, args) => typeof args?.enabled === 'boolean'
    ? true : { kind: 'invalid-args', reason: 'enabled must be a boolean' },
  run: async ({ viewer }, { enabled }) => {
    setAdaptiveQuality(enabled);
    if (enabled) await ensureQuality(viewer, ADAPTIVE_QUALITY_SET_COMMAND);
    return { enabled };
  },
};

export const adaptiveQualityStatus: CommandImpl<unknown, AdaptiveQualityStatus> = {
  enabled: () => true,
  run: async ({ viewer }) => {
    const ready = await ensureQuality(viewer, ADAPTIVE_QUALITY_STATUS_COMMAND);
    const plugin = ready ? viewer.getPlugin<AdaptiveQualityPluginAPI>(ADAPTIVE_QUALITY_FEATURE) : undefined;
    return plugin?.status() ?? {
      available: true, enabled: getAdaptiveQualitySettings().adaptiveQuality, active: false,
      level: 0, levers: [], trigger: null, cpuMsP95: null, budgetMs: 33, suspendedBy: null,
    };
  },
};
