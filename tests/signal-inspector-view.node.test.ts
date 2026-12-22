// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { describe, expect, it } from 'vitest';
import { signalInspectorView } from '../src/core/hmi/signal-inspector';

describe('signalInspectorView', () => {
  it.each([
    ['commissioning', true, 'commissioning'],
    ['commissioning', false, 'commissioning'],
    ['viewer', false, 'read'],
    ['hmi', false, 'read'],
    ['editor', true, 'read'],
    ['editor', false, 'author'],
    ['planner', false, 'author'],
    [null, false, 'author'],
    [undefined, true, 'read'],
  ] as const)('mode %s, readOnly %s → %s', (mode, readOnly, expected) => {
    expect(signalInspectorView({ mode, readOnly })).toBe(expected);
  });
});
