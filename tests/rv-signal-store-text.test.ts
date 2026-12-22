// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SignalStore } from '../src/core/engine/rv-signal-store';
import { clampText, SIGNAL_TEXT_HARD_LIMIT } from '../src/core/engine/rv-signal-text';
import { getProblems, resetProblemsForTests, subscribeProblems } from '../src/core/hmi/problems-store';
import { dataTypeKind } from '../src/core/import/rv-signal-reconcile';
import {
  defaultValueForType,
  parseSignalType,
  plcTypeForSignalDescriptor,
  type SignalValue,
} from '../src/interfaces/base-industrial-interface';

beforeEach(() => { resetProblemsForTests(); });
afterEach(() => { resetProblemsForTests(); });

function textStore(): SignalStore {
  const store = new SignalStore();
  store.register('Code', '__iface__/Code', '', 'PLCOutputText');
  return store;
}

describe('text signal values', () => {
  it('stores, notifies and forces text, including an empty force', () => {
    const store = textStore();
    const writer = store.createWriter('component:reader', 'component');
    const seen: SignalValue[] = [];
    store.subscribe('Code', value => seen.push(value));
    writer.set('Code', 'P-0042');
    writer.set('Code', 'P-0042');
    expect(seen).toEqual(['P-0042']);
    store.forceSignal('Code', '');
    writer.set('Code', 'ignored');
    writer.setMany({ Code: 'also ignored' });
    expect(seen).toEqual(['P-0042', '']);
    expect(store.getText('Code')).toBe('');
    expect(store.getForcedValue('Code')).toBe('');
    expect(store.isForced('Code')).toBe(true);
    store.unforce('Code');
    writer.setByPath('__iface__/Code', 'P-0043');
    expect(store.getText('Code')).toBe('P-0043');
  });

  it('reads text by name and path and keeps the typed getter fallbacks', () => {
    const store = textStore();
    store.set('Code', '0042');
    store.register('Number', 'Signals/Number', 42, 'PLCOutputFloat');
    store.register('Bool', 'Signals/Bool', true, 'PLCOutputBool');
    expect(store.getText('Code')).toBe('0042');
    expect(store.getText('__iface__/Code')).toBe('0042');
    for (const name of ['Number', 'Signals/Number', 'Bool', 'missing']) expect(store.getText(name)).toBe('');
    expect(store.getBool('Code')).toBe(false);
    expect(store.getFloat('Code')).toBe(0);
    expect(store.getInt('Code')).toBe(0);
  });

  it('clamps writer values and reports truncation exactly once per signal', () => {
    const store = textStore();
    store.setTextLimit('Code', 4);
    const writer = store.createWriter('component:reader', 'component');
    const notify = vi.fn();
    const off = subscribeProblems(notify);
    try {
      writer.set('Code', 'P-0042');
      expect(store.getText('Code')).toBe('P-00');
      writer.setByPath('__iface__/Code', 'longer');
      writer.setMany({ Code: 'another' });
      store.forceSignal('Code', 'forced');
      expect(store.getForcedValue('Code')).toBe('forc');
      expect(getProblems().filter(p => p.code === 'signal-text-truncated')).toHaveLength(1);
      expect(notify).toHaveBeenCalledTimes(1);
    } finally { off(); }
  });

  it('clamps interface batches without changing their input object or batch notification order', () => {
    const store = textStore();
    store.register('Count', 'Signals/Count', 0, 'PLCOutputInt');
    store.setTextLimit('Code', 2);
    const writer = store.createWriter('interface:test', 'interface');
    const updates = { Code: 'abcd', Count: 5 };
    const seen = vi.fn(() => expect(store.getInt('Count')).toBe(5));
    store.subscribe('Code', seen);
    writer.setMany(updates);
    writer.setMany(updates);
    expect(store.getText('Code')).toBe('ab');
    expect(updates.Code).toBe('abcd');
    expect(seen).toHaveBeenCalledTimes(1);
  });

  it('immediately clamps the current value and force pin when the limit changes', () => {
    const store = textStore();
    const sink = vi.fn();
    store.setForceSink(sink);
    store.forceSignal('Code', 'abcdef');
    const seen = vi.fn();
    store.subscribe('Code', seen);
    store.setTextLimit('Code', 3);
    expect(store.getText('Code')).toBe('abc');
    expect(store.getForcedValue('Code')).toBe('abc');
    expect(seen).toHaveBeenCalledExactlyOnceWith('abc');
    expect(sink).toHaveBeenLastCalledWith('Code', 'abc');
    store.unforce('Code');
    store.setTextLimit('Code', 2);
    expect(store.getText('Code')).toBe('ab');
    expect(getProblems().filter(p => p.code === 'signal-text-truncated')).toHaveLength(1);
  });

  it('enforces the hard limit at registration and when no signal-specific limit is set', () => {
    const store = new SignalStore();
    const value = 'x'.repeat(SIGNAL_TEXT_HARD_LIMIT + 1);
    store.register('Code', 'Signals/Code', value, 'PLCInputText');
    expect(store.getText('Code')).toHaveLength(SIGNAL_TEXT_HARD_LIMIT);
    store.setTextLimit('Code', -1);
    store.forceSignal('Code', value);
    expect(store.getForcedValue('Code')).toHaveLength(SIGNAL_TEXT_HARD_LIMIT);
  });

  it('rejects wrong value kinds from model writers without coercing values', () => {
    const store = textStore();
    store.register('Count', 'Signals/Count', 7, 'PLCInputInt');
    const writer = store.createWriter('component:reader', 'component');
    const seen = vi.fn();
    store.subscribe('Code', seen);
    const version = store.version;
    writer.set('Code', 5);
    writer.setByPath('__iface__/Code', false);
    writer.set('Count', '12');
    writer.setMany({ Code: true, Count: '13' });
    store.forceSignal('Code', 1);
    store.forceSignal('Count', '14');
    expect(store.rejectedKind).toBe(7);
    expect(store.getText('Code')).toBe('');
    expect(store.getInt('Count')).toBe(7);
    expect(store.forcedCount).toBe(0);
    expect(store.version).toBe(version);
    expect(seen).not.toHaveBeenCalled();
    writer.setMany({ Code: '0042', Count: 8 });
    expect(store.getText('Code')).toBe('0042');
    expect(store.getInt('Count')).toBe(8);
    expect(store.rejectedKind).toBe(7);
  });

  it('keeps limits, listeners and empty force pins through rename', () => {
    const store = textStore();
    store.setTextLimit('Code', 2);
    const seen = vi.fn();
    const off = store.subscribe('Code', seen);
    store.forceSignal('Code', '');
    store.renameSignal('Code', 'Renamed');
    expect(store.getForcedValue('Renamed')).toBe('');
    store.unforce('Renamed');
    store.set('Renamed', 'abcd');
    expect(store.getText('Renamed')).toBe('ab');
    expect(seen).toHaveBeenCalledExactlyOnceWith('ab');
    off();
    store.set('Renamed', 'xy');
    expect(seen).toHaveBeenCalledTimes(1);
  });

  it('clears truncation warnings and limits on model clear and allows reporting on the next load', () => {
    const store = textStore();
    store.setTextLimit('Code', 1);
    store.set('Code', 'ab');
    expect(getProblems()).toHaveLength(1);
    store.clear();
    expect(getProblems()).toEqual([]);
    store.register('Code', '__iface__/Code', '', 'PLCOutputText');
    store.set('Code', 'ab');
    expect(store.getText('Code')).toBe('ab');
    store.setTextLimit('Code', 1);
    expect(getProblems()).toHaveLength(1);
    store.unregisterPath('__iface__/Code');
    expect(getProblems()).toEqual([]);
  });

  it('moves the truncation warning on rename without reporting it again on the next write', () => {
    const store = textStore();
    store.setTextLimit('Code', 2);
    store.set('Code', 'abcd');
    store.renameSignal('Code', 'Renamed');
    expect(getProblems().map(p => p.id)).toEqual(['signal-text-truncated:Renamed']);
    const notify = vi.fn();
    const off = subscribeProblems(notify);
    try {
      store.set('Renamed', 'longer');
      expect(notify).not.toHaveBeenCalled();
    } finally { off(); }
    store.clear();
    expect(getProblems()).toEqual([]);
  });
});

describe('text limits and type classification', () => {
  it('never splits a surrogate pair at a UTF-16 boundary', () => {
    expect(clampText('ab\u{1f600}c', 3)).toEqual({ value: 'ab', truncated: true });
    expect(clampText('ab\u{1f600}c', 4)).toEqual({ value: 'ab\u{1f600}', truncated: true });
    expect(clampText('ab\u{1f600}c', 5)).toEqual({ value: 'ab\u{1f600}c', truncated: false });
    expect(clampText('', 1)).toEqual({ value: '', truncated: false });
  });

  it.each([0, -1, SIGNAL_TEXT_HARD_LIMIT + 100])('always applies the hard limit for maxUnits %s', maxUnits => {
    expect(clampText('x'.repeat(SIGNAL_TEXT_HARD_LIMIT + 1), maxUnits)).toEqual({
      value: 'x'.repeat(SIGNAL_TEXT_HARD_LIMIT), truncated: true,
    });
  });

  it.each(['input', 'output'] as const)('roundtrips the PLC text type and %s direction', direction => {
    const plcType = direction === 'input' ? 'PLCInputText' : 'PLCOutputText';
    expect(parseSignalType(plcType)).toEqual({ type: 'text', direction });
    expect(plcTypeForSignalDescriptor({ type: 'text', direction })).toBe(plcType);
    expect(defaultValueForType('text')).toBe('');
  });

  it.each(['STRING(40)', 'WSTRING[10]', 'STRING[40]', 'WSTRING(10)', ' wstring ( 10 ) '])('recognises %s as Text', type => {
    expect(dataTypeKind(type)).toBe('Text');
  });
});
