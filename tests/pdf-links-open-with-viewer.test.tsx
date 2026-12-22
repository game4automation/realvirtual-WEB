// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * Every PDF link of the standard demo opens the document viewer on a REAL click
 * (vitest browser `userEvent`: pointer events through the DOM, not a direct call).
 *
 * Regression 6.11.0–6.11.2: plan-2578 P4 made `togglePdfDocument` a view of
 * `ui.panel.toggle`, which refuses without a viewer ("No viewer", invisible) —
 * the AAS documents, the SYST-320 "see manual" link, the Ask-AI manual and the
 * search-AI sources passed none, so the click did nothing. The real PDF store and
 * the real command run here; only the viewer is a stub. The AAS documents are
 * covered in aas-plugin-availability.test.tsx (they take the plugin's viewer).
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { cleanup, render, screen } from '@testing-library/react';
import { ThemeProvider } from '@mui/material/styles';
import type { ReactNode } from 'react';
import { rvDarkTheme } from '../src/core/hmi/theme';
import { RVViewerProvider } from '../src/hooks/use-viewer';
import { LeftPanelManager } from '../src/core/hmi/left-panel-manager';
import type { RVViewer } from '../src/core/rv-viewer';
import { closePdfViewer, getPdfViewerState } from '../src/core/hmi/pdf-viewer-store';
import { RobotContactForceAlarm } from '../src/plugins/demo/robot-alarm/RobotContactForceAlarm';
import { AskAiDialog } from '../src/plugins/demo/robot-alarm/AskAiDialog';
import { SYST_320_SCENARIO } from '../src/plugins/demo/robot-alarm/alarm-seed-data';
import { SearchAiDialog } from '../src/core/hmi/SearchAiDialog';
import { resetAiSearch, runAiSearch } from '../src/core/hmi/search-ai-store';
import { registerSearchDiagnoseProvider } from '../src/plugins/diagnose/search-diagnose-registry';

const MANUAL_TITLE = 'FANUC CRX — Educational Cell Manual';

function stubViewer(): RVViewer {
  return {
    leftPanelManager: new LeftPanelManager(), getPlugin: () => undefined, registry: null,
    documentOpenId: 1, currentModelRoot: null, on: () => () => {},
    // TileCard (alarm card) highlights its part on hover.
    highlightByPath: () => {}, clearHighlight: () => {}, filterDrives: () => [],
  } as unknown as RVViewer;
}

function renderIn(viewer: RVViewer, ui: ReactNode) {
  return render(
    <ThemeProvider theme={rvDarkTheme}>
      <RVViewerProvider value={viewer}>{ui}</RVViewerProvider>
    </ThemeProvider>,
  );
}

let unregister: (() => void) | undefined;
afterEach(() => {
  closePdfViewer();
  cleanup();
  resetAiSearch();
  unregister?.();
  unregister = undefined;
  vi.restoreAllMocks();
});

/** The click opened the viewer on that document. */
async function expectOpened(title: string) {
  await vi.waitFor(() => expect(getPdfViewerState()).toMatchObject({ open: true, title }), { timeout: 5_000 });
}

describe('demo PDF links open the document viewer on a real click', () => {
  it('SYST-320 alarm card "see manual"', async () => {
    const viewer = stubViewer();
    renderIn(viewer, <RobotContactForceAlarm viewer={viewer} />);
    await userEvent.click(await screen.findByText('see manual'));
    await expectOpened(MANUAL_TITLE);
  });

  it('Ask-AI dialog "Open manual"', async () => {
    renderIn(stubViewer(), <AskAiDialog alarm={SYST_320_SCENARIO} open onClose={() => {}} onOpenHistory={() => {}} />);
    await userEvent.click(await screen.findByRole('button', { name: 'Open manual' }));
    await expectOpened(MANUAL_TITLE);
  });

  it('search-AI answer source', async () => {
    unregister = registerSearchDiagnoseProvider({
      diagnose: async () => ({ cause: 'Contact stop', remedy: '', sources: [{ title: 'Cell manual', url: '/pdf/manual.pdf', page: 3 }] }),
    });
    runAiSearch('Why did the robot stop?');
    await new Promise((resolve) => setTimeout(resolve, 0));
    renderIn(stubViewer(), <SearchAiDialog open onClose={() => {}} />);
    await userEvent.click(await screen.findByRole('button', { name: /Cell manual/ }, { timeout: 10_000 }));
    await expectOpened('Cell manual');
  });
});
