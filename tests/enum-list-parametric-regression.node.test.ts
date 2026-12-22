// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { expect, it } from 'vitest';
import { registerComponentSchema } from '../src/core/engine/rv-component-registry';
import { assemble, defaultComponentValidator } from '../src/core/engine/rv-parametric-assembly';
import { schema, type as componentType } from './fixtures/enum-list-schema';

it('assembles enum lists as ordinary JSON without turning matching node names into references', () => {
  expect(schema.Colors.enumItems).toBeDefined();
  registerComponentSchema(componentType, schema);
  const fields = { Colors: ['Blue', 'Red'] };
  expect(defaultComponentValidator(componentType, fields)).toBeNull();
  expect(defaultComponentValidator(componentType, { Missing: fields.Colors })).toContain('not a declared field');
  const result = assemble(null, {
    nodes: [{ name: 'Red', positionMm: [0, 0, 0] }], instances: [], messages: [],
    components: [{ node: 'Red', type: componentType, fields }],
  });
  if (!result.ok) throw new Error(result.error.message);
  const emitted = result.root.getObjectByName('Red')!.userData.realvirtual[componentType];
  expect(emitted).toEqual({ Colors: ['Blue', 'Red'] });
  expect(emitted.Colors).not.toBe(fields.Colors);
});
