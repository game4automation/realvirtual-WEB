// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { afterEach, expect, it } from 'vitest';
import { applyFixture } from './helpers/start-layout-apply-fixture';
import { applyWebStartLayout } from '../src/core/engine/rv-web-start-layout-apply';
import { clearStartLayoutProblems, getProblems } from '../src/core/hmi/problems-store';
import { PROBLEM_CODE_CLASSIFICATION } from './helpers/problem-code-classification';
afterEach(clearStartLayoutProblems);
it('reports skipped entries and retires them at the next model clear', async () => {
  const f = applyFixture({ Panels: [{ Kind: 'unavailable-panel', Open: true }] });
  const report = await applyWebStartLayout({ viewer: f.applyContext, openId: 1 });
  expect(report.skipped.length).toBeGreaterThan(0);
  expect(getProblems().some(p => p.code === 'start-layout-skipped')).toBe(true);
  expect(PROBLEM_CODE_CLASSIFICATION['start-layout-skipped'].retire).toBe('clear-model');
  clearStartLayoutProblems();
  expect(getProblems().some(p => p.code === 'start-layout-skipped')).toBe(false);
});
