// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, describe, expect, it } from 'vitest';
import { page } from 'vitest/browser';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { CssBaseline, ThemeProvider } from '@mui/material';
import { rvDarkTheme } from '../../src/core/hmi/theme';
import { registerLibrarySourceProvider, type LibrarySource } from '../../src/core/library/library-source-registry';
import type { LibraryCatalogEntry } from '../../src/core/library/library-types';
import type { RVViewer } from '../../src/core/rv-viewer';
import { RVViewerProvider } from '../../src/hooks/use-viewer';
import { LayoutLibraryPanel } from '../../src/plugins/layout-planner/LayoutLibraryPanel';
import { syntheticLibraryCatalog, syntheticLibraryChips } from '../helpers/synthetic-library-catalog';

const originalViewport = { width: window.innerWidth, height: window.innerHeight };
const entries = syntheticLibraryCatalog();
let unregister: (() => void) | undefined;

afterEach(async () => {
  cleanup();
  unregister?.();
  unregister = undefined;
  await page.viewport(originalViewport.width, originalViewport.height);
});

function catalogSource(parts: LibraryCatalogEntry[]): LibrarySource {
  return {
    id: 'https://example.test/catalog.json', label: 'Large library', kind: 'url',
    location: 'hosted', writable: false, loaded: true,
    listEntries: () => parts,
    getEntry: id => parts.find(entry => entry.id === id) ?? null,
    resolveAsset: async () => ({ url: 'blob:part' }),
  };
}

function mountPanel() {
  const source = catalogSource(entries);
  unregister = registerLibrarySourceProvider({
    id: 'global', listSources: () => [source], subscribe: () => () => {},
  });
  const dock = { right: { activePanel: 'layout-planner', activePanelWidth: 280 } };
  // One placed object keeps the real footer in the available-height calculation.
  const snapshot = { activeTabUrl: source.id, placed: [{ id: 'placed' }], placementMode: null, preparingEntryIds: [] };
  const plugin = {
    store: { subscribe: () => () => {}, getSnapshot: () => snapshot },
    prefetchEntry: () => {},
  };
  const viewer = {
    leftPanelManager: { subscribe: () => () => {}, getSnapshot: () => dock },
    getPlugin: (id: string) => id === 'layout-planner' ? plugin : undefined,
  };
  return render(
    <ThemeProvider theme={rvDarkTheme}>
      <CssBaseline />
      <RVViewerProvider value={viewer as unknown as RVViewer}>
        <LayoutLibraryPanel />
      </RVViewerProvider>
    </ThemeProvider>,
  );
}

// Intersect with the viewport and every clipping ancestor, including the
// panel body above the footer. The grid's own minimum height is insufficient.
function visibleHeight(element: HTMLElement): number {
  const rect = element.getBoundingClientRect();
  let top = Math.max(0, rect.top);
  let bottom = Math.min(window.innerHeight, rect.bottom);
  let left = Math.max(0, rect.left);
  let right = Math.min(window.innerWidth, rect.right);
  for (let parent = element.parentElement; parent; parent = parent.parentElement) {
    const style = getComputedStyle(parent);
    const bounds = parent.getBoundingClientRect();
    if (style.overflowY !== 'visible') {
      top = Math.max(top, bounds.top);
      bottom = Math.min(bottom, bounds.bottom);
    }
    if (style.overflowX !== 'visible') {
      left = Math.max(left, bounds.left);
      right = Math.min(right, bounds.right);
    }
  }
  return right > left ? Math.max(0, bottom - top) : 0;
}

function expectVisible(element: HTMLElement, allowScroll = false) {
  const height = element.getBoundingClientRect().height;
  expect(height).toBeGreaterThan(0);
  if (allowScroll && visibleHeight(element) < height) {
    // scrollIntoView can move overflow:hidden ancestors that a user cannot scroll.
    for (let parent = element.parentElement; parent; parent = parent.parentElement) {
      if (!['auto', 'scroll'].includes(getComputedStyle(parent).overflowY)) continue;
      parent.scrollTop += element.getBoundingClientRect().top - parent.getBoundingClientRect().top;
    }
  }
  expect(visibleHeight(element)).toBeGreaterThanOrEqual(height - 1);
}

describe('Library window with 4,600 parts', () => {
  it.each([600, 480])('keeps search and parts reachable at 1280 × %i with a footer', async height => {
    await page.viewport(1280, height);
    mountPanel();
    const search = screen.getByPlaceholderText('Search...');
    const panel = search.closest<HTMLElement>('[data-left-panel="right"]')!;
    expect(panel.getBoundingClientRect().width).toBe(280);
    expectVisible(within(panel).getByTestId('library-area-badge'));
    expectVisible(within(panel).getByText('1 object placed'));
    expectVisible(search, height === 480);

    const row = within(panel).getByText('All (4600)').closest<HTMLElement>('.rv-scroll')!;
    expectVisible(row);
    expect(row.getBoundingClientRect().height).toBeLessThanOrEqual(72);
    expect(row.scrollHeight).toBeGreaterThan(row.clientHeight);

    const first = within(panel).getByText(entries[0].name).closest<HTMLElement>('[role="button"]')!;
    const grid = first.closest<HTMLElement>('.rv-scroll')!;
    if (height === 600) expect(visibleHeight(grid)).toBeGreaterThanOrEqual(120);
    expectVisible(first, height === 480);

    const chips = syntheticLibraryChips(entries);
    const last = chips[chips.length - 1];
    const chip = within(row).getByLabelText(last.label);
    chip.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    expect(row.scrollTop).toBeGreaterThan(0);
    expectVisible(chip);
    fireEvent.click(chip);

    const matches = entries.filter(entry => entry.collections?.includes(last.key));
    expect(matches.length).toBe(last.count);
    const labels = within(grid).getAllByText(/^Part \d+$/);
    expect(labels.map(label => label.textContent)).toEqual(matches.map(entry => entry.name));
    expectVisible(labels[0].closest<HTMLElement>('[role="button"]')!, height === 480);
  });

  it('keeps the horizontal mobile strip without filter chips at 390 × 844', async () => {
    await page.viewport(390, 844);
    const { container } = mountPanel();
    expect(screen.getByLabelText('Library menu')).toBeTruthy();
    expect(screen.getByText('Tap a part, then tap the scene to place')).toBeTruthy();
    const strip = screen.getByText(entries[0].name).closest<HTMLElement>('.rv-scroll')!;
    expect(getComputedStyle(strip).overflowX).toBe('auto');
    expect(strip.scrollWidth).toBeGreaterThan(strip.clientWidth);
    expect(container.querySelector('.MuiChip-root')).toBeNull();
    expect(screen.queryByPlaceholderText('Search...')).toBeNull();
  });
});
