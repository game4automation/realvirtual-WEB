// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { cleanup, render } from '@testing-library/react';
import { ThemeProvider } from '@mui/material/styles';
import Box from '@mui/material/Box';
import type { RVViewer } from '../src/core/rv-viewer';
import type { ConnectInterface } from '../src/core/hmi/connect-store';
import { EXPANDED_IFACE_SX, SignalListView } from '../src/core/hmi/ConnectPanel';
import { rvDarkTheme } from '../src/core/hmi/theme';
import { RVViewerProvider } from '../src/hooks/use-viewer';

const viewerStub = {
  signalStore: null,
  registry: null,
  signalBindingManager: undefined,
} as unknown as RVViewer;

function ifaceWith(count: number): ConnectInterface {
  return {
    id: 'iface-fill',
    type: 'S7',
    enabled: true,
    signals: Array.from({ length: count }, (_, i) => ({
      name: `Sig_${i}`, protocolAddress: `DB1.DBX${i}.0`, type: 'PLCInputBool' as const, record: false,
    })),
  };
}

function panel(height: number, count: number) {
  return (
    <ThemeProvider theme={rvDarkTheme}>
      <RVViewerProvider value={viewerStub}>
        <div data-testid="panel" style={{ height, width: 360, display: 'flex', flexDirection: 'column' }}>
          <Box className="rv-scroll" sx={{ flex: 1, minHeight: 0, overflow: 'auto', display: 'flex', flexDirection: 'column' }}>
            <Box data-testid="card" sx={EXPANDED_IFACE_SX}>
              <Box sx={{ flexShrink: 0, height: 56 }}>card header</Box>
              <SignalListView iface={ifaceWith(count)} overLimitSignals={[]} />
            </Box>
          </Box>
        </div>
      </RVViewerProvider>
    </ThemeProvider>
  );
}

beforeEach(() => localStorage.clear());
afterEach(() => { cleanup(); localStorage.clear(); });

describe('expanded interface fills the panel height', () => {
  for (const height of [900, 600, 420]) {
    it(`signal list scroll area reaches the panel bottom at ${height}px`, () => {
      const { getByTestId } = render(panel(height, 80));
      const scrollers = getByTestId('card').querySelectorAll('.rv-scroll');
      const list = scrollers[scrollers.length - 1] as HTMLElement;
      const bottom = getByTestId('panel').getBoundingClientRect().bottom;
      // list ends at the panel bottom minus the list wrapper's bottom padding (pb: 1 = 8px)
      expect(bottom - list.getBoundingClientRect().bottom).toBeLessThanOrEqual(10);
      expect(list.scrollHeight).toBeGreaterThan(list.clientHeight);
    });
  }

  it('a short list still fills the card down to the panel bottom', () => {
    const { getByTestId } = render(panel(900, 3));
    const card = getByTestId('card').getBoundingClientRect();
    const bottom = getByTestId('panel').getBoundingClientRect().bottom;
    expect(bottom - card.bottom).toBeLessThanOrEqual(1);
  });
});
