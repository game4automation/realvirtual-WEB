// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { userEvent } from 'vitest/browser';
import { GPUWarningBanner } from '../src/core/hmi/GPUWarningBanner';
import { FLOATING_TOP_MARGIN } from '../src/core/hmi/layout-constants';
import { RVViewerProvider } from '../src/hooks/use-viewer';
import { analyzeGPU, type GPUAnalysis } from '../src/core/engine/rv-gpu-info';
import type { RVViewer } from '../src/core/rv-viewer';

// The insets come from the viewer's panel managers; the banner only needs the numbers.
const insets = vi.hoisted(() => ({ left: 0, right: 0, top: 0 }));
vi.mock('../src/hooks/use-viewport-insets', () => ({ useViewportInsets: () => insets }));

const WARNING_KEY = 'rv-gpu-warning-dismissed';
const CRITICAL_KEY = 'rv-gpu-critical-dismissed';

const critical = analyzeGPU({ backend: 'webgl', active: { vendor: 'Google', renderer: 'Google SwiftShader' } });
const warning = analyzeGPU({ backend: 'webgl', active: { vendor: 'Intel', renderer: 'Intel(R) UHD Graphics 630' } });

function mount(analysis: GPUAnalysis) {
  const viewer = { getGPUAnalysis: () => analysis } as unknown as RVViewer;
  return render(<RVViewerProvider value={viewer}><GPUWarningBanner /></RVViewerProvider>);
}

beforeEach(() => { Object.assign(insets, { left: 0, right: 0, top: 0 }); sessionStorage.removeItem(WARNING_KEY); sessionStorage.removeItem(CRITICAL_KEY); });
afterEach(() => { cleanup(); sessionStorage.removeItem(WARNING_KEY); sessionStorage.removeItem(CRITICAL_KEY); });

describe('GPUWarningBanner', () => {
  it('classifies the two fixtures as expected', () => {
    expect(critical.severity).toBe('critical');
    expect(warning.severity).toBe('warning');
  });

  it('critical: names the browser setting and the restart in the action text', () => {
    mount(critical);
    const banner = screen.getByTestId('gpu-warning-banner');
    expect(banner.textContent).toContain('Use graphics acceleration when available');
    expect(banner.textContent).toContain('edge://settings/system');
    expect(banner.textContent).toContain('chrome://settings/system');
    expect(banner.textContent).toMatch(/restart the browser/i);
  });

  it('critical: dismiss replaces the banner by the corner status icon, a click shows it again', () => {
    mount(critical);
    fireEvent.click(screen.getByLabelText('Dismiss warning'));
    expect(screen.queryByTestId('gpu-warning-banner')).toBeNull();
    expect(sessionStorage.getItem(CRITICAL_KEY)).toBe('1');
    expect(sessionStorage.getItem(WARNING_KEY)).toBeNull();

    const icon = screen.getByTestId('gpu-critical-status');
    const rect = icon.getBoundingClientRect();
    // top-right corner, not top centre
    expect(rect.top).toBeLessThan(40);
    expect(rect.left).toBeGreaterThan(window.innerWidth * 0.75);

    fireEvent.click(icon);
    expect(screen.getByTestId('gpu-warning-banner')).toBeTruthy();
    expect(screen.queryByTestId('gpu-critical-status')).toBeNull();
    expect(sessionStorage.getItem(CRITICAL_KEY)).toBeNull();
  });

  it('critical: the corner icon is reachable by Tab and reopens the banner with Enter and Space', async () => {
    mount(critical);
    for (const key of ['{Enter}', ' ']) {
      fireEvent.click(screen.getByLabelText('Dismiss warning'));
      expect(screen.queryByTestId('gpu-warning-banner')).toBeNull();
      expect(sessionStorage.getItem(CRITICAL_KEY)).toBe('1');

      const icon = screen.getByTestId('gpu-critical-status');
      expect(screen.getByRole('button', { name: 'Show graphics warning' })).toBe(icon);
      await userEvent.tab();
      expect(document.activeElement).toBe(icon);
      await userEvent.keyboard(key);

      expect(screen.getByTestId('gpu-warning-banner')).toBeTruthy();
      expect(screen.queryByTestId('gpu-critical-status')).toBeNull();
      expect(sessionStorage.getItem(CRITICAL_KEY)).toBeNull();
    }
  });

  it('critical: non-zero viewport insets position the corner icon; the open banner keeps its top-centre place', () => {
    Object.assign(insets, { left: 120, right: 240, top: 40 });
    mount(critical);
    // The open banner is placed as before this change (top 8, centred on the viewport, insets not applied).
    const bannerRect = screen.getByTestId('gpu-warning-banner').getBoundingClientRect();
    expect(bannerRect.top).toBe(8);
    expect(bannerRect.left + bannerRect.width / 2).toBeCloseTo(window.innerWidth / 2, 0);

    fireEvent.click(screen.getByLabelText('Dismiss warning'));
    const iconRect = screen.getByTestId('gpu-critical-status').getBoundingClientRect();
    expect(iconRect.top).toBe(insets.top + FLOATING_TOP_MARGIN);
    expect(window.innerWidth - iconRect.right).toBe(insets.right + FLOATING_TOP_MARGIN);
  });

  it('critical: a dismissal survives a remount in the same session', () => {
    mount(critical);
    fireEvent.click(screen.getByLabelText('Dismiss warning'));
    cleanup();
    mount(critical);
    expect(screen.queryByTestId('gpu-warning-banner')).toBeNull();
    expect(screen.getByTestId('gpu-critical-status')).toBeTruthy();
  });

  it('warning: dismiss hides the banner without a status icon and survives a remount', () => {
    mount(warning);
    expect(screen.getByTestId('gpu-warning-banner')).toBeTruthy();
    fireEvent.click(screen.getByLabelText('Dismiss warning'));
    expect(screen.queryByTestId('gpu-warning-banner')).toBeNull();
    expect(screen.queryByTestId('gpu-critical-status')).toBeNull();
    expect(sessionStorage.getItem(WARNING_KEY)).toBe('1');
    expect(sessionStorage.getItem(CRITICAL_KEY)).toBeNull();
    cleanup();
    mount(warning);
    expect(screen.queryByTestId('gpu-warning-banner')).toBeNull();
  });

  it('the two severities do not share a dismissal', () => {
    sessionStorage.setItem(WARNING_KEY, '1');
    mount(critical);
    expect(screen.getByTestId('gpu-warning-banner')).toBeTruthy();
    cleanup();
    sessionStorage.removeItem(WARNING_KEY);
    sessionStorage.setItem(CRITICAL_KEY, '1');
    mount(warning);
    expect(screen.getByTestId('gpu-warning-banner')).toBeTruthy();
  });
});
