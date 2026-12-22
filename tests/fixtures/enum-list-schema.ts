// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterAll } from 'vitest';
import odt from '../../schema/v1/rv-odt.structure.json';
import { loadSchemaFromSpec, type OdtComponentDef } from '../../src/core/engine/rv-component-registry';

export const type = 'EnumListProbe';
export const options = ['Red', 'Green', 'Blue', 'Amber'];
const colors = { type: 'array', items: { type: 'string', enum: options }, minItems: 1, maxItems: 3, uniqueItems: true };
const defs = odt.$defs as unknown as Record<string, OdtComponentDef>;
defs[type] = { properties: {
  Colors: colors,
  Trio: { ...colors, minItems: 3 },
  Repeats: { type: 'array', items: { enum: options } },
  Mixed: { type: 'array', items: { enum: ['Red', 1] } },
  Groups: { type: 'array', items: { type: 'object', properties: { Colors: colors } } },
} };
afterAll(() => { delete defs[type]; });
export const schema = loadSchemaFromSpec(type);
