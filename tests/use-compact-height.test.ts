// SPDX-License-Identifier: AGPL-3.0-only
import { cleanup, renderHook } from '@testing-library/react';
import { forceCompactViewport } from './helpers/compact-viewport';
import { useCompactHeight } from '../src/hooks/use-compact-height';
import { describe, expect, it } from 'vitest';
import { compactHeightEnabled } from '../src/hooks/use-compact-height';
import { COMPACT_HEIGHT_BREAKPOINT } from '../src/hooks/use-compact-height';

describe('CONNECT height density precedence', () => {
  it('uses the 800px boundary', () => expect(COMPACT_HEIGHT_BREAKPOINT).toBe(800));
  for (const short of [false, true]) for (const recording of [false, true]) {
    it(`explicit overrides win with short=${short}, recording=${recording}`, () => {
      expect(compactHeightEnabled(short, recording, 'on')).toBe(true);
      expect(compactHeightEnabled(short, recording, 'off')).toBe(false);
      expect(compactHeightEnabled(short, recording, 'auto')).toBe(short && !recording);
    });
  }
});

for (const height of [799, 800]) it(`observes the height query at ${height}px`, () => {
  const restore = forceCompactViewport(false, height < 800);
  try {
    const hook = renderHook(() => useCompactHeight());
    expect(hook.result.current).toBe(height === 799);
  } finally { cleanup(); restore(); }
});
