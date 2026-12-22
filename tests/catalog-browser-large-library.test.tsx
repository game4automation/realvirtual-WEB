// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import {
  CatalogBrowser, CHIP_ROW_MAX_HEIGHT, GRID_MIN_HEIGHT_PX, chipShortLabel,
} from '../src/plugins/layout-planner/CatalogBrowser';
import { syntheticLibraryCatalog, syntheticLibraryChips } from './helpers/synthetic-library-catalog';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('chipShortLabel', () => {
  it.each([
    ['a/b/c', 'c'],
    ['a', 'a'],
    ['a/b/', 'b'],
    ['/a//b///', 'b'],
    ['DES Simulation', 'DES Simulation'],
    ['///', '///'],
    ['', ''],
  ])('shortens "%s" to "%s"', (label, expected) => {
    expect(chipShortLabel({ key: 'original-key', label, count: 1 })).toBe(expected);
  });
});

const entries = syntheticLibraryCatalog();
const chips = syntheticLibraryChips(entries);

function browser(selectedChip: string | null) {
  return (
    <div style={{ display: 'flex', width: 280, height: 400 }}>
      <CatalogBrowser
        searchText=""
        onSearchChange={() => {}}
        chips={chips}
        totalCount={entries.length}
        selectedChip={selectedChip}
        onSelectChip={() => {}}
      >
        <div>Sample card</div>
      </CatalogBrowser>
    </div>
  );
}

describe('CatalogBrowser with a large library', () => {
  it('keeps search above the scrolling chips and reserves the first card row', () => {
    render(browser(null));
    const search = screen.getByRole('textbox');
    const row = screen.getByText('All (4600)').closest('.MuiChip-root')!.parentElement!;
    expect(row.children.length).toBeGreaterThan(130);
    expect(search.compareDocumentPosition(row) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(row.classList.contains('rv-scroll')).toBe(true);
    const style = getComputedStyle(row);
    expect(CHIP_ROW_MAX_HEIGHT).toBe('min(72px, 12vh)');
    expect(parseFloat(style.maxHeight)).toBeCloseTo(Math.min(72, window.innerHeight * 0.12));
    expect(style.overflowY).toBe('auto');
    expect(style.overflowX).toBe('hidden');
    const grid = screen.getByText('Sample card').closest('.rv-scroll')!;
    expect(GRID_MIN_HEIGHT_PX).toBe(120);
    expect(getComputedStyle(grid).minHeight).toBe(`${GRID_MIN_HEIGHT_PX}px`);
  });

  it('exposes the full path only on shortened chips and retains the count', () => {
    render(browser(null));
    const folder = chips.find(chip => chip.label === 'Antriebe/Servo/AM8000')!;
    const control = screen.getByLabelText(folder.label);
    expect(control.textContent).toBe(`AM8000 (${folder.count})`);
    const plain = screen.getByText(/^Antriebe \(\d+\)$/).closest('.MuiChip-root')!;
    expect(plain.hasAttribute('aria-label')).toBe(false);
  });

  it('scrolls the selected chip and then All into view', () => {
    const { rerender } = render(browser(null));
    const scroll = vi.spyOn(HTMLElement.prototype, 'scrollIntoView').mockImplementation(() => {});
    const last = chips[chips.length - 1];
    rerender(browser(last.key));
    expect(scroll).toHaveBeenCalledWith({ block: 'nearest', inline: 'nearest' });
    expect(scroll.mock.contexts[0]).toBe(screen.getByLabelText(last.label));

    scroll.mockClear();
    rerender(browser(null));
    expect(scroll.mock.contexts[0]).toBe(screen.getByText('All (4600)').closest('.MuiChip-root'));
  });
});
