// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2578 §9.2b (SOL R2-1) — an Escape a field already consumed stays consumed.
 *
 * MUI's modal ignores `defaultPrevented` (`useModal` handleKeyDown): it would close
 * the dialog although a field inside it (an autocomplete, an inline edit such as
 * `json-editor/RvStructuredField.tsx`) handled the key with `preventDefault()`.
 * RvDialog's onClose wrapper checks it; MUI still stops the propagation, so the
 * window stack never sees the key and the floating window under the dialog stays.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { DialogContent } from '@mui/material';
import { ThemeProvider } from '@mui/material/styles';
import { RvDialog } from '../src/core/hmi/RvDialog';
import { FloatingPanel } from '../src/core/hmi/FloatingPanel';
import { rvDarkTheme } from '../src/core/hmi/theme';
import { _resetWindowStack } from '../src/core/hmi/window-stack';

vi.mock('../src/hooks/use-mobile-layout', async (importOriginal) => ({
  ...await importOriginal<typeof import('../src/hooks/use-mobile-layout')>(),
  useMobileLayout: () => false,
}));

function Scene({ onDialogClose, onPanelClose, consume }: {
  onDialogClose: () => void; onPanelClose: () => void; consume: boolean;
}) {
  return (
    <ThemeProvider theme={rvDarkTheme}>
      <FloatingPanel open title="Panel" panelId="escape-consumed-panel" role="region" aria-label="Panel"
        anchorToClick={false} persistGeometry={false} onClose={onPanelClose}>
        <div>panel body</div>
      </FloatingPanel>
      <RvDialog open title="Edit" onClose={onDialogClose}>
        <DialogContent>
          {/* A field that handles Escape itself and only says so with preventDefault (no stopPropagation). */}
          <input aria-label="Value" onKeyDown={(e) => { if (consume && e.key === 'Escape') e.preventDefault(); }} />
          <button type="button">Other</button>
        </DialogContent>
      </RvDialog>
    </ThemeProvider>
  );
}

beforeEach(() => { _resetWindowStack(); localStorage.clear(); });
afterEach(() => { cleanup(); _resetWindowStack(); localStorage.clear(); document.body.innerHTML = ''; });

describe('RvDialog — a consumed Escape (W8, R2-1)', () => {
  it('a field that preventDefaults Escape inside a real RvDialog: neither the dialog nor the floating window below closes', () => {
    const dialog = vi.fn(); const panel = vi.fn();
    render(<Scene consume onDialogClose={dialog} onPanelClose={panel} />);
    const field = screen.getByRole('textbox', { name: 'Value' });
    field.focus();
    fireEvent.keyDown(field, { key: 'Escape', code: 'Escape' });
    expect(dialog).not.toHaveBeenCalled();
    expect(panel).not.toHaveBeenCalled();
  });

  it('the same field without preventDefault: Escape closes the dialog only, never the window below', () => {
    const dialog = vi.fn(); const panel = vi.fn();
    render(<Scene consume={false} onDialogClose={dialog} onPanelClose={panel} />);
    fireEvent.keyDown(screen.getByRole('textbox', { name: 'Value' }), { key: 'Escape', code: 'Escape' });
    expect(dialog).toHaveBeenCalledOnce();
    expect(panel).not.toHaveBeenCalled();
  });

  it('Escape on a non-field element of the dialog closes the dialog only', () => {
    const dialog = vi.fn(); const panel = vi.fn();
    render(<Scene consume onDialogClose={dialog} onPanelClose={panel} />);
    fireEvent.keyDown(screen.getByRole('button', { name: 'Other' }), { key: 'Escape', code: 'Escape' });
    expect(dialog).toHaveBeenCalledOnce();
    expect(panel).not.toHaveBeenCalled();
  });
});
