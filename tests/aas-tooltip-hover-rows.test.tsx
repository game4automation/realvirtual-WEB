// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * The HOVER AAS tooltip shows Manufacturer Name and Manufacturer Order Code
 * (Thomas 2026-11-09); the pinned tooltip keeps every nameplate row. A nameplate
 * carrying neither falls back to the first rows. The archive is mocked: the
 * rule under test is the row choice, not the AASX reader.
 */

import { describe, it, expect, vi, afterEach } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { ThemeProvider } from '@mui/material/styles';
import { rvDarkTheme } from '../src/core/hmi/theme';
import type { AasParsedData } from '../src/plugins/aas-link-parser';

const AAS_ID = 'urn:test:cylinder';
let nameplate: AasParsedData['nameplate'] = [];

vi.mock('../src/core/aas/rv-aas-source', async (orig) => {
  const actual = await orig<typeof import('../src/core/aas/rv-aas-source')>();
  const source = { key: 'test', revision: 0 };
  return {
    ...actual,
    getActiveAasSource: () => source,
    lookupAas: async () => ({ source, entry: { file: 'c.aasx', idShort: 'Cylinder' } }),
  };
});

vi.mock('../src/plugins/aas-link-parser', async (orig) => {
  const actual = await orig<typeof import('../src/plugins/aas-link-parser')>();
  return {
    ...actual,
    loadAasDetail: async (): Promise<AasParsedData> => ({
      aasId: AAS_ID, idShort: 'Cylinder', nameplate, technicalData: [{ label: 'Stroke', value: '50 mm' }], documents: [],
    }),
  };
});

const { AasTooltipContent } = await import('../src/plugins/aas-link-plugin');

function renderTip(isPinned: boolean) {
  render(
    <ThemeProvider theme={rvDarkTheme}>
      <AasTooltipContent
        data={{ type: 'aas', aasId: AAS_ID, description: 'Cylinder', resolution: 'resolved' } as never}
        isPinned={isPinned}
        viewer={{ getPlugin: () => null, selectionManager: { clear: vi.fn() } } as never}
      />
    </ThemeProvider>,
  );
}

afterEach(() => cleanup());

describe('AAS tooltip hover rows', () => {
  const full = [
    { label: 'URI Of The Product', value: 'https://example.com/p/1' },
    { label: 'Manufacturer Name', value: 'Example GmbH' },
    { label: 'Manufacturer Product Designation', value: 'Cylinder DSNU' },
    { label: 'Manufacturer Order Code', value: '19185' },
  ];

  it('hover shows only Manufacturer Name and Manufacturer Order Code', async () => {
    nameplate = full;
    renderTip(false);
    expect(await screen.findByText('Example GmbH')).toBeInTheDocument();
    expect(screen.getByText('19185')).toBeInTheDocument();
    expect(screen.queryByText('Cylinder DSNU')).not.toBeInTheDocument();
    expect(screen.queryByText('50 mm')).not.toBeInTheDocument();
  });

  it('pinned keeps every row', async () => {
    nameplate = full;
    renderTip(true);
    expect(await screen.findByText('Cylinder DSNU')).toBeInTheDocument();
    expect(screen.getByText('50 mm')).toBeInTheDocument();
  });

  it('hover falls back to the first rows without either label', async () => {
    nameplate = [{ label: 'Serial Number', value: 'SN-42' }];
    renderTip(false);
    expect(await screen.findByText('SN-42')).toBeInTheDocument();
    expect(screen.getByText('50 mm')).toBeInTheDocument();
  });
});
