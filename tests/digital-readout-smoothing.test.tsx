// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

// DigitalReadout smoothingMs: the SHOWN figure follows the signal through a
// first-order low-pass; the signal value itself (data-signal-value) stays raw.

import { describe, it, expect, afterEach } from 'vitest';
import { render, cleanup, waitFor } from '@testing-library/react';
import { DigitalReadout } from '../src/core/hmi/operator-devices/DigitalReadout';
import { validateOperatorPanelConfig } from '../src/core/hmi/operator-devices/operator-panel-model';

afterEach(() => cleanup());

const shownNumber = () => Number(document.querySelector('[data-part="value"]')!.textContent);
const rawText = () => document.querySelector('[data-part="readout"]')!.getAttribute('data-signal-value');

describe('DigitalReadout smoothingMs', () => {
  it('without smoothing shows the raw value at once', () => {
    const { rerender } = render(<DigitalReadout label="Force" values={[0]} />);
    rerender(<DigitalReadout label="Force" values={[100]} />);
    expect(shownNumber()).toBe(100);
  });

  it('with smoothing approaches a step gradually, the raw value stays immediate', async () => {
    const { rerender } = render(<DigitalReadout label="Force" values={[0]} smoothingMs={300} />);
    await new Promise((r) => setTimeout(r, 50));
    rerender(<DigitalReadout label="Force" values={[100]} smoothingMs={300} />);
    expect(rawText()).toBe('100');
    await new Promise((r) => setTimeout(r, 120));
    const early = shownNumber();
    expect(early).toBeGreaterThan(0);
    expect(early).toBeLessThan(80);
    await waitFor(() => expect(shownNumber()).toBe(100), { timeout: 4000 });
  });

  it('calms a jittering signal: the shown spread is far below the raw spread', async () => {
    const { rerender } = render(<DigitalReadout label="Force" values={[50]} smoothingMs={300} />);
    const shown: number[] = [];
    for (let i = 0; i < 30; i++) {
      rerender(<DigitalReadout label="Force" values={[i % 2 === 0 ? 40 : 60]} smoothingMs={300} />);
      await new Promise((r) => setTimeout(r, 20));
      if (i > 10) shown.push(shownNumber());
    }
    const spread = Math.max(...shown) - Math.min(...shown);
    expect(spread).toBeLessThan(8); // raw spread is 20
  });

  it('validation accepts 0..10000 and rejects a negative time constant', () => {
    const base = { version: 1, buttons: [], selectors: [], estops: [], stackLight: [], status: [] };
    const readout = (smoothingMs: unknown) => ({ ...base, readouts: [{ label: 'F', signal: 'F', row: 1, col: 1, smoothingMs }] });
    const errs = (v: unknown) => validateOperatorPanelConfig(readout(v)).errors.filter((e) => e.includes('smoothingMs'));
    expect(errs(undefined)).toEqual([]);
    expect(errs(0)).toEqual([]);
    expect(errs(300)).toEqual([]);
    expect(errs(-1)).toHaveLength(1);
    expect(errs(20000)).toHaveLength(1);
  });
});
