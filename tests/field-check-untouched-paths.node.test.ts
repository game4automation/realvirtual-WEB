// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const root = fileURLToPath(new URL('../', import.meta.url));
const required = ['src/core/params/rv-param-field.ts', 'src/core/params/rv-param-apply.ts'];
const optional = ['src/core/planning', 'src/plugins/planning-parameters', 'src/plugins/variants', 'src/core/variants'];

function sourceFiles(path: string): string[] {
  return readdirSync(path, { withFileTypes: true }).flatMap(entry => {
    const child = resolve(path, entry.name);
    return entry.isDirectory() ? sourceFiles(child) : /\.[cm]?[jt]sx?$/.test(entry.name) ? [child] : [];
  });
}

describe('field write check stays outside planning, variants and parameter apply', () => {
  it('does not introduce imports of fieldRejection or component-commands', () => {
    const files = required.map(path => resolve(root, path));
    for (const path of files) expect(existsSync(path), path).toBe(true);
    for (const path of optional) {
      const absolute = resolve(root, path);
      if (existsSync(absolute)) files.push(...sourceFiles(absolute));
    }
    for (const path of files) {
      const source = readFileSync(path, 'utf8');
      // Match static imports (including multiline), dynamic imports and require.
      expect(source, path).not.toMatch(/\bimport\s+(?:type\s+)?[^;]*?\bfieldRejection\b[^;]*?from\s*['"]/);
      expect(source, path).not.toMatch(/\b(?:from\s*|import\s*\(?\s*|require\s*\(\s*)['"][^'"]*component-commands(?:\.[cm]?[jt]s)?['"]/);
    }
  });
});
