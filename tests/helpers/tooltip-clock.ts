// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { createElement, type PropsWithChildren } from 'react';
import { ThemeProvider } from '@mui/material/styles';
import { act } from '@testing-library/react';
import { vi } from 'vitest';
import { createBrandedTheme, TOOLTIP_DEFAULTS } from '../../src/core/hmi/theme';

const theme = createBrandedTheme();
export function TooltipTestTheme({ children }: PropsWithChildren) {
  return createElement(ThemeProvider, { theme }, children);
}

export async function advanceTooltipEnter(delay = Math.max(TOOLTIP_DEFAULTS.enterDelay, TOOLTIP_DEFAULTS.enterNextDelay)) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(delay);
  });
}

export async function finishTooltipGrow() {
  // Tooltip's real Grow installs its enter timeout after the open state commits.
  await act(async () => {
    await vi.advanceTimersByTimeAsync(theme.transitions.duration.shorter);
  });
}

export async function advanceTooltipLeave() {
  // The leave timer commits the closed state before Grow installs its exit timer.
  await act(async () => {
    await vi.advanceTimersByTimeAsync(theme.components?.MuiTooltip?.defaultProps?.leaveDelay ?? 0);
  });
  // Grow's theme-duration timeout completes the exit and removes the old portal.
  await act(async () => {
    await vi.advanceTimersByTimeAsync(theme.transitions.duration.shorter);
  });
}
