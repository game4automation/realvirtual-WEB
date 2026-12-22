// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { resolve } from 'node:path';
import { expect, it } from 'vitest';
import { eagerGraphPaths, REPO_ROOT } from './helpers/static-import-graph';
import ui from '../schema/v1/rv-odt.ui.json';

it('keeps MU JSON editors behind dynamic imports from startup, inspector and feature activation', () => {
  for (const entry of ['src/main.ts', 'src/core/hmi/rv-property-inspector.tsx', 'src/features/mu-data.body.ts']) {
    const graph = eagerGraphPaths(resolve(REPO_ROOT, entry));
    for (const file of ['rv-mu-data-json-fields.tsx', 'mu-data-json-context.ts', 'RvStructuredField.tsx', 'RvStringListField.tsx', 'RvJsonEditor.tsx']) {
      expect(graph.some(path => path.endsWith('/' + file)), `${entry}: ${file}`).toBe(false);
    }
  }
});

it('uses the existing lazy Data group for the MUData document properties', () => {
  expect(ui).not.toHaveProperty('$defs/MUData/properties/Schema');
  for (const field of ['Data', 'LabelPaths']) {
    expect(ui[`$defs/MUData/properties/${field}` as keyof typeof ui]).toEqual({ group: 'Data' });
  }
});
