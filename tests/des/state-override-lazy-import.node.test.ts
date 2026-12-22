// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * The state override (rv-state-override.ts) and the StateSignal wiring (rv-state-signal.ts) are the
 * LAZY half of plan-971: the eager bundle graph only sees rv-state-targets.ts and
 * rv-state-signal-schema.ts. A static import of the lazy modules from these files pulls them back in.
 * Type-only imports are erased and allowed; `import('…')` is the intended lazy edge.
 */
const FILES = [
  'src/core/rv-viewer.ts',
  'src/core/material-flow/material-flow-self.ts',
  'src/core/material-flow/define-material-flow.ts',
  'src/core/material-flow/rv-state-statistics.ts',
  'src/core/material-flow/rv-statistics-manager.ts',
  'src/behaviors/_shared/define-library-component.ts',
];

describe('state override stays out of the eager graph', () => {
  for (const file of FILES) {
    it(`${file} has no static import of rv-state-override / rv-state-signal`, () => {
      const text = readFileSync(resolve(__dirname, '../..', file), 'utf8');
      const bad: string[] = [];
      for (const m of text.matchAll(/^\s*(import|export)\s+(type\s+)?([^;]*?)\s+from\s+['"]([^'"]+)['"]/gms)) {
        if (m[2]) continue;
        if (/\/rv-state-(override|signal)$/.test(m[4])) bad.push(m[0].trim());
      }
      for (const m of text.matchAll(/^\s*import\s+['"]([^'"]*rv-state-(?:override|signal))['"]/gm)) bad.push(m[0].trim());
      expect(bad).toEqual([]);
    });
  }
});
