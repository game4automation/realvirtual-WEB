// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
// plan-2456: embed-pro delivery uses the shared customer staging fixture.
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { stageFilteredSourceTree } from '../scripts/_workspace-lib.mjs';
import { workspaceFixture } from './helpers/customer-workspace-fixture';
import { expectIsolatedWorkspacePublishImport, seedWorkspacePublishSources } from './helpers/workspace-publish-fixture';

const temporary: string[] = [];
afterEach(() => temporary.splice(0).forEach(path => rmSync(path, { recursive: true, force: true })));
const write = (path: string, text: string) => { mkdirSync(join(path, '..'), { recursive: true }); writeFileSync(path, text); };
const fixture = () => workspaceFixture(temporary);

describe('commercial embed workspace delivery', () => {
  it('imports publish-project with --no-draco after removal of the private copy', () => {
    const { core, privateRoot, delivery } = fixture();
    seedWorkspacePublishSources(core);
    const staged = stageFilteredSourceTree({ coreRoot: core, privateRoot, projectKey: 'acme', profile: delivery, delivery });
    temporary.push(staged.workspaceRoot);
    expectIsolatedWorkspacePublishImport(staged);
  });
  it('copies the workspace config and helpers and selects its build script', () => {
    const { core, privateRoot, delivery } = fixture();
    const sourceRoot = resolve(import.meta.dirname, '..');
    for (const name of ['vite.embed-pro.workspace.config.ts', 'scripts/embed-pro-config.mjs', 'scripts/_rv-publishable-source.mjs']) {
      write(join(core, name), readFileSync(join(sourceRoot, name), 'utf8'));
    }
    const staged = stageFilteredSourceTree({ coreRoot: core, privateRoot, projectKey: 'acme', profile: delivery, delivery });
    temporary.push(staged.workspaceRoot);
    for (const name of ['vite.embed-pro.workspace.config.ts', 'scripts/embed-pro-config.mjs', 'scripts/_rv-publishable-source.mjs']) {
      expect(existsSync(join(staged.coreRoot, name)), name).toBe(true);
    }
    const pkg = JSON.parse(readFileSync(join(staged.coreRoot, 'package.json'), 'utf8'));
    expect(pkg.scripts['build:embed-pro']).toBe('vite build --config vite.embed-pro.workspace.config.ts');
  });
});
