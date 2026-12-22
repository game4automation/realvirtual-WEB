// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { FeaturesSection } from '../src/core/hmi/settings/DevToolsTab';
import { HelpDiagnosticsTab } from '../src/core/hmi/settings/HelpDiagnosticsTab';
vi.mock('../src/hooks/use-viewer', () => ({ useViewer: () => ({ features: {
  subscribe: () => () => {}, statuses: () => rows,
} }) }));
const rows = [{ id: 'loaded', state: 'active', activation: [], trigger: 'startup', ms: 12, bytes: 2048 }];
afterEach(cleanup);
function expand() { fireEvent.click(screen.getByText('Features')); }
it('renders audience, stages, colors and existing loader columns without duplicate ids', () => {
  render(<FeaturesSection audience="dev" stages={{ loaded: 'beta', future: 'development', released: 'stable' }} />);
  expand();
  expect(screen.getByText('Build audience: dev')).toBeTruthy();
  expect(screen.getByText('Stage')).toBeTruthy();
  for (const [label, color] of [['Development', 'rgb(255, 167, 38)'], ['Beta', 'rgb(79, 195, 247)'], ['Stable', 'rgb(102, 187, 106)']]) {
    expect(getComputedStyle(screen.getByText(label)).color).toBe(color);
  }
  expect(screen.getAllByText('loaded')).toHaveLength(1);
  expect(screen.getAllByText('gate')).toHaveLength(2);
  expect(screen.getByText('12ms')).toBeTruthy();
  expect(screen.getByText('2 KB')).toBeTruthy();
});
it('defaults missing stages to Stable and omits absent development entries', () => {
  render(<FeaturesSection />); expand();
  expect(screen.getByText('Build audience: customer')).toBeTruthy();
  expect(screen.getByText('Stable')).toBeTruthy();
  expect(screen.queryByText('future')).toBeNull();
  expect(screen.queryByText('Development')).toBeNull();
});
it('About content lists beta entries only', () => {
  render(<HelpDiagnosticsTab stages={{ 'beta-gate': 'beta', future: 'development', delivered: 'stable' }} />);
  expect(screen.getByText('Beta features in this build')).toBeTruthy();
  expect(screen.getByText('beta-gate')).toBeTruthy();
  expect(screen.queryByText('future')).toBeNull();
  expect(screen.queryByText('delivered')).toBeNull();
});
it('hides the About beta list when empty', () => {
  render(<HelpDiagnosticsTab />);
  expect(screen.queryByText('Beta features in this build')).toBeNull();
});
