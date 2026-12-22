// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { act } from '@testing-library/react';
import type { Theme } from '@mui/material/styles';
import { vi } from 'vitest';

/** Menu/Popover's real Grow schedules its completion from the paper's height. */
export async function finishMuiGrow(paper: HTMLElement, theme: Theme) {
  const duration = theme.transitions.getAutoHeightDuration(paper.clientHeight);
  // Grow's auto-height timer completes the enter/exit lifecycle and portal cleanup.
  await act(async () => { await vi.advanceTimersByTimeAsync(duration); });
}
