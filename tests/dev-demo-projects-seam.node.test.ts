// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

//! plan-2331 dev seam (`RV_DEV_DEMO_PROJECTS`): serves `demo-projects.json` and
//! `projects/<code>/` from the Private projects in the DEV SERVER ONLY. This
//! guard pins that it lives inside the `rv-private-models` plugin, which is
//! `apply: 'serve'` (Vite never runs it for `vite build`), and that nothing the
//! build bundles or the deploy scripts read knows the seam.
import { describe, expect, it } from 'vitest';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';

const ROOT = resolve(__dirname, '..');
const SEAM = 'RV_DEV_DEMO_PROJECTS';

function filesUnder(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const abs = join(dir, name);
    if (statSync(abs).isDirectory()) filesUnder(abs, out);
    else if (/\.(ts|tsx|mjs|js)$/.test(name)) out.push(abs);
  }
  return out;
}

describe('dev demo-projects seam is serve-only (plan-2331)', () => {
  it('every seam reference sits inside the apply:serve rv-private-models plugin', () => {
    const config = readFileSync(join(ROOT, 'vite.config.ts'), 'utf8');
    const start = config.indexOf('function privateModelsPlugin()');
    expect(start).toBeGreaterThan(0);
    const end = config.indexOf('\nfunction ', start + 1);
    const block = config.slice(start, end > start ? end : undefined);
    expect(block).toContain("name: 'rv-private-models'");
    expect(block).toContain("apply: 'serve' as const");
    expect(block).toContain(SEAM);
    expect(block).toContain('function devDemoProjects()');
    // No reference outside that plugin.
    const outside = config.slice(0, start) + (end > start ? config.slice(end) : '');
    expect(outside).not.toContain(SEAM);
    expect(outside).not.toContain('devDemoProjects');
  });

  it('nothing bundled (src/) and no deploy script (scripts/) knows the seam', () => {
    const hits = [...filesUnder(join(ROOT, 'src')), ...filesUnder(join(ROOT, 'scripts'))]
      .filter(file => readFileSync(file, 'utf8').includes(SEAM));
    expect(hits).toEqual([]);
  });
});
