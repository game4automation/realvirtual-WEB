// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { closeSync, existsSync, ftruncateSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, describe, expect, it } from 'vitest';
import { assertWorkspaceGuards, buildEnvironment } from '../scripts/_workspace-lib.mjs';
import { assertWebDistGuards, stageWebDist } from '../scripts/_web-dist.mjs';
import { MAX_DELIVERY_FILE_BYTES } from '../scripts/_rv-guards.mjs';

const temporary: string[] = [];
afterEach(() => temporary.splice(0).forEach(path => rmSync(path, { recursive: true, force: true })));
function write(path: string, text: string): void {
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, text);
}
function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'rv-web-dist-'));
  temporary.push(root);
  const workspace = join(root, 'workspace');
  const distDir = join(workspace, 'realvirtual-web', 'dist');
  write(join(distDir, 'index.html'), '<html>fixture</html>');
  write(join(distDir, 'feature-chunks.json'), JSON.stringify({ sample: { files: ['assets/sample.js'] } }));
  write(join(distDir, 'assets/sample.js'), 'export default 1;');
  write(join(distDir, '.rv-build-provenance.json'), JSON.stringify({ mode: 'private', sourceTreeSha256: 'a'.repeat(64) }));
  return { root, workspace, distDir, delivered: join(workspace, 'realvirtual-web-dist') };
}

describe('delivered production build', () => {
  it('copies clean output, renames only provenance, keeps thumbnails, and replaces stale files', () => {
    const f = fixture();
    for (const path of ['.thumbnails/a.webp', 'library/items/.thumbnails/a.png', 'demo/.thumbnails/a.jpg', 'models/library/.thumbnails/a.jpeg']) {
      write(join(f.distDir, path), 'image fixture');
    }
    // Vite copies public assets verbatim, including directory names normally ignored in sources.
    for (const path of ['assets/dist/a.js', 'assets/node_modules/a.js']) write(join(f.distDir, path), 'export default 2;');
    write(join(f.delivered, 'stale.js'), 'stale');
    expect(stageWebDist(f.workspace, f)).toEqual({ provenanceId: 'a'.repeat(64) });
    expect(existsSync(join(f.delivered, 'stale.js'))).toBe(false);
    expect(existsSync(join(f.delivered, '.rv-build-provenance.json'))).toBe(false);
    expect(readFileSync(join(f.delivered, 'rv-build-provenance.json'), 'utf8'))
      .toBe(readFileSync(join(f.distDir, '.rv-build-provenance.json'), 'utf8'));
    for (const path of ['.thumbnails/a.webp', 'library/items/.thumbnails/a.png', 'demo/.thumbnails/a.jpg', 'models/library/.thumbnails/a.jpeg', 'assets/dist/a.js', 'assets/node_modules/a.js']) {
      expect(readFileSync(join(f.delivered, path), 'utf8')).toBe(readFileSync(join(f.distDir, path), 'utf8'));
    }
    expect(() => assertWebDistGuards(f.workspace)).not.toThrow();
  });

  it.each([
    ['assets/app.js.map', '{}', 'WEB_DIST_SOURCE_REJECTED'],
    ['assets/source.ts', 'export const secret = 1;', 'WEB_DIST_SOURCE_REJECTED'],
    ['assets/source.tsx', 'export default 1;', 'WEB_DIST_SOURCE_REJECTED'],
    ['assets/source.mts', 'export default 1;', 'WEB_DIST_SOURCE_REJECTED'],
    ['assets/source.cts', 'export default 1;', 'WEB_DIST_SOURCE_REJECTED'],
    ['assets/app.js', 'export default 1;\n//# sourceMappingURL=data:application/json;base64,e30=', 'WEB_DIST_SOURCE_REJECTED'],
    ['assets/app.css', 'body{}/*# sourceMappingURL=data:application/json;base64,e30= */', 'WEB_DIST_SOURCE_REJECTED'],
    ['page.html', '<script>//# sourceMappingURL=data:application/json;base64,e30=</script>', 'WEB_DIST_SOURCE_REJECTED'],
    ['.private', 'private', 'WEB_DIST_DOT_PATH_REJECTED'],
    ['assets/.cache/a.json', '{}', 'WEB_DIST_DOT_PATH_REJECTED'],
    ['assets/.rv-build-provenance.json', '{}', 'WEB_DIST_DOT_PATH_REJECTED'],
    ['.thumbnails/x.js', 'export default 1;', 'WEB_DIST_THUMBNAIL_REJECTED'],
    ['library/.Thumbnails/a.webp', 'image', 'WEB_DIST_DOT_PATH_REJECTED'],
  ])('rejects %s with a named failure', (path, contents, code) => {
    const f = fixture();
    write(join(f.distDir, path), contents);
    expect(() => stageWebDist(f.workspace, f)).toThrow(code);
  });

  it.each(['index.html', 'feature-chunks.json'])('requires %s', (name) => {
    const f = fixture();
    rmSync(join(f.distDir, name));
    expect(() => stageWebDist(f.workspace, f)).toThrow('WEB_DIST_REQUIRED_FILE_MISSING');
  });

  it('requires private build provenance and refuses a provenance rename collision', () => {
    const f = fixture();
    const path = join(f.distDir, '.rv-build-provenance.json');
    rmSync(path);
    expect(() => stageWebDist(f.workspace, f)).toThrow('WEB_DIST_PROVENANCE_INVALID');
    write(path, JSON.stringify({ mode: 'demo', sourceTreeSha256: 'a'.repeat(64) }));
    expect(() => stageWebDist(f.workspace, f)).toThrow('WEB_DIST_PROVENANCE_INVALID');
    write(path, JSON.stringify({ mode: 'private', sourceTreeSha256: 'a'.repeat(64) }));
    write(join(f.distDir, 'rv-build-provenance.json'), '{}');
    expect(() => stageWebDist(f.workspace, f)).toThrow('WEB_DIST_PROVENANCE_INVALID');
  });

  it('rejects a directory link before following it', () => {
    const f = fixture();
    const outside = join(f.root, 'outside');
    mkdirSync(outside);
    symlinkSync(outside, join(f.distDir, 'linked'), 'junction');
    expect(() => stageWebDist(f.workspace, f)).toThrow('WEB_DIST_LINK_REJECTED');
  });

  it.each(['assets/app.js', 'assets/dist/app.js', 'assets/node_modules/app.js', 'assets/app.css', 'settings.json', 'index.html'])('scans build-time secrets in %s', (path) => {
    const f = fixture();
    stageWebDist(f.workspace, f);
    const key = ['sk', 'aB3dE5gH7jK9mN2pQ4rS6tV8wX0yZ1cD'].join('-');
    write(join(f.delivered, path), `var apiKey=${JSON.stringify(key)};`);
    expect(() => assertWebDistGuards(f.workspace)).toThrow('WEB_DIST_SECRET_CONTENT');
  });

  it('keeps PEM, JWS and licence patterns while allowing dense vendor strings', () => {
    const f = fixture();
    stageWebDist(f.workspace, f);
    const path = join(f.delivered, 'assets/app.js');
    write(path, 'const dense="aB3dE5gH7jK9mN2pQ4rS6tV8wX0yZ1cD";');
    expect(() => assertWebDistGuards(f.workspace)).not.toThrow();
    // A minified stylesheet chains long class names with dots; that is not a token.
    write(join(f.delivered, 'assets/app.css'), '.rv-asset-editor-panel-header.rv-asset-editor-panel-active.rv-asset-editor-panel-compact{color:red}');
    expect(() => assertWebDistGuards(f.workspace)).not.toThrow();
    for (const value of [
      ['-----', 'BEGIN PRIVATE KEY', '-----'].join(''),
      ['eyJhbGciOiJSUzI1NiJ9X1', 'eyJzdWIiOiJmaXh0dXJlIn0', 'SyntheticSignature123456'].join('.'),
      ['RVC1', 'syntheticfixturevalue'].join('-'),
    ]) {
      write(path, JSON.stringify(value));
      expect(() => assertWebDistGuards(f.workspace)).toThrow('WEB_DIST_SECRET_CONTENT');
    }
  });

  it('rejects unfetched LFS pointers in build assets', () => {
    const f = fixture();
    stageWebDist(f.workspace, f);
    write(join(f.delivered, 'assets/model.glb'), 'version https://git-lfs.github.com/spec/v1\noid sha256:' + 'a'.repeat(64) + '\nsize 123\n');
    expect(() => assertWebDistGuards(f.workspace)).toThrow('WEB_DIST_LFS_POINTER');
  });

  it('checks file sizes even inside nested build directory names', () => {
    const f = fixture();
    stageWebDist(f.workspace, f);
    const path = join(f.delivered, 'assets/node_modules/large.bin');
    write(path, '');
    const handle = openSync(path, 'r+');
    try { ftruncateSync(handle, MAX_DELIVERY_FILE_BYTES + 1); } finally { closeSync(handle); }
    expect(() => assertWebDistGuards(f.workspace)).toThrow('WEB_DIST_OVERSIZED_FILE');
  });

  it('exempts exactly the top-level build folder from foreign-name scanning', () => {
    const f = fixture();
    stageWebDist(f.workspace, f);
    write(join(f.delivered, 'assets/other-tenant.js'), 'export default 1;');
    const options = { knownProjectKeys: ['other-tenant'] };
    expect(() => assertWorkspaceGuards(f.workspace, options)).not.toThrow();
    for (const prefix of ['realvirtual-web-dist-copy', 'nested/realvirtual-web-dist', 'realvirtual-web/public']) {
      const path = join(f.workspace, prefix, 'other-tenant.js');
      write(path, 'export default 1;');
      expect(() => assertWorkspaceGuards(f.workspace, options)).toThrow(/Foreign customer name/);
      rmSync(path);
    }
  });

  it('removes internal and source-map flags from the private build environment', () => {
    const f = fixture();
    const inherited = { RV_INTERNAL: '1', RV_SOURCEMAP: '1', VITE_PUBLIC_BUILD: '1', KEEP: 'value' };
    const env = buildEnvironment(f.workspace, join(f.workspace, 'realvirtual-web'), { mode: 'private', noticesTier: 'commercial' }, inherited);
    expect(env).not.toHaveProperty('RV_INTERNAL');
    expect(env).not.toHaveProperty('RV_SOURCEMAP');
    expect(env).not.toHaveProperty('VITE_PUBLIC_BUILD');
    expect(env.VITE_PRIVATE_BUILD).toBe('1');
    expect(env.RV_NOTICES_TIER).toBe('commercial');
    expect(env.KEEP).toBe('value');
    expect(inherited.RV_INTERNAL).toBe('1');
  });
});
