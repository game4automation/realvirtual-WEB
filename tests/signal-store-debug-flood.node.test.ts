// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { SignalStore } from '../src/core/engine/rv-signal-store';
import { clearLogBuffer, getLogBuffer, enableDebug, disableDebug } from '../src/core/engine/rv-debug';

describe('SignalStore value changes and the debug log', () => {
  beforeEach(() => { disableDebug('signal'); clearLogBuffer(); });
  afterEach(() => { disableDebug('signal'); clearLogBuffer(); });

  it('adds nothing to the log buffer for 1000 changes while the signal category is off', () => {
    const store = new SignalStore();
    store.register('Pos', 'Machine/Pos', 0);
    clearLogBuffer();
    for (let i = 1; i <= 1000; i++) store.set('Pos', i);
    expect(getLogBuffer().filter(e => e.message.startsWith('set "Pos"'))).toHaveLength(0);
    expect(getLogBuffer()).toHaveLength(0);
  });

  it('logs value changes at trace level while the signal category is on', () => {
    const store = new SignalStore();
    store.register('Pos', 'Machine/Pos', 0);
    clearLogBuffer();
    enableDebug('signal');
    for (let i = 1; i <= 5; i++) store.set('Pos', i);
    const sets = getLogBuffer().filter(e => e.message.startsWith('set "Pos"'));
    expect(sets).toHaveLength(5);
    expect(sets.every(e => e.level === 'trace' && e.category === 'signal')).toBe(true);
  });
});
