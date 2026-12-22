// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { execFileSync } from 'node:child_process';
import { expect } from 'vitest';
import { DEPLOY_DOCUMENT_SCRIPT_FILES } from './workspace-deploy-documents';

const repo = resolve(import.meta.dirname, '../..');

/** Seed the real public import closure into a synthetic source tree. The delivery
 * allowlist must carry it; no fallback into the source checkout can satisfy the import.
 */
export function seedWorkspacePublishSources(core: string) {
  const seen = new Set<string>();
  const copy = (rel: string) => {
    if (seen.has(rel)) return;
    seen.add(rel);
    const text = readFileSync(join(repo, rel), 'utf8');
    mkdirSync(dirname(join(core, rel)), { recursive: true });
    writeFileSync(join(core, rel), text);
    const declaration = rel.replace(/\.mjs$/, '.d.mts');
    if (declaration !== rel && existsSync(join(repo, declaration))) {
      writeFileSync(join(core, declaration), readFileSync(join(repo, declaration)));
    }
    const code = text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
    for (const match of code.matchAll(/\b(?:from\s*|import\s*\(?\s*)['"](\.[^'"]+\.mjs)['"]/g)) {
      const target = resolve(dirname(join(core, rel)), match[1]);
      copy(target.slice(resolve(core).length + 1));
    }
  };
  copy('scripts/publish-project.mjs');
  for (const rel of DEPLOY_DOCUMENT_SCRIPT_FILES) {
    mkdirSync(dirname(join(core, rel)), { recursive: true });
    writeFileSync(join(core, rel), readFileSync(join(repo, rel)));
  }
  writeFileSync(join(core, 'schema/v1/rv-odt.json'), readFileSync(join(repo, 'schema/v1/rv-odt.json')));
}

export function expectIsolatedWorkspacePublishImport(staged: { coreRoot: string; privateRoot: string | null }) {
  if (staged.privateRoot) rmSync(staged.privateRoot, { recursive: true, force: true });
  // Only npm dependencies are shared with the test runner; every local import must resolve in the copy.
  symlinkSync(join(repo, 'node_modules'), join(staged.coreRoot, 'node_modules'), 'junction');
  for (const rel of DEPLOY_DOCUMENT_SCRIPT_FILES) expect(existsSync(join(staged.coreRoot, rel)), rel).toBe(true);
  const url = pathToFileURL(join(staged.coreRoot, 'scripts/publish-project.mjs')).href;
  const script = `const m = await import(${JSON.stringify(url)}); if (m.parsePublishArguments(['--no-draco']).draco !== false) throw Error('override lost');`;
  expect(execFileSync(process.execPath, ['--input-type=module', '-e', script], {
    cwd: staged.coreRoot, encoding: 'utf8', timeout: 30_000,
  })).toBe('');
}
