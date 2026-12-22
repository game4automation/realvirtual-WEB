// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { readFileSync, writeFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { emitGoldenFiles, normalizeGolden } from './helpers/robot-program-golden';
import { emitFramedGoldenFiles } from './helpers/robot-program-frame-golden';

describe('ABB and SEW fixed path golden files (Web regression, not Unity parity)', () => {
  it('matches both vendors in axis and Cartesian mode', async () => {
    const files = await emitGoldenFiles();
    expect(Object.keys(files)).toHaveLength(4);
    for (const [name, actual] of Object.entries(files)) {
      const path = new URL(`./fixtures/robot-program/${name}`, import.meta.url);
      if (process.env.RV_UPDATE_ROBOT_PROGRAM_GOLDENS === '1') writeFileSync(path, actual);
      expect(actual, name).toBe(normalizeGolden(readFileSync(path, 'utf8')));
    }
  });

  it('matches the new ABB work object and SEW baked-frame golden pair', async () => {
    const files = await emitFramedGoldenFiles();
    expect(Object.keys(files)).toHaveLength(2);
    for (const [name, actual] of Object.entries(files)) {
      const path = new URL(`./fixtures/robot-program/${name}`, import.meta.url);
      if (process.env.RV_UPDATE_ROBOT_PROGRAM_GOLDENS === '1') writeFileSync(path, actual);
      expect(actual, name).toBe(normalizeGolden(readFileSync(path, 'utf8')));
    }
  });
});
