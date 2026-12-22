// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * Components stats-hub body in Chromium: two rows, Working 10 s / Idle 5 s, no DES runner.
 * The body draws the shared ECharts state chart (same as the DES statistics), so the
 * stack itself is covered by tests/state-stack-chart.node.test.ts; here the chart mounts.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
vi.setConfig({ hookTimeout: 60_000, testTimeout: 30_000 });
import { cleanup, render, screen } from '@testing-library/react';
import { ThemeProvider } from '@mui/material/styles';
import { Object3D } from 'three';
import { rvDarkTheme } from '../../src/core/hmi/theme';
import { StatisticsManager } from '../../src/core/material-flow/rv-statistics-manager';
import { ComponentStatsBody } from '../../src/core/stats/ComponentStatsBody';
import { WAIT_BUDGET_MS } from '../helpers/wait-budget';

afterEach(cleanup);

describe('ComponentStatsBody', () => {
  it('renders the shared state chart for the statistics rows', async () => {
    let t = 0;
    const mgr = new StatisticsManager(() => t, (n) => `Line/${n.name}`);
    const mk = (name: string) => { const o = new Object3D(); o.name = name; return mgr.registerStateRow(o, 'robot'); };
    const rows = [mk('Delta1'), mk('Delta2')];
    for (const r of rows) r.setState('Working');
    t = 10;
    for (const r of rows) r.setState('Idle');
    t = 15;
    // highlighter + selectionManager: the chart calls onDeactivate on unmount (cleanup), which
    // clears the hover highlight and the selection the body made - a real viewer always has both.
    const viewer: any = {
      statisticsManager: mgr, simulationKernel: null,
      highlighter: { highlight: () => {}, clear: () => {} },
      selectionManager: { selectedPaths: [] as string[], select: () => {}, clear: () => {} },
    };
    render(<ThemeProvider theme={rvDarkTheme}><ComponentStatsBody viewer={viewer} active /></ThemeProvider>);
    expect(screen.getByTestId('component-stats')).toBeTruthy();
    // The state chart is a lazy chunk; under a loaded shard it can take longer than vi.waitFor's 1 s default.
    await vi.waitFor(() => expect(document.querySelector('canvas, svg')).not.toBeNull(), { timeout: WAIT_BUDGET_MS });
  });
});
