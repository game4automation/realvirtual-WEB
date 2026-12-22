// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2578 §9.5 — RvDialog, the one shell of every modal dialog (contract
 * ui-surfaces W4 X = Cancel, W8 Escape, W9 backdrop, W10 focus, W12 "Close").
 *
 * Real MUI in jsdom, over a real FloatingPanel where the stacking matters.
 */

import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { Button, DialogContent, DialogTitle } from '@mui/material';
import { ThemeProvider } from '@mui/material/styles';
import { RvDialog, type RvDialogForcedReason } from '../src/core/hmi/RvDialog';
import { CanvasInteractionManager } from '../src/plugins/layout-planner/canvas-interaction';
import { FloatingPanel } from '../src/core/hmi/FloatingPanel';
import { FmuTrustDialog } from '../src/core/hmi/FmuTrustDialog';
import { getFmuTrustRequests, requestFmuTrust, resetFmuTrustForTests } from '../src/core/hmi/fmu-trust-store';
import { rvDarkTheme } from '../src/core/hmi/theme';
import { _resetWindowStack, raiseWindow, stackEntries } from '../src/core/hmi/window-stack';
import {
  FLOATING_BAND_DESKTOP, MOBILE_CHROME_ZINDEX, MODAL_ZINDEX, PROJECTS_DASHBOARD_ZINDEX,
} from '../src/core/hmi/layout-constants';

vi.mock('../src/hooks/use-mobile-layout', async (importOriginal) => ({
  ...await importOriginal<typeof import('../src/hooks/use-mobile-layout')>(),
  useMobileLayout: () => false,
}));

const wrap = (node: React.ReactNode) => render(<ThemeProvider theme={rvDarkTheme}>{node}</ThemeProvider>);
const backdrop = () => document.querySelector('.MuiBackdrop-root') as HTMLElement;

beforeEach(() => { _resetWindowStack(); localStorage.clear(); });
afterEach(() => { cleanup(); _resetWindowStack(); localStorage.clear(); document.body.innerHTML = ''; });

it('blocks planner shortcuts during a dialog and leaves local keys alone', () => {
  const removeSelected = vi.fn(), duplicateSelected = vi.fn(), local = vi.fn();
  const planner = new CanvasInteractionManager({
    canvas: document.createElement('canvas'), viewer: { controls: {} }, bboxSnap: { isArmed: false },
    isActive: () => true, removeSelected, duplicateSelected,
  } as unknown as ConstructorParameters<typeof CanvasInteractionManager>[0]);
  planner.wire();
  try {
    const ui = wrap(<RvDialog open title="Confirm" onClose={() => {}}>
      <Button onKeyDown={local}>Cancel</Button>
    </RvDialog>);
    const cancel = screen.getByRole('button', { name: 'Cancel' });
    cancel.focus();
    fireEvent.keyDown(cancel, { key: 'Delete' });
    fireEvent.keyDown(document, { key: 'd', ctrlKey: true });
    expect(local).toHaveBeenCalledOnce();
    expect(removeSelected).not.toHaveBeenCalled();
    expect(duplicateSelected).not.toHaveBeenCalled();
    ui.unmount();
    fireEvent.keyDown(document, { key: 'Delete' });
    expect(removeSelected).toHaveBeenCalledOnce();
  } finally {
    planner.dispose();
  }
});

describe('RvDialog — the X is Cancel (W4/W12)', () => {
  it('the X is labelled "Close" and calls onClose(event, "closeButton"); the title row uses the Title token', () => {
    const onClose = vi.fn();
    wrap(<RvDialog open title="Save as" onClose={onClose}><DialogContent>body</DialogContent></RvDialog>);
    const dialog = screen.getByRole('dialog', { name: 'Save as' });
    const x = screen.getAllByRole('button', { name: 'Close' });
    expect(x).toHaveLength(1);
    expect(dialog.contains(x[0])).toBe(true);
    fireEvent.click(x[0]);
    expect(onClose).toHaveBeenCalledOnce();
    expect(onClose.mock.calls[0][1]).toBe('closeButton');
    expect(onClose.mock.calls[0][0]).toBeTruthy();
    const title = getComputedStyle(screen.getByText('Save as'));
    expect(title.fontSize).toBe('14px');
    expect(title.fontWeight).toBe('600');
    // Unitless token 1.4: Chromium resolves it to px (14px x 1.4 = 19.6px), so compare the ratio.
    expect(title.lineHeight.endsWith('px') ? parseFloat(title.lineHeight) / parseFloat(title.fontSize) : Number(title.lineHeight)).toBeCloseTo(1.4, 6);
  });

  it('without a title prop the dialog keeps its own DialogTitle and still gets exactly one X', () => {
    const onClose = vi.fn();
    wrap(
      <RvDialog open onClose={onClose} aria-labelledby="own-title">
        <DialogTitle id="own-title">Delete asset</DialogTitle>
        <DialogContent>body</DialogContent>
      </RvDialog>,
    );
    expect(screen.getByRole('dialog', { name: 'Delete asset' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(onClose).toHaveBeenCalledWith(expect.anything(), 'closeButton');
  });

  it('Escape and a backdrop click still run onClose with their MUI reasons (W9)', () => {
    const onClose = vi.fn();
    wrap(<RvDialog open title="Rename" onClose={onClose}><DialogContent><button type="button">inside</button></DialogContent></RvDialog>);
    fireEvent.keyDown(screen.getByRole('button', { name: 'inside' }), { key: 'Escape', code: 'Escape' });
    fireEvent.click(backdrop());
    expect(onClose.mock.calls.map((c) => c[1])).toEqual(['escapeKeyDown', 'backdropClick']);
  });

  it('an Escape that ends an IME composition in a dialog field does not close the dialog (Codex P3-3)', () => {
    const onClose = vi.fn();
    wrap(<RvDialog open title="Rename" onClose={onClose}><DialogContent><input aria-label="Name" /></DialogContent></RvDialog>);
    const field = screen.getByRole('textbox', { name: 'Name' });
    fireEvent.keyDown(field, { key: 'Escape', code: 'Escape', isComposing: true });
    fireEvent.keyDown(field, { key: 'Escape', code: 'Escape', keyCode: 229 });
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByRole('dialog', { name: 'Rename' })).toBeTruthy();
    // The same key outside a composition is the Cancel path.
    fireEvent.keyDown(field, { key: 'Escape', code: 'Escape' });
    expect(onClose).toHaveBeenCalledOnce();
    expect(onClose.mock.calls[0][1]).toBe('escapeKeyDown');
  });
});

describe('RvDialog — forced answer (W4/W9)', () => {
  it.each<RvDialogForcedReason>(['terms', 'running-operation', 'blocking-gate'])('%s: no X, Escape and backdrop do nothing', (reason) => {
    const onClose = vi.fn();
    const panelClose = vi.fn();
    wrap(
      <>
        <FloatingPanel open title="Panel" panelId="rv-dialog-forced-panel" role="region" aria-label="Panel"
          anchorToClick={false} persistGeometry={false} onClose={panelClose}>
          <div>panel</div>
        </FloatingPanel>
        <RvDialog open title="Busy" onClose={onClose} forcedReason={reason}>
          <DialogContent><button type="button">inside</button></DialogContent>
        </RvDialog>
      </>,
    );
    const dialog = screen.getByRole('dialog', { name: 'Busy' });
    expect(dialog.querySelector('[aria-label="Close"]')).toBeNull();
    fireEvent.keyDown(screen.getByRole('button', { name: 'inside' }), { key: 'Escape', code: 'Escape' });
    fireEvent.keyDown(window, { key: 'Escape', code: 'Escape' });
    fireEvent.click(backdrop());
    expect(onClose).not.toHaveBeenCalled();
    // The forced dialog swallows the Escape: the floating window below stays (W8).
    expect(panelClose).not.toHaveBeenCalled();
  });

  it('a forced state ends: the X comes back with the Cancel path', () => {
    const onClose = vi.fn();
    const { rerender } = wrap(<RvDialog open title="Export" onClose={onClose} forcedReason="running-operation" />);
    expect(screen.queryByRole('button', { name: 'Close' })).toBeNull();
    rerender(<ThemeProvider theme={rvDarkTheme}><RvDialog open title="Export" onClose={onClose} forcedReason={undefined} /></ThemeProvider>);
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(onClose).toHaveBeenCalledWith(expect.anything(), 'closeButton');
  });
});

function trustRequest(sha: string) {
  return {
    sha256: sha, modelName: 'Feedthrough', guid: '{guid}', generationTool: 'Reference FMUs 0.0.40',
    fileName: 'Feedthrough.fmu', byteLength: 42_000, sources: [{ nodePath: 'Cell/Hyd', instanceKey: 'p/d#Cell/Hyd' }],
  };
}

describe('RvDialog — a consent dialog with a safe deny path gets its X on that path (W4)', () => {
  afterEach(() => { act(() => resetFmuTrustForTests()); });

  // Codex P3-2: the dialog is not forced, so W9 holds — a backdrop click is
  // Cancel like the X (and Escape, W8). Cancel here is the deny path.
  it.each(['X', 'Escape', 'backdrop'] as const)('FMU trust: %s denies (nothing trusted)', async (way) => {
    wrap(<FmuTrustDialog />);
    let settled: boolean | undefined;
    act(() => { void requestFmuTrust(trustRequest('d'.repeat(64))).then((v) => { settled = v; }); });
    const dialog = screen.getByTestId('fmu-trust-dialog');
    expect(getFmuTrustRequests()).toHaveLength(1);
    if (way === 'X') fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    else if (way === 'Escape') fireEvent.keyDown(dialog, { key: 'Escape', code: 'Escape' });
    else fireEvent.click(backdrop());
    await waitFor(() => expect(settled).toBe(false));
    expect(getFmuTrustRequests()).toHaveLength(0);
  });
});

function Trigger() {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button onClick={() => setOpen(true)}>Open dialog</Button>
      <RvDialog open={open} title="Settings" onClose={() => setOpen(false)} transitionDuration={0}>
        <DialogContent><input aria-label="Name" autoFocus /></DialogContent>
      </RvDialog>
    </>
  );
}

describe('RvDialog — focus (W10)', () => {
  it('focus moves into the dialog and returns to the trigger when the X closes it', async () => {
    wrap(<Trigger />);
    const trigger = screen.getByRole('button', { name: 'Open dialog' });
    trigger.focus();
    fireEvent.click(trigger);
    const dialog = await screen.findByRole('dialog', { name: 'Settings' });
    await waitFor(() => expect(dialog.contains(document.activeElement)).toBe(true));
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    await waitFor(() => expect(document.activeElement).toBe(trigger));
  });
});

describe('RvDialog — stack and z band (W8)', () => {
  it('while open it is one MUI-owned dialog entry in the modal layer; closing removes it', () => {
    const { rerender } = wrap(<RvDialog open title="A" onClose={() => {}} />);
    expect(stackEntries().map((e) => [e.kind, e.ownedByMui, e.layer])).toEqual([['dialog', true, MODAL_ZINDEX]]);
    rerender(<ThemeProvider theme={rvDarkTheme}><RvDialog open={false} title="A" onClose={() => {}} /></ThemeProvider>);
    expect(stackEntries()).toEqual([]);
  });

  it('paints above a raised floating window and above the Projects dashboard and the mobile chrome', () => {
    wrap(
      <>
        <FloatingPanel open title="Chart" panelId="rv-dialog-z-panel" role="region" aria-label="Chart"
          anchorToClick={false} persistGeometry={false} onClose={() => {}}>
          <div>chart</div>
        </FloatingPanel>
        <RvDialog open title="Confirm" onClose={() => {}} />
      </>,
    );
    act(() => { raiseWindow('rv-dialog-z-panel'); });
    const panelZ = Number(getComputedStyle(screen.getByRole('region', { name: 'Chart', hidden: true })).zIndex);
    expect(panelZ).toBeGreaterThanOrEqual(FLOATING_BAND_DESKTOP.min);
    const root = screen.getByRole('dialog', { name: 'Confirm' }).closest('.MuiModal-root') as HTMLElement;
    const dialogZ = Number(getComputedStyle(root).zIndex);
    expect(dialogZ).toBe(MODAL_ZINDEX);
    expect(dialogZ).toBeGreaterThan(panelZ);
    expect(dialogZ).toBeGreaterThan(PROJECTS_DASHBOARD_ZINDEX);
    expect(dialogZ).toBeGreaterThan(MOBILE_CHROME_ZINDEX);
  });
});
