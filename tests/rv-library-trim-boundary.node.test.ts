// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import ts from 'typescript';
import { expect, it } from 'vitest';

const src = resolve(__dirname, '../src');
function imports(file: string) {
  const source = readFileSync(join(src, file), 'utf8');
  return ts.preProcessFile(source, true, true).importedFiles.map(ref => ref.fileName);
}

it('keeps library trimming usable in the browser', () => {
  expect(imports('core/project/rv-library-trim-core.mjs').filter(id => /_rv-guards|node:|scripts\//.test(id))).toEqual([]);
});

it('keeps src independent of scripts', () => {
  const violations = [];
  for (const file of readdirSync(src, { recursive: true, encoding: 'utf8' })) {
    if (!/\.[cm]?[jt]sx?$/.test(file)) continue;
    for (const id of imports(file)) {
      if (/(?:^|\/)scripts\//.test(id)) violations.push(`${file} imports ${id}`);
    }
  }
  expect(violations).toEqual([]);
});
