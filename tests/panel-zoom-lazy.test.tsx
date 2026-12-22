// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * The zoom body (`panel-zoom-body`) is loaded on demand: a floating window that
 * is not zoomable never reaches it (static guard: panel-zoom-lazy.node.test.ts), a
 * zoomable one loads it on mount and its handles appear with it, after the first render.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render } from '@testing-library/react';
import { ThemeProvider } from '@mui/material/styles';
import { FloatingPanel } from '../src/core/hmi/FloatingPanel';
import { rvDarkTheme } from '../src/core/hmi/theme';

vi.mock('../src/hooks/use-mobile-layout', async (importOriginal) => ({
  ...await importOriginal<typeof import('../src/hooks/use-mobile-layout')>(),
  useMobileLayout: () => false,
}));

vi.mock('../src/core/hmi/panel-anchor-store', async (importOriginal) => ({
  ...await importOriginal<typeof import('../src/core/hmi/panel-anchor-store')>(),
  getRecentAnchorPoint: () => null,
}));

afterEach(() => { cleanup(); });

describe('lazy zoom body', () => {
  it('a window that is not zoomable gets no zoom machinery', async () => {
    render(
      <ThemeProvider theme={rvDarkTheme}>
        <FloatingPanel open closable={false} title="Plain" panelId="lazy-plain" defaultPosition={{ x: 100, y: 100 }}>
          <div>x</div>
        </FloatingPanel>
      </ThemeProvider>,
    );
    await vi.waitFor(() => expect(document.querySelectorAll('[data-resize-dir]')).toHaveLength(8));
    // No zoom machinery: no zoom wrapper, and (source guard) no way to reach the module.
    expect(document.querySelector('[data-zoom-box]')).toBeNull();
  });

  it('a zoomable window loads the body after first render; its handles come with it', async () => {
    render(
      <ThemeProvider theme={rvDarkTheme}>
        <FloatingPanel
          open closable={false} autoHeight resizable={false} zoomable={{ base: 200, min: 0.8, max: 1.2 }}
          title="Zoom" panelId="lazy-zoom" defaultPosition={{ x: 100, y: 100 }} defaultWidth={200}
        >
          <div style={{ height: 100 }}>x</div>
        </FloatingPanel>
      </ThemeProvider>,
    );
    // First render: the content is there (a remembered factor applies at once), the handles are not.
    expect(document.querySelector('[data-zoom-box]')).not.toBeNull();
    expect(document.querySelector('[data-resize-dir]')).toBeNull();
    await vi.waitFor(() => expect(document.querySelector('[data-resize-dir="se"]')).not.toBeNull(), { timeout: 15000 });
  });
});
