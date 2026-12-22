// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ABBRapidPostProcessor } from '../src/core/robot-program/vendors/rv-abb-rapid';
import { SewSrlPrgPostProcessor } from '../src/core/robot-program/vendors/rv-sew-srlprg';
import { exportCases, exportProgram, observeExport } from './helpers/robotics-phase0-export';

for (const [vendor, factory] of Object.entries({ abb: () => new ABBRapidPostProcessor(),
  sew: () => new SewSrlPrgPostProcessor({ generatedAt: new Date(2026, 10, 29, 12, 0, 0),
    uuid: '00000000-0000-4000-8000-000000000000', user: 'phase0' }) })) {
  for (const axisBased of [true, false]) describe(`phase0 ${vendor} axisBased=${axisBased}`, () => {
    for (const kind of exportCases) for (const path of ['emit', 'generate'] as const) it(`${kind} ${path}, twice on one processor`, () => {
      const pp = factory(); pp.axisBased = axisBased;
      const observed = observeExport(pp, exportProgram(kind), path);
      const file = resolve(__dirname, `fixtures/robotics-phase0-export/${vendor}-${axisBased}-${kind}-${path}.json`);
      // Only NEW references can be recorded. Existing fixtures never update in a test run.
      if (process.env.RV_PHASE0_RECORD_NEW === '1' && !existsSync(file)) {
        mkdirSync(resolve(file, '..'), { recursive: true }); writeFileSync(file, JSON.stringify(observed, null, 2) + '\n', { flag: 'wx' });
      }
      expect(observed).toEqual(JSON.parse(readFileSync(file, 'utf8')));
    });
  });
}
