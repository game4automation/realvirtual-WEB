// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

// plan-2491: the StateStatistics marker is an on-demand core feature (plugins 9): declared with its component
// trigger, loaded through a dynamic import only, and also reachable for hosts without a FeatureLoader (embed).
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { FeatureLoader } from '../src/core/rv-feature-loader';
import { defineStateStatisticsFeature, STATE_STATISTICS_FEATURE } from '../src/features/state-statistics.register';
import { CORE_INDEX_FILE, parseCoreIndex } from '../scripts/lib/feature-index.mjs';

const ROOT = resolve(__dirname, '..');

describe('core StateStatistics feature declaration (plan-2491)', () => {
  it('declares its component trigger with core origin without loading the body', () => {
    const features = new FeatureLoader(null);
    defineStateStatisticsFeature(features);
    expect(features.statuses()).toMatchObject([{
      id: STATE_STATISTICS_FEATURE, origin: 'core', activation: ['component:StateStatistics'], state: 'declared',
    }]);
  });

  it('is only reached through a dynamic body import, the viewer and the embed list', () => {
    const stub = readFileSync(resolve(ROOT, 'src/features/state-statistics.register.ts'), 'utf8');
    expect(stub.split('\n').filter(l => /^import\s+(?!type)/.test(l))).toEqual([]);
    expect(stub).toMatch(/load:\s*\(\)\s*=>\s*import\('\.\/state-statistics\.body'\)/);
    // plan-2703: the core host declares it through the generated index (CORE_FEATURES), not a hand list.
    expect(parseCoreIndex(readFileSync(resolve(ROOT, CORE_INDEX_FILE), 'utf8'))).toContainEqual(
      { binding: 'defineStateStatisticsFeature', module: './state-statistics.register', origin: null });
    expect(readFileSync(resolve(ROOT, 'src/core/engine/rv-lazy-core-components.ts'), 'utf8'))
      .toContain("StateStatistics: () => import('./rv-state-statistics-marker')");
  });
});
