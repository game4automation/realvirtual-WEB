// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, describe, expect, it } from 'vitest';
import { getMuSource } from '../src/core/engine/rv-source';
import { getProblems, resetProblemsForTests } from '../src/core/hmi/problems-store';
import { stringSignalDemo, STRING_SIGNAL_DEMO_PROGRAM } from './helpers/string-signal-demo';

const demos: ReturnType<typeof stringSignalDemo>[] = [];
afterEach(() => {
  for (const demo of demos.splice(0).reverse()) demo.dispose();
  resetProblemsForTests();
});

describe('standalone string signal demo (plan-2370 phase 10)', () => {
  it('carries ST Code through Source MUs, MUDataWriter and BarcodeReader into ScanCode', async () => {
    const demo = stringSignalDemo();
    demos.push(demo);
    const { signalStore, runner } = demo;
    const diagnostics = await runner.deploy(STRING_SIGNAL_DEMO_PROGRAM);
    expect(diagnostics.filter(diagnostic => diagnostic.severity === 'error')).toEqual([]);
    await runner.run();

    const seenIds = new Set<number>();
    const scanned: string[] = [];
    // Include the transition from single to double digits, with a fresh MU each time.
    for (let n = 1; n <= 12; n++) {
      signalStore.set('Generate', true);
      demo.tick();
      signalStore.set('Generate', false);
      expect(demo.manager.mus).toHaveLength(1);
      const mu = demo.manager.mus[0];
      expect(getMuSource(mu)).toBe(demo.source);
      expect(seenIds.has(mu.id)).toBe(false);
      seenIds.add(mu.id);
      expect(demo.data.get(mu.id, 'Barcode')).toBe('');

      let writes = 0;
      const off = signalStore.subscribe('Written', value => { if (value === true) writes++; });
      try {
        // Bounded simulation-time wait: source-to-scanner travel plus ReadTime.
        for (let tick = 0; tick < 180 && signalStore.getInt('ReadCount') < n; tick++) demo.tick();
        expect(runner.state).toBe('running');
        expect(demo.source.Created).toBe(n);
        expect(writes).toBe(1);
        expect(signalStore.getInt('ReadCount')).toBe(n);
        expect(signalStore.getBool('ReadOK')).toBe(true);
        expect(signalStore.getBool('NoRead')).toBe(false);
        expect(demo.scanSensor.occupiedMU).toBe(mu);
        expect(signalStore.getText('Code')).toBe(`P-${n}`);
        expect(demo.data.get(mu.id, 'Barcode')).toBe(`P-${n}`);
        // Macro assertions currently cover geometry only (gap/contact).
        expect(signalStore.getText('ScanCode')).toBe(signalStore.getText('Code'));
        scanned.push(signalStore.getText('ScanCode'));

        // The next real ST scan consumes the BarcodeReader's PLCInputText.
        demo.tick();
        expect(runner.watch().get('ScanCode')).toBe(`P-${n}`);
        // Let the real sink consume this MU before requesting the next one.
        for (let tick = 0; tick < 120 && demo.manager.mus.length > 0; tick++) demo.tick();
        expect(demo.manager.mus).toHaveLength(0);
        expect(demo.data.get(mu.id, 'Barcode')).toBeUndefined();
      } finally {
        off();
      }
    }
    expect(scanned).toEqual(Array.from({ length: 12 }, (_, i) => `P-${i + 1}`));
    expect(seenIds.size).toBe(12);
    expect(getProblems().filter(problem => problem.severity === 'error' || problem.severity === 'warning')).toEqual([]);
  });
});
