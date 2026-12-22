// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2701 F6 — `FloatingPanel.footer`, like `LeftPanel.footer`: rendered below the
 * content area, outside its scroll container (it stays put while the content scrolls),
 * with a hairline on top, and hidden while the panel is collapsed. A panel without a
 * footer renders none.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { ThemeProvider } from '@mui/material/styles';
import { FloatingPanel } from '../src/core/hmi/FloatingPanel';
import { rvDarkTheme } from '../src/core/hmi/theme';
import { AddActionButton } from '../src/core/hmi/rv-add-action-button';

vi.mock('../src/core/hmi/panel-anchor-store', async (importOriginal) => ({
  ...await importOriginal<typeof import('../src/core/hmi/panel-anchor-store')>(),
  getRecentAnchorPoint: () => null,
}));

afterEach(cleanup);

function mount(props: Partial<React.ComponentProps<typeof FloatingPanel>> = {}) {
  return render(
    <ThemeProvider theme={rvDarkTheme}>
      <FloatingPanel open onClose={() => {}} title="Footer Panel" panelId="footer-test-panel"
        defaultHeight={200} {...props}>
        <div data-testid="panel-content" style={{ height: 1000 }}>long content</div>
      </FloatingPanel>
    </ThemeProvider>,
  );
}

describe('FloatingPanel footer (plan-2701 F6)', () => {
  it('renders the footer below the content, outside the scroll area, with a hairline', () => {
    mount({ footer: <AddActionButton label="Add agent" onClick={() => {}} /> });
    const footer = screen.getByTestId('floating-panel-footer');
    const content = screen.getByTestId('panel-content');
    const scroller = content.parentElement!;
    expect(getComputedStyle(scroller).overflowY).toBe('auto');
    expect(scroller.contains(footer)).toBe(false);
    // Below the content in document order.
    expect(content.compareDocumentPosition(footer) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(parseFloat(getComputedStyle(footer).borderTopWidth)).toBeGreaterThan(0);
    expect(getComputedStyle(footer).flexShrink).toBe('0');
    // Scrolling the content does not move the footer out of the panel.
    const before = footer.getBoundingClientRect().top;
    scroller.scrollTop = 400;
    fireEvent.scroll(scroller);
    expect(footer.getBoundingClientRect().top).toBe(before);
    expect(screen.getByRole('button', { name: 'Add agent' })).toBeTruthy();
  });

  it('renders no footer without the prop', () => {
    mount();
    expect(screen.queryByTestId('floating-panel-footer')).toBeNull();
  });

  it('hides the footer while collapsed', () => {
    mount({ collapsible: true, defaultCollapsed: true, footer: <span>footer</span> });
    expect(screen.queryByTestId('floating-panel-footer')).toBeNull();
  });
});
