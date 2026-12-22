// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2578 fix round 11 (Codex D) — the AutoQuality notice migrated to
 * `RvDialog` in round 10 (contract ui-surfaces W1/W4/W8/W9/W12): it is
 * informational, so the X "Close", Escape and a backdrop click all take the OK
 * path — the notice is cleared and the dialog is gone. It is never forced.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { ThemeProvider } from '@mui/material/styles';
import { AutoQualityDialog } from '../src/core/hmi/AutoQualityDialog';
import { clearAutoQualityNotice, getAutoQualityNotice, queueAutoQualityNotice } from '../src/core/hmi/auto-quality';
import { _resetStartupModalCoordinatorForTests } from '../src/core/hmi/startup-modal-coordinator';
import { rvDarkTheme } from '../src/core/hmi/theme';
import { _resetWindowStack } from '../src/core/hmi/window-stack';

vi.mock('../src/hooks/use-mobile-layout', async (importOriginal) => ({
  ...await importOriginal<typeof import('../src/hooks/use-mobile-layout')>(),
  useMobileLayout: () => false,
}));

const backdrop = () => document.querySelector('.MuiBackdrop-root') as HTMLElement;

beforeEach(() => { _resetWindowStack(); _resetStartupModalCoordinatorForTests(); clearAutoQualityNotice(); });
afterEach(() => { cleanup(); act(() => clearAutoQualityNotice()); _resetStartupModalCoordinatorForTests(); _resetWindowStack(); document.body.innerHTML = ''; });

describe('AutoQualityDialog on RvDialog (plan-2578 round 10, W4/W8/W9/W12)', () => {
  it.each(['X', 'Escape', 'backdrop', 'OK'] as const)('%s takes the OK path: the notice is cleared, the dialog is gone', (way) => {
    act(() => queueAutoQualityNotice('weak-gpu'));
    render(<ThemeProvider theme={rvDarkTheme}><AutoQualityDialog /></ThemeProvider>);
    const dialog = screen.getByRole('dialog', { name: /Performance mode enabled/ });
    // One X, labelled "Close", inside the dialog; not forced.
    const x = screen.getAllByRole('button', { name: 'Close' });
    expect(x).toHaveLength(1);
    expect(dialog.contains(x[0])).toBe(true);

    const ok = screen.getByTestId('auto-quality-ok');
    if (way === 'X') fireEvent.click(x[0]);
    else if (way === 'Escape') fireEvent.keyDown(ok, { key: 'Escape', code: 'Escape' });
    else if (way === 'backdrop') fireEvent.click(backdrop());
    else fireEvent.click(ok);

    expect(getAutoQualityNotice()).toBeNull();
    expect(screen.queryByTestId('auto-quality-ok')).toBeNull();
  });
});
