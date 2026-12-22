// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * fix/webxr-all-models: WebXR reaches every document without growing the startup graph.
 * The boot imports the probe only through `import()`; the probe imports the body only
 * through the feature's `load`; only the body imports WebXRPlugin by value, so no model
 * pack registers it any more (its unregister would remove the core plugin again).
 */

import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { dynamicSpecifiers, norm, REPO_ROOT as ROOT, staticSpecifiers } from './helpers/static-import-graph';

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...sourceFiles(path));
    else if (/\.(ts|tsx)$/.test(entry.name) && !entry.name.endsWith('.d.ts')) out.push(path);
  }
  return out;
}

const WEBXR_MODULE = /(?:^|\/)(?:webxr\.probe|webxr\.body|webxr-plugin)(?:\.ts)?$/;

describe('webxr feature stays out of startup', () => {
  it('only the feature body imports WebXRPlugin, probe and body by value', () => {
    const offenders: string[] = [];
    let dynamicProbeImporters = 0;
    for (const file of sourceFiles(resolve(ROOT, 'src'))) {
      const src = readFileSync(file, 'utf8');
      const rel = norm(relative(ROOT, file));
      for (const spec of staticSpecifiers(src)) {
        if (!WEBXR_MODULE.test(spec)) continue;
        if (rel === 'src/features/webxr.body.ts' && spec === '../plugins/webxr-plugin') continue;
        offenders.push(`${rel}: ${spec}`);
      }
      if (dynamicSpecifiers(src).some((s) => s.endsWith('/features/webxr.probe'))) dynamicProbeImporters++;
    }
    expect(offenders).toEqual([]);
    expect(dynamicProbeImporters, 'the boot must reach the probe through one import()').toBe(1);
  });

  it('the probe imports nothing by value; the body only behind load', () => {
    const probe = readFileSync(resolve(ROOT, 'src/features/webxr.probe.ts'), 'utf8');
    expect(staticSpecifiers(probe)).toEqual([]);
    expect(dynamicSpecifiers(probe)).toEqual(['./webxr.body']);
  });
});
