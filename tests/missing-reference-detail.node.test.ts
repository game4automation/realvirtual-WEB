// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { beforeEach, describe, expect, it } from 'vitest';
import { getProblems, reportMissingReference, resetProblemsForTests } from '../src/core/hmi/problems-store';

beforeEach(() => resetProblemsForTests());

const reference = { assetId: 'robots-linear-axis', occurrence: 'root/axis', label: 'LinearAxis.glb' };
const hint = 'The file the library delivered does not match its manifest.';

describe('missing-reference placement and hash repair detail (LOP 801)', () => {
  it.each(['hash mismatch', '  HASH MISMATCH'])('names the placement and repair for %s', (prefix) => {
    reportMissingReference({
      ...reference,
      placementName: 'LinearAxis_1',
      reason: `${prefix} (expected 2a233701b416…, got 3b07c4266c2b…) — LinearAxis.glb`,
    });
    const [problem] = getProblems();
    expect(problem.code).toBe('missing-reference');
    expect(problem.severity).toBe('error');
    expect(problem.title).toBe('Referenced asset could not be loaded: LinearAxis.glb');
    expect(problem.detail).toMatch(/^Placement "LinearAxis_1": Searched for:/);
    expect(problem.detail).toContain('2a233701b416');
    expect(problem.detail).toContain('3b07c4266c2b');
    expect(problem.detail).toContain(hint);
    expect(problem.detail).toContain('Reload the library');
    expect(problem.detail).toContain('"Clear persistent cache" in Settings');
    expect(problem.detail).toContain('update the reference to the current library version');
  });

  it('does not suggest hash repair for a network failure', () => {
    reportMissingReference({ ...reference, placementName: 'LinearAxis_1', reason: 'Failed to fetch' });
    expect(getProblems()[0].detail).toBe('Placement "LinearAxis_1": Searched for: assetId "robots-linear-axis". Load failed: Failed to fetch');
    expect(getProblems()[0].detail).not.toContain(hint);
  });

  it('keeps the previous detail without a placement name', () => {
    reportMissingReference(reference);
    expect(getProblems()[0].detail).toBe('Searched for: assetId "robots-linear-axis".');
    reportMissingReference({ ...reference, reason: 'Failed to fetch' });
    expect(getProblems()[0].detail).toBe('Searched for: assetId "robots-linear-axis". Load failed: Failed to fetch');
  });

  it('names a placement even when the asset lookup failed', () => {
    reportMissingReference({ ...reference, placementName: 'LinearAxis_1' });
    expect(getProblems()[0].detail).toBe('Placement "LinearAxis_1": Searched for: assetId "robots-linear-axis".');
    expect(getProblems()[0].detail).not.toContain(hint);
  });
});
