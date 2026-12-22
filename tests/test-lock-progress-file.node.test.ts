// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { describe, expect, it } from 'vitest';
import { pickProgressFile } from './helpers/test-lock-evidence';

describe('progress file selection (LOP #375)', () => {
  it('selects the live file instead of a leftover from the same PID', () => {
    expect(pickProgressFile([
      'rv-test-lock-progress-4242-1000.jsonl',
      'rv-test-lock-progress-4242-5000.jsonl',
    ], 4242, 4000)).toBe('rv-test-lock-progress-4242-5000.jsonl');
  });

  it('keeps waiting when only a leftover exists', () => {
    expect(pickProgressFile(['rv-test-lock-progress-4242-1000.jsonl'], 4242, 4000)).toBeUndefined();
  });

  it.each([
    'rv-test-lock-progress-9999-6000.jsonl',
    'rv-test-lock-progress-42420-6000.jsonl',
    'rv-test-lock-progress-4242-not-a-timestamp.jsonl',
    'rv-test-lock-progress-4242-5000oops.jsonl',
    'rv-test-lock-progress-4242-.jsonl',
    'rv-test-lock-progress-4242-6000.json',
  ])('rejects an unrelated or malformed name: %s', (name) => {
    expect(pickProgressFile([name], 4242, 4000)).toBeUndefined();
  });

  it('accepts a timestamp exactly equal to the spawn time', () => {
    expect(pickProgressFile(['rv-test-lock-progress-4242-4000.jsonl'], 4242, 4000))
      .toBe('rv-test-lock-progress-4242-4000.jsonl');
  });

  it('selects the smallest qualifying timestamp regardless of directory order', () => {
    expect(pickProgressFile([
      'rv-test-lock-progress-4242-6000.jsonl',
      'rv-test-lock-progress-4242-1000.jsonl',
      'rv-test-lock-progress-4242-5000.jsonl',
    ], 4242, 4000)).toBe('rv-test-lock-progress-4242-5000.jsonl');
  });
});

