// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { describe, expect, it } from 'vitest';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { gzipSync } from 'node:zlib';
const dist = resolve(import.meta.dirname, '../dist-embed-pro');
const entry = join(dist, 'rv-embed-pro.js');
// TODO: nach erster Messung festschreiben
const ENTRY_GZIP_LIMIT = 4 * 1024 * 1024;
function files(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap(e => e.isDirectory() ? files(join(dir, e.name)) : [join(dir, e.name)]);
}
function closure(): string[] {
  const pending = [entry], seen = new Set<string>();
  while (pending.length) {
    const file = pending.pop()!;
    if (seen.has(file)) continue;
    seen.add(file);
    for (const match of readFileSync(file, 'utf8').matchAll(/(?:import|export)\s*(?:[^;'"()]*?from\s*)?["']([^"']+\.js)["']/g)) {
      if (match[1].startsWith('.')) pending.push(resolve(dirname(file), match[1]));
    }
  }
  return [...seen];
}
describe.skipIf(!existsSync(dist) && process.env.RV_EMBED_PRO_BUILT !== '1')('commercial embed bundle (requires dist-embed-pro; build separately)', () => {
  it('ships compiled code without sourcemaps or corresponding-source attribution', () => {
    for (const file of files(dist)) {
      expect(file).not.toMatch(/\.(map|tsx?|mts|cts)$/i);
      if (/\.(js|mjs|css|html)$/.test(file)) {
        const code = readFileSync(file, 'utf8');
        expect(code).not.toContain('sourceMappingURL');
        expect(code).not.toContain('Corresponding Source:');
      }
    }
    expect(readFileSync(entry, 'utf8')).toContain('Commercial License');
  });
  it('keeps the static entry closure below its gzip budget', () => {
    expect(closure().reduce((sum, file) => sum + gzipSync(readFileSync(file), { level: 9 }).length, 0)).toBeLessThanOrEqual(ENTRY_GZIP_LIMIT);
  });
  it('inherits contact shadows as a compiled lazy chunk outside its static entry closure', () => {
    const eager = new Set(closure());
    for (const file of eager) expect(readFileSync(file, 'utf8')).not.toContain('__rv_embed_contact_shadow');
    const shadows = files(dist).filter(file => file.endsWith('.js') && readFileSync(file, 'utf8').includes('__rv_embed_contact_shadow'));
    expect(shadows).toHaveLength(1);
    expect(eager.has(shadows[0])).toBe(false);
    expect(readFileSync(shadows[0], 'utf8')).toContain('Commercial License');
  });
  it('contains no React DOM, MUI or Monaco in any emitted application chunk', () => {
    for (const file of files(dist).filter(f => f.endsWith('.js') && !f.includes('draco'))) {
      expect(readFileSync(file, 'utf8')).not.toMatch(/react-dom|@mui|monaco/);
    }
  });
});
