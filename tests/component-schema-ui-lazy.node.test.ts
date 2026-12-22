// SPDX-License-Identifier: AGPL-3.0-only
import { afterEach, describe, expect, it, vi } from 'vitest';

afterEach(() => {
  vi.doUnmock('../schema/v1/rv-odt.ui.json');
  vi.resetModules();
});

describe('lazy inspector metadata', () => {
  it('is unavailable before loading and shares one promise across callers', async () => {
    vi.resetModules();
    const info = await import('../src/core/engine/rv-ui-meta');
    const { hasFieldGroups } = await import('../src/core/hmi/rv-field-group-meta');
    expect(Object.keys(info).sort()).toEqual(['ensureUiMeta', 'registerUiMeta', 'subscribeUiMeta', 'uiMetaDiagnostics', 'uiMetaLoadError', 'uiMetaLoaded', 'uiMetaOf', 'uiTypeMetaOf']);
    expect(hasFieldGroups('MUDataWriter', ['Field'])).toBe(false);
    expect(info.uiMetaLoaded()).toBe(false);
    expect(info.uiMetaOf('MUDataWriter', 'Field')).toBeUndefined();
    const pending = info.ensureUiMeta();
    expect(info.ensureUiMeta()).toBe(pending);
    await pending;
    expect(info.uiMetaLoaded()).toBe(true);
    expect(hasFieldGroups('MUDataWriter', ['Field'])).toBe(true);
    expect(hasFieldGroups('Unknown', ['Field'])).toBe(false);
    expect(hasFieldGroups('MUDataWriter', [])).toBe(false);
    expect(hasFieldGroups('MUDataWriter', ['Unknown'])).toBe(false);
    expect(info.uiMetaOf('MUDataWriter', 'Field')).toEqual({ group: 'Data' });
    expect(info.uiMetaOf('Unknown', 'Field')).toBeUndefined();
    expect(info.ensureUiMeta()).toBe(pending);
  });

  it('clears a failed promise so a subsequent call can retry', async () => {
    vi.resetModules();
    vi.doMock('../schema/v1/rv-odt.ui.json', () => { throw new Error('UI chunk unavailable'); });
    const info = await import('../src/core/engine/rv-ui-meta');
    const { hasFieldGroups } = await import('../src/core/hmi/rv-field-group-meta');
    expect(info.uiMetaLoadError()).toBeUndefined();
    // Vitest wraps a throwing module factory; the import failure is retained as its cause.
    await expect(info.ensureUiMeta()).rejects.toMatchObject({
      cause: expect.objectContaining({ message: 'UI chunk unavailable' }),
    });
    expect(info.uiMetaLoaded()).toBe(false);
    expect(info.uiMetaLoadError()).toMatchObject({
      cause: expect.objectContaining({ message: 'UI chunk unavailable' }),
    });
    expect(info.uiMetaOf('MUDataWriter', 'Field')).toBeUndefined();
    vi.doMock('../schema/v1/rv-odt.ui.json', () => ({
      default: { '$defs/MUDataWriter/properties/Field': { group: 'Data' } },
    }));
    await info.ensureUiMeta();
    expect(info.uiMetaLoadError()).toBeUndefined();
    expect(info.uiMetaLoaded()).toBe(true);
    expect(hasFieldGroups('MUDataWriter', ['Field'])).toBe(true);
    expect(hasFieldGroups('Unknown', ['Field'])).toBe(false);
    expect(info.uiMetaOf('MUDataWriter', 'Field')).toEqual({ group: 'Data' });
  });

  it('normalizes type rules and gives registered metadata precedence with notifications', async () => {
    vi.resetModules();
    const fileRule = { id: 'file', rule: 'anySet' as const, fields: ['Field'], message: 'Set a field.', severity: 'warning' as const };
    const inlineRule = { ...fileRule, id: 'inline' };
    vi.doMock('../schema/v1/rv-odt.ui.json', () => ({ default: {
      '$defs/Fixture': { rules: [fileRule] },
      '$defs/Fixture/properties/Field': { group: 'File' },
      '$defs/Fixture/properties/Other': { unsetValue: 0 },
      '$defs/Exact_2': { rules: [] },
    } }));
    const info = await import('../src/core/engine/rv-ui-meta');
    const listener = vi.fn(), removed = vi.fn();
    const unsubscribe = info.subscribeUiMeta(listener);
    info.subscribeUiMeta(removed)();
    expect(info.uiTypeMetaOf('Fixture_2')).toBeUndefined();
    info.registerUiMeta('Inline', { rules: [inlineRule], fields: { Field: { unsetValue: '' } } });
    expect(info.uiMetaLoaded()).toBe(false);
    expect(info.uiTypeMetaOf('Inline_2')?.rules).toEqual([inlineRule]);
    expect(info.uiMetaOf('Inline_2', 'Field')).toEqual({ unsetValue: '' });
    expect(listener).toHaveBeenCalledTimes(1);
    await info.ensureUiMeta();
    expect(info.uiTypeMetaOf('Fixture_2')?.rules).toEqual([fileRule]);
    expect(info.uiTypeMetaOf('Exact_2')).toEqual({ rules: [] });
    expect(info.uiTypeMetaOf('Missing')).toBeUndefined();
    info.registerUiMeta('Fixture', { rules: [inlineRule], fields: { Field: { group: 'Inline' } } });
    expect(info.uiTypeMetaOf('Fixture_2')?.rules).toEqual([inlineRule]);
    expect(info.uiMetaOf('Fixture_2', 'Field')).toEqual({ group: 'Inline' });
    expect(info.uiMetaOf('Fixture_2', 'Other')).toEqual({ unsetValue: 0 });
    expect(listener).toHaveBeenCalledTimes(3);
    expect(removed).not.toHaveBeenCalled();
    unsubscribe();
    info.registerUiMeta('Fixture', { rules: [] });
    expect(listener).toHaveBeenCalledTimes(3);
    expect(info.uiTypeMetaOf('Fixture')?.rules).toEqual([]);
  });
});


it('loads advanced without marking its neighbour', async () => {
  vi.resetModules();
  const info = await import('../src/core/engine/rv-ui-meta');
  await info.ensureUiMeta();
  expect(info.uiMetaOf('IKPath', 'DebugPath')).toEqual({ advanced: true });
  expect(info.uiMetaOf('IKPath', 'DrawPath')?.advanced).toBeUndefined();
});

it('resolves sanitized metadata repeatedly and reports component and field diagnostics', async () => {
  vi.resetModules();
  vi.doMock('../schema/v1/rv-odt.ui.json', () => ({ default: {
    '$defs/Fixture/properties/Value': { advanced: true, group: 'Data' },
    '$defs/Fixture/properties/Neighbour': { group: 'Data', visibleWhen: { field: 'Value', eq: 1 }, unsetValue: 0 },
  } }));
  const info = await import('../src/core/engine/rv-ui-meta');
  await expect(info.ensureUiMeta()).resolves.toBeUndefined();
  await expect(info.ensureUiMeta()).resolves.toBeUndefined();
  expect(info.uiMetaLoadError()).toBeUndefined();
  expect(info.uiMetaDiagnostics()).toEqual([{ component: 'Fixture', field: 'Value', message: expect.stringMatching(/Fixture.*Value.*advanced/) }]);
  expect(info.uiMetaOf('Fixture', 'Value')).toBeUndefined();
  expect(info.uiMetaOf('Fixture', 'Neighbour')).toEqual({ group: 'Data', visibleWhen: { field: 'Value', eq: 1 }, unsetValue: 0 });
});
