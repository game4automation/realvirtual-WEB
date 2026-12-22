// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import { createWindowFlag, registerFlagWindow } from '../../core/hmi/register-window';

/**
 * Thin synchronous registration for the lazy DES clock settings body (W2/W11).
 * The workspace owns the opener; release closes it on mode leave (plugins 4).
 * Both registration and toolbar use this single flag instance.
 */
export const DES_CLOCK_WINDOW = 'des-clock-settings';
export const clockWindow = createWindowFlag();
export const CLOCK_REF = { panelId: DES_CLOCK_WINDOW } as const;

export function registerDesClockWindow(): () => void {
  const off = registerFlagWindow(DES_CLOCK_WINDOW, 'tool', 'Simulation clock', clockWindow);
  return () => { off(); clockWindow.set(false); };
}
