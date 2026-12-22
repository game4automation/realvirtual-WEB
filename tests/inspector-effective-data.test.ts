// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { describe, expect, it, vi } from 'vitest';
import { fieldHasRules, registerComponentSchema } from '../src/core/engine/rv-component-registry';
import { effectiveDataOf, registerEffectiveData } from '../src/core/engine/rv-field-meta';
import { ensureUiMeta, registerUiMeta } from '../src/core/engine/rv-ui-meta';
import { fieldRendererRegistry } from '../src/core/hmi/rv-field-renderer-registry';
import { makeEffectiveReader, visibleWhen } from '../src/core/hmi/rv-field-visibility';
import { ruleRefusalFor } from '../src/core/hmi/rv-inspector-rules';

describe('shared inspector effective reader', () => {
  it('uses candidate, registered resolution, provider/descriptor default, then undefined', () => {
    const type = 'EffectiveReaderPrecedence';
    registerComponentSchema(type, {
      Own: { type: 'number', default: 1 }, Inherited: { type: 'number', default: 2 },
      Provided: { type: 'number', default: 3 }, Schema: { type: 'number', default: 4 },
      Zero: { type: 'number', default: 5 }, Flag: { type: 'boolean', default: true },
    });
    fieldRendererRegistry.registerDefaults(type, () => ({ Provided: 30, Inherited: 20 }));
    const at = { parentValue: 120 };
    const resolver = vi.fn((candidate: Record<string, unknown>, context: unknown) => {
      expect(candidate).toEqual({ Own: 300, Inherited: null, Zero: 0, Flag: false });
      expect(context).toBe(at);
      return { Own: 99, Inherited: 120 };
    });
    registerEffectiveData(type, resolver);
    const candidate = Object.freeze({ Own: 300, Inherited: null, Zero: 0, Flag: false });
    const read = makeEffectiveReader(`${type}_2`, candidate, at);
    expect(['Own', 'Inherited', 'Provided', 'Schema', 'Missing', 'Zero', 'Flag'].map(read))
      .toEqual([300, 120, 30, 4, undefined, 0, false]);
    expect(resolver).toHaveBeenCalledTimes(1);
    expect(candidate).toEqual({ Own: 300, Inherited: null, Zero: 0, Flag: false });
    expect(effectiveDataOf('NoEffectiveData', {}, at)).toEqual({});
  });

  it('uses the same context and replaced-null candidate for visibility and rules', async () => {
    await ensureUiMeta();
    const type = 'EffectiveVisibilityAndRule';
    registerComponentSchema(type, { Limit: { type: 'number', default: 50 }, Value: { type: 'number' } });
    registerUiMeta(type, {
      fields: { Value: { visibleWhen: { field: 'Limit', eq: 120 } } },
      rules: [{ id: 'limit', rule: 'lessOrEqual', left: 'Value', right: 'Limit', message: 'Over inherited limit.', severity: 'error' }],
    });
    expect(fieldHasRules(type, 'Value')).toBe(true);
    expect(fieldHasRules(type, 'Limit')).toBe(true);
    expect(fieldHasRules(type, 'Unrelated')).toBe(false);
    registerEffectiveData(type, (candidate, at) => {
      expect(candidate.Limit).toBeNull();
      return { Limit: (at as { limit: number }).limit };
    });
    const data = { Value: 100, Limit: null };
    const at = { limit: 120 };
    expect(visibleWhen(type, 'Value', data, at)).toBe(true);
    expect(ruleRefusalFor(type, 'Value', 200, data, at)).toBe('Over inherited limit.');
    expect(ruleRefusalFor(type, 'Value', 110, data, at)).toBeNull();
    expect(data).toEqual({ Value: 100, Limit: null });
  });
});
