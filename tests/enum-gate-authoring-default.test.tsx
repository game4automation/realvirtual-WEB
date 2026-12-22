// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import {
  applySchema, getSchemaDefaults, loadSchemaFromSpec, registerComponentSchema,
} from '../src/core/engine/rv-component-registry';
import { fieldRejection } from '../src/core/hmi/component-commands';
import { FieldRow } from '../src/core/hmi/rv-field-row';

const gate = 'plc.motion.posRef';
const zyz = 'ZUpEulerZYZ';
const legacy = 'YUpEulerXYZ';
const schema = loadSchemaFromSpec('MotionGroup');
registerComponentSchema('MotionGroup', schema);

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function openSelect(value: string) {
  const onEdit = vi.fn();
  render(<FieldRow fieldName="PoseConvention" value={value} descriptor={schema.PoseConvention}
    status="consumed" isOverridden={false} onEdit={onEdit} onReset={() => {}}
    viewer={null} signalStore={null} />);
  const select = screen.getByRole('combobox');
  expect(select.textContent).toBe(value);
  fireEvent.mouseDown(select);
  return onEdit;
}

describe('schema enum gates and authoring defaults', () => {
  it.each([false, true])('separates loading from adding with gate open = %s', open => {
    vi.stubGlobal('__RV_RELEASED_GATES__', open ? [gate] : []);
    expect(getSchemaDefaults('MotionGroup').PoseConvention).toBe(open ? zyz : legacy);
    for (const value of [undefined, legacy, 'ZUpEulerZYX', zyz]) {
      const loaded: Record<string, unknown> = {};
      applySchema(loaded, schema, value === undefined ? {} : { PoseConvention: value });
      expect(loaded.PoseConvention).toBe(value ?? legacy);
    }
    const reason = fieldRejection('MotionGroup', 'PoseConvention', zyz, { Kind: 'Robot' });
    if (open) expect(reason).toBeNull();
    else expect(reason).toContain(gate);
    expect(fieldRejection('MotionGroup', 'PoseConvention', legacy, { PoseConvention: zyz })).toBeNull();
  });

  it('omits a locked option from the menu', () => {
    vi.stubGlobal('__RV_RELEASED_GATES__', []);
    openSelect(legacy);
    expect(screen.getAllByRole('option').map(o => o.textContent)).toEqual([legacy, 'ZUpEulerZYX']);
  });

  it('shows a stored locked value and allows replacing it without rewriting it on open', () => {
    vi.stubGlobal('__RV_RELEASED_GATES__', []);
    const edit = openSelect(zyz);
    expect(edit).not.toHaveBeenCalled();
    expect(screen.queryByRole('option', { name: zyz })).toBeNull();
    fireEvent.click(screen.getByRole('option', { name: legacy }));
    expect(edit).toHaveBeenCalledWith(legacy);
  });

  it('offers the gated option when released', () => {
    vi.stubGlobal('__RV_RELEASED_GATES__', [gate]);
    const edit = openSelect(legacy);
    fireEvent.click(screen.getByRole('option', { name: zyz }));
    expect(edit).toHaveBeenCalledWith(zyz);
  });
});
