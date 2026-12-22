// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2578 §9.2b (R2-2) — the PDF viewer is a CHILD MODAL (contract ui-surfaces
 * W1/W9 named exception). A citation opens it from an open dialog (Ask AI,
 * Search AI): it must sit above that dialog, take the focus (its search box is
 * usable), close alone on Escape or its X "Close", and hand the focus back to
 * the dialog — which stays open.
 *
 * The citing dialog here is a stand-in that calls `openPdfViewer` exactly the way
 * `AskAiDialog.openManualAt` does (`{ type: 'url' }` + `initialPage`); the real
 * AskAiDialog reveals its sources through an async provider and a typewriter,
 * which would make this a timing test. The PDF is the demo manual from public/.
 */

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
vi.setConfig({ testTimeout: 30_000 });
import { useState, createElement } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { userEvent } from 'vitest/browser';
import { Button, Dialog, DialogContent, DialogTitle } from '@mui/material';
import { ThemeProvider } from '@mui/material/styles';
import { rvDarkTheme } from '../../src/core/hmi/theme';
import { closePdfViewer, getPdfViewerState, openPdfViewer } from '../../src/core/hmi/pdf-viewer-store';
import { tooltipRegistry } from '../../src/core/hmi/tooltip/tooltip-registry';
import { _resetWindowStack, stackEntries } from '../../src/core/hmi/window-stack';
import { FloatingPanel } from '../../src/core/hmi/FloatingPanel';
import { commandRegistry } from '../../src/core/hmi/rv-command-registry';
import type { RVViewer } from '../../src/core/rv-viewer';
import { preloadWindowCommandsForTests } from '../helpers/window-commands';

// The viewer's X, Escape and error click are `ui.panel.close {panelId:'pdf-viewer'}`
// (plan-2578 P4; the opener comes with pdf-viewer-store). The commands need a viewer.
beforeAll(async () => {
  await preloadWindowCommandsForTests();
  commandRegistry.attachViewer({ getPlugin: () => undefined } as unknown as RVViewer);
});
afterAll(() => { commandRegistry.attachViewer(undefined); });

const MANUAL = `${import.meta.env.BASE_URL}pdf/fanuc-crx-educational-cell-manual.pdf`;

function CitingDialog({ onDialogClose }: { onDialogClose: () => void }) {
  const [open, setOpen] = useState(true);
  return (
    <Dialog open={open} onClose={() => { onDialogClose(); setOpen(false); }} aria-labelledby="ask-ai-title">
      <DialogTitle id="ask-ai-title">Ask AI</DialogTitle>
      <DialogContent>
        <Button onClick={() => openPdfViewer('FANUC CRX — Educational Cell Manual', { type: 'url', url: MANUAL }, { initialPage: 2 })}>
          Manual p. 2
        </Button>
      </DialogContent>
    </Dialog>
  );
}

/** The app renders tooltip-registry controllers; the PDF bridge is one of them. */
function Controllers() {
  return <>{tooltipRegistry.getControllers().map((c, i) => createElement(c.component, { key: i }))}</>;
}

function mount(onDialogClose = vi.fn()) {
  render(
    <ThemeProvider theme={rvDarkTheme}>
      <CitingDialog onDialogClose={onDialogClose} />
      <Controllers />
    </ThemeProvider>,
  );
  return onDialogClose;
}

const modalRootOf = (el: Element) => el.closest('.MuiModal-root') as HTMLElement;

afterEach(() => { act(() => closePdfViewer()); cleanup(); _resetWindowStack(); });

describe('PDF child modal over a citing dialog (plan-2578 R2-2)', () => {
  it('opens above the dialog, takes the focus, and its search box is usable', async () => {
    mount();
    const cite = screen.getByRole('button', { name: 'Manual p. 2' });
    await userEvent.click(cite);
    const close = await screen.findByRole('button', { name: 'Close' });
    const pdfRoot = modalRootOf(close);
    // `hidden`: while the child modal is top, MUI marks the parent aria-hidden.
    const dialogRoot = modalRootOf(screen.getByRole('dialog', { name: 'Ask AI', hidden: true }));
    expect(pdfRoot).not.toBe(dialogRoot);
    // Same modal band; the child was mounted later, so it paints above its parent.
    expect(Number(getComputedStyle(pdfRoot).zIndex)).toBeGreaterThanOrEqual(Number(getComputedStyle(dialogRoot).zIndex));
    expect(pdfRoot.compareDocumentPosition(dialogRoot) & Node.DOCUMENT_POSITION_PRECEDING).toBeTruthy();
    const r = close.getBoundingClientRect();
    expect(pdfRoot.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2))).toBe(true);
    // Focus moved into the PDF viewer (MUI takes it on open).
    expect(pdfRoot.contains(document.activeElement)).toBe(true);

    // Once the document has pages, the search box opens and takes typing.
    const searchToggle = await screen.findByTitle('Search document', {}, { timeout: 20_000 });
    await userEvent.click(searchToggle);
    const search = screen.getByPlaceholderText('Search document…');
    await userEvent.type(search, 'payload');
    expect((search as HTMLInputElement).value).toBe('payload');
    expect(document.activeElement).toBe(search);

    // Escape in the search box closes the search only (local consumer), not the viewer.
    await userEvent.keyboard('{Escape}');
    expect(getPdfViewerState().open).toBe(true);
    expect(screen.queryByPlaceholderText('Search document…')).toBeNull();
  });

  it('Escape closes only the PDF viewer and hands the focus back to the dialog', async () => {
    const onDialogClose = mount();
    const cite = screen.getByRole('button', { name: 'Manual p. 2' });
    await userEvent.click(cite);
    await screen.findByRole('button', { name: 'Close' });
    await userEvent.keyboard('{Escape}');
    await waitFor(() => expect(getPdfViewerState().open).toBe(false));
    expect(onDialogClose).not.toHaveBeenCalled();
    expect(screen.getByRole('dialog', { name: 'Ask AI' })).toBeTruthy();
    await waitFor(() => expect(document.activeElement).toBe(cite));
  });

  it('two Escapes after searching, a floating window underneath: search, then the viewer — never the window (Codex P2-1)', async () => {
    const panelClose = vi.fn();
    render(
      <ThemeProvider theme={rvDarkTheme}>
        <FloatingPanel open title="Panel" panelId="pdf-escape-test" role="dialog" aria-label="Panel"
          anchorToClick={false} persistGeometry={false} onClose={panelClose}>
          <div>panel body</div>
        </FloatingPanel>
        <Controllers />
      </ThemeProvider>,
    );
    act(() => openPdfViewer('FANUC CRX — Educational Cell Manual', { type: 'url', url: MANUAL }, { initialPage: 2 }));
    const searchToggle = await screen.findByTitle('Search document', {}, { timeout: 20_000 });
    await userEvent.click(searchToggle);
    await userEvent.type(screen.getByPlaceholderText('Search document…'), 'payload');

    // First Escape: the search closes, the focus goes to the toggle and stays in the viewer.
    await userEvent.keyboard('{Escape}');
    expect(screen.queryByPlaceholderText('Search document…')).toBeNull();
    expect(getPdfViewerState().open).toBe(true);
    await waitFor(() => expect(document.activeElement).toBe(screen.getByTitle('Search document')));
    expect(panelClose).not.toHaveBeenCalled();

    // Second Escape: the viewer closes, the floating window beneath stays.
    await userEvent.keyboard('{Escape}');
    await waitFor(() => expect(getPdfViewerState().open).toBe(false));
    expect(panelClose).not.toHaveBeenCalled();

    // Third Escape: now the window is the top of the stack.
    await userEvent.keyboard('{Escape}');
    expect(panelClose).toHaveBeenCalledOnce();
  });

  it('with the focus outside the viewer, Escape still closes the viewer and not the window beneath (defensive entry)', async () => {
    const panelClose = vi.fn();
    render(
      <ThemeProvider theme={rvDarkTheme}>
        <FloatingPanel open title="Panel" panelId="pdf-escape-test-2" role="dialog" aria-label="Panel"
          anchorToClick={false} persistGeometry={false} onClose={panelClose}>
          <div>panel body</div>
        </FloatingPanel>
        <Controllers />
      </ThemeProvider>,
    );
    act(() => openPdfViewer('FANUC CRX — Educational Cell Manual', { type: 'url', url: MANUAL }, { initialPage: 2 }));
    await screen.findByTitle('Open in new tab');
    expect(stackEntries().map((e) => e.id)).toContain('pdf-viewer');
    // An Escape dispatched outside every modal (focus lost to the body).
    act(() => { document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })); });
    await waitFor(() => expect(getPdfViewerState().open).toBe(false));
    expect(panelClose).not.toHaveBeenCalled();
    expect(stackEntries().map((e) => e.id)).not.toContain('pdf-viewer');
  });

  it('the X "Close" closes only the PDF viewer, the dialog stays and gets the focus back', async () => {
    const onDialogClose = mount();
    const cite = screen.getByRole('button', { name: 'Manual p. 2' });
    await userEvent.click(cite);
    fireEvent.click(await screen.findByRole('button', { name: 'Close' }));
    await waitFor(() => expect(getPdfViewerState().open).toBe(false));
    expect(onDialogClose).not.toHaveBeenCalled();
    expect(screen.getByRole('dialog', { name: 'Ask AI' })).toBeTruthy();
    await waitFor(() => expect(document.activeElement).toBe(cite));
  });
});
