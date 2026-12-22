// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * _rv-guards — the consolidated delivery/publish guards (plan-700 Phase 2).
 *
 * Two things are tested here, and the second matters more than the first:
 *
 *  1. that the rules are right, and
 *  2. that they are the ONLY copy.
 *
 * The consolidation is worth nothing if a caller regrows its own secret list a
 * year from now — that is exactly how the four drifting copies came about, and
 * how `connect/secrets.local.json` ended up in none of them. The drift test at
 * the bottom greps the four call sites and fails on a local pattern array.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { shareGlbBytes } from './helpers/share-glb-fixture';

import {
  PROJECT_KINDS,
  assertPublishTarget,
  isProjectKind,
  isSecretFileName,
  isSecretPath,
  isDeniedProjectArtifactPath,
  isDeniedProjectArtifact,
  isProjectAssetSkipDir,
  knownProjectKeys,
  assertNoSecrets,
  secretContentViolation,
  secretScanParts,
  containsHighEntropyFragment,
  isAllowedSecretSchemaPath,
  isCredentialPropertyName,
  isSecretReferenceValue,
  plaintextSecretPaths,
  collectSecretRefKeys,
  parseProjectIgnoreRules,
  hostedDeployDenyReason,
  isHostedDeployDenied,
} from '../scripts/_rv-guards.mjs';

import { isExcludedFromExport } from '../src/core/project/rv-project-transport';
import { GITIGNORE_TEMPLATE, PROJECT_GIT_TEMPLATES, RVPROJECTIGNORE_TEMPLATE } from '../src/core/project/templates/project-git-templates';

it('keeps shared deploy targets independent of partner publishing rules', () => {
  expect(() => assertPublishTarget({ code: 'dev' }, 'deploy:public')).not.toThrow();
  for (const code of ['packaging-line', 'demorobotics', 'UR10e-Workcell', 'LaserWelding']) {
    expect(() => assertPublishTarget({ kind: 'demo', code }, 'deploy:private')).not.toThrow();
  }
  expect(() => assertPublishTarget({ code: 'examples' }, 'deploy:private')).toThrow(/reserved/);
});

// One table exercises both copies of the secret policy, including every old
// entry with arbitrary copy suffixes. These regressions fail before the fix.
const SECRET_BASE_NAMES = [
  '.env', '.env.local', '.environment', '.npmrc', 'mcp_auth_token', '.mcp_auth_token',
  'foo.mcp_auth_token', 'secrets.local.json', 'x.secrets.json', 'key.pem',
  'cert.p12', 'cert.pfx', 'key.snk', 'id_rsa', 'id_dsa', 'id_ecdsa', 'id_ed25519',
  'release.keystore', 'credentials', 'credentials.json', 'service-account-x.json', '.contracts',
  '.rv-0123456789abcdef0123456789abcdef.tmp', '.rv-ABCDEF0123456789ABCDEF0123456789.bak',
];
const COPY_SUFFIXES = ['', '.bak', '.tmp', '.bak.1', '~', '.orig', '.arbitrary-copy_42~.2'];
const SECRET_SAMPLES = SECRET_BASE_NAMES.flatMap(name => COPY_SUFFIXES.map(suffix => name + suffix));
const ALLOWED_SAMPLES = [
  'project.json.bak', 'project.json', 'settings.json', 'model.glb', 'model.glb.bak', 'scripts/a.ts',
  'credentials-guide.md', 'pem-notes.txt', 'my.pemx', 'id_rsa_readme.md', 'secrets.md', 'service-accounts.md',
  'id_rsa.pub', 'id_rsa.pub.bak', 'id_ed25519.pub', 'id_ed25519.pub~',
  'README.md', 'environment.ts', 'p12-adapter.ts', '.rv-not-a-hash.tmp',
  '.rv-0123456789abcdef0123456789abcde.tmp', '.rv-0123456789abcdef0123456789abcdef0.bak',
  '.rv-0123456789abcdef0123456789abcdeg.tmp', '.rv-0123456789abcdef0123456789abcdef.json',
];
const SECRET_POLICY_SAMPLES = [
  ...SECRET_SAMPLES.map(name => ({ name, secret: true })),
  ...ALLOWED_SAMPLES.map(name => ({ name, secret: false })),
];

const SCRIPTS = resolve(__dirname, '../scripts');

let root: string;
beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'rv-guards-')); });
afterEach(() => { rmSync(root, { recursive: true, force: true }); });

it('pins only static demo and library documents in the viewer build', async () => {
  const { resolveConfig } = await import('vite');
  const publicDir = join(root, 'public');
  for (const dir of ['demo-realvirtual', 'library/Parts', 'other']) mkdirSync(join(publicDir, dir), { recursive: true });
  const doc = Buffer.from(shareGlbBytes());
  const paths = ['demo-realvirtual/Yard.glb', 'library/Parts/Part.GLB'];
  for (const path of [...paths, 'other/Extra.glb']) writeFileSync(join(publicDir, path), doc);
  writeFileSync(join(publicDir, 'demo-realvirtual/project.json'), '{}');
  writeFileSync(join(publicDir, 'demo-realvirtual/runtime.js'), 'export default {}');
  const config = await resolveConfig({ configFile: resolve('vite.config.ts'), publicDir,
    cacheDir: join(root, 'cache'), logLevel: 'error' }, 'build');
  const plugin = config.plugins.find(p => p.name === 'rv-bundled-documents')!;
  type Output = { fileName: string; source: string };
  const assets = new Map<string, string>();
  const buildStart = plugin.buildStart as unknown as (this: { emitFile(file: Output): void }) => void;
  buildStart.call({ emitFile: file => { assets.set(file.fileName, file.source); } });
  const hash = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
  const pins = JSON.parse(config.define!.__RV_BUNDLED_INDEXES__);
  const docs = assets.get('assets/rv-documents-' + pins.documents + '.json')!;
  const projects = assets.get('assets/rv-projects-' + pins.projects + '.json')!;
  expect(hash(docs)).toBe(pins.documents);
  expect(hash(projects)).toBe(pins.projects);
  expect(JSON.parse(docs)).toEqual(paths.map(path => ({ path, sha256: hash(doc) })));
  expect(JSON.parse(projects)).toEqual([{ path: 'demo-realvirtual/project.json', sha256: hash('{}') }]);
});

describe('secret file names', () => {
  it('keeps the export and tooling secret policies in step, including CONNECT copies (B11)', () => {
    expect(isSecretFileName('secrets.local.json')).toBe(true);
    expect(isSecretPath('connect/secrets.local.json')).toBe(true);
    expect(isSecretFileName('gateway.secrets.json')).toBe(true);
    for (const { name, secret } of SECRET_POLICY_SAMPLES) {
      for (const path of [name, `connect/${name}`, `deep\\connect\\${name.toUpperCase()}`]) {
        expect(isSecretPath(path), path).toBe(secret);
        expect(isExcludedFromExport(path), path).toBe(secret);
      }
    }
    // The underscore starts a different filename, not a backup of id_rsa.
    expect(isExcludedFromExport('id_rsa_readme.md')).toBe(false);
    // A secret-named directory cannot smuggle its children through either guard.
    for (const name of SECRET_SAMPLES) {
      const path = `nested/${name}/ordinary.txt`;
      expect(isSecretPath(path), path).toBe(true);
      expect(isExcludedFromExport(path), path).toBe(true);
    }
  });

  it.each(SECRET_SAMPLES)('recognises the secret or copy %s', (name) => {
    expect(isSecretFileName(name)).toBe(true);
    expect(hostedDeployDenyReason(`connect/${name}`)).toBe('secret');
    expect(isDeniedProjectArtifactPath(`connect/${name}`)).toBe(true);
  });

  it.each(ALLOWED_SAMPLES)('does not classify ordinary content or a public key as secret: %s', (name) => {
    expect(isSecretPath(name)).toBe(false);
  });

  it('blocks secret backup/temp variants while keeping manifest backups available', () => {
    for (const name of ['secrets.local.json.bak', 'secrets.local.json.tmp', 'server.pem.bak', 'id_rsa.tmp', '.npmrc.bak.tmp']) {
      expect(isSecretFileName(name), name).toBe(true);
      expect(isSecretPath(`connect/${name}/child.json`), name).toBe(true);
    }
    expect(isSecretPath('project.json.bak')).toBe(false);
    expect(isSecretPath('.trash/project.json.bak')).toBe(false);
  });

  it('recognises the classic secret shapes', () => {
    for (const name of [
      '.env', '.env.local', '.env.production', '.npmrc', '.mcp_auth_token',
      'server.pem', 'cert.p12', 'cert.pfx', 'key.snk', 'id_rsa', 'id_ed25519',
      'release.keystore', 'credentials.json', 'service-account-prod.json',
    ]) {
      expect(isSecretFileName(name), name).toBe(true);
    }
  });

  it('does not flag ordinary project content', () => {
    for (const name of [
      'project.json', 'settings.json', 'model.glb', 'README.md',
      'environment.ts', 'credentials-guide.md', 'p12-adapter.ts',
    ]) {
      expect(isSecretFileName(name), name).toBe(false);
    }
  });

  it('matches a secret in any path segment, not only the last one', () => {
    expect(isSecretPath('a/b/.env.local')).toBe(true);
    expect(isSecretPath('.env.d/config')).toBe(true);
    expect(isSecretPath('models/machine.glb')).toBe(false);
  });

  it('refuses the confidential .contracts folder at any depth', () => {
    expect(isSecretPath('.contracts/README.md')).toBe(true);
    expect(isSecretPath('projects/Contoso/.contracts/offer.pdf')).toBe(true);
    expect(hostedDeployDenyReason('.contracts/offer.pdf')).toBe('secret');
    expect(isSecretPath('docs/contracts/overview.md')).toBe(false);
  });
});

describe('project secret ignore templates', () => {
  it('writes a .gitignore as well as .rvprojectignore into new projects', () => {
    expect(PROJECT_GIT_TEMPLATES).toContainEqual({ name: '.gitignore', contents: GITIGNORE_TEMPLATE, onlyIfMissing: true });
  });

  it('limits .gitignore to secrets, leaving cache and ordinary temp files to the owner', () => {
    const rules = parseProjectIgnoreRules(GITIGNORE_TEMPLATE);
    for (const name of ['.cad-cache', '.trash', 'scratch.tmp', 'project.json.bak', '.DS_Store', 'Thumbs.db']) {
      expect(rules.some(rule => rule.re.test(name)), name).toBe(false);
    }
  });

  it.each([['.gitignore', GITIGNORE_TEMPLATE], ['.rvprojectignore', RVPROJECTIGNORE_TEMPLATE]])(
    '%s ignores CONNECT backups, temporary files and secret sidecar copies', (_name, template) => {
      // These templates use the shared gitignore-lite subset: test the globs
      // directly rather than letting the built-in secret predicate mask a gap.
      const rules = parseProjectIgnoreRules(template);
      const ignored = (path: string) => rules.some(rule => path.split('/').some(segment => rule.re.test(segment)));
      for (const name of [
        'secrets.local.json', 'secrets.local.json.bak', 'secrets.local.json.tmp',
        'secrets.local.json.bak.1', 'secrets.local.json~', 'x.secrets.json.bak', 'x.secrets.json.tmp',
        '.rv-0123456789abcdef0123456789abcdef.tmp', '.rv-0123456789abcdef0123456789abcdef.bak',
        '.mcp_auth_token.bak', 'key.pem.bak', 'cert.p12.orig', 'cert.pfx~', 'credentials.json.tmp',
      ]) expect(ignored(`connect/${name}`), name).toBe(true);
      // The pre-existing *.tmp rule and the intentionally broad .rv-* globs
      // also ignore non-secret temporary/helper names; ordinary backups stay.
      for (const name of ALLOWED_SAMPLES.filter(name => !name.endsWith('.tmp') && !name.startsWith('.rv-'))) {
        expect(ignored(name), name).toBe(false);
      }
    },
  );
});

describe('denied project artefacts', () => {
  it('denies derived RAG data at any depth', () => {
    for (const rel of [
      'index/state.bin', 'runtime/foo.bin', 'assets/RUNTIME/x.bin',
      'vector-index.json', 'docs/VECTOR-INDEX.json', 'a/b.summary.json', 'secret.key',
    ]) {
      expect(isDeniedProjectArtifactPath(rel), rel).toBe(true);
    }
  });

  it('denies configuration files that can carry credentials', () => {
    for (const rel of ['project.json', 'project-config.json', 'llm.json', 'comments.json']) {
      expect(isDeniedProjectArtifactPath(rel), rel).toBe(true);
    }
  });

  it('keeps real assets, including a nested folder whose name is a top-level skip name', () => {
    for (const rel of ['docs/manual.pdf', 'assets/branding/logo.png', 'docs/scripts/how-to.md']) {
      expect(isDeniedProjectArtifactPath(rel), rel).toBe(false);
    }
  });

  it('separates the shallow skip list from the recursive artefact rule', () => {
    expect(isProjectAssetSkipDir('models')).toBe(true);
    expect(isProjectAssetSkipDir('scripts')).toBe(true);
    // CAD sources never travel: case-insensitive, the editor writes `CAD/`.
    expect(isProjectAssetSkipDir('CAD')).toBe(true);
    expect(isProjectAssetSkipDir('docs')).toBe(false);
    // The same name one level down is content, not machinery:
    expect(isDeniedProjectArtifactPath('docs/scripts/x.md')).toBe(false);
  });

  it('treats a path outside the project root as none of its business', () => {
    expect(isDeniedProjectArtifact('/a/project', '/a/other/index/x.bin')).toBe(false);
    expect(isDeniedProjectArtifact('/a/project', '/a/project/index/x.bin')).toBe(true);
  });
});

describe('knownProjectKeys', () => {
  it('returns exactly the folders under projects/ that carry a manifest', () => {
    for (const name of ['alpha', 'beta', 'gamma']) {
      mkdirSync(join(root, 'projects', name), { recursive: true });
      writeFileSync(join(root, 'projects', name, 'project.json'), '{}');
    }
    mkdirSync(join(root, 'projects', 'scratch'), { recursive: true });
    mkdirSync(join(root, 'projects', '.hidden'), { recursive: true });
    expect(knownProjectKeys(root)).toEqual(['alpha', 'beta', 'gamma']);
  });

  it('returns an empty list rather than throwing when there is no projects/ folder', () => {
    expect(knownProjectKeys(root)).toEqual([]);
  });

  /**
   * plan-434 §2.6. The filter exists for one caller — the foreign-customer-name
   * guard — and the property it needs is that a folder only counts as a customer
   * name when it SAYS so. Anything else (no kind, a typo, an unreadable file)
   * must fall out of the customer list rather than into it.
   */
  describe('kind filter', () => {
    it('shares the five supported manifest kinds', () => {
      expect(PROJECT_KINDS).toEqual(['library', 'customer', 'demo', 'internal', 'examples']);
      for (const kind of PROJECT_KINDS) expect(isProjectKind(kind)).toBe(true);
      for (const kind of ['future', 'Library', null, 42]) expect(isProjectKind(kind)).toBe(false);
    });
    const write = (name: string, manifest: string) => {
      mkdirSync(join(root, 'projects', name), { recursive: true });
      writeFileSync(join(root, 'projects', name, 'project.json'), manifest);
    };

    it('narrows to the folders declaring that kind, and leaves the unfiltered call alone', () => {
      write('acme', '{"kind":"customer"}');
      write('showroom', '{"kind":"demo"}');
      write('scratch', '{"kind":"internal"}');
      write('parts', '{"kind":"library"}');

      expect(knownProjectKeys(root, { kind: 'customer' })).toEqual(['acme']);
      expect(knownProjectKeys(root, { kind: 'demo' })).toEqual(['showroom']);
      expect(knownProjectKeys(root, { kind: 'library' })).toEqual(['parts']);
      expect(knownProjectKeys(root)).toEqual(['acme', 'parts', 'scratch', 'showroom']);
    });

    it('never counts an unmigrated, mistyped or unreadable manifest as a customer', () => {
      write('legacy', '{}');                       // pre-migration: no kind at all
      write('typo', '{"kind":"Customer"}');        // outside the enum
      write('retired', '{"kind":"seed"}');         // the kind plan-434 removed
      write('broken', '{ not json');

      expect(knownProjectKeys(root, { kind: 'customer' })).toEqual([]);
      expect(knownProjectKeys(root)).toEqual(['broken', 'legacy', 'retired', 'typo']);
    });
  });
});

describe('assertNoSecrets', () => {
  it.each(['secrets.local.json.bak', 'secrets.local.json.tmp', '.rv-0123456789abcdef0123456789abcdef.bak'])(
    'the delivery guard also refuses %s', async (name) => {
      const { assertWorkspaceGuards } = await import('../scripts/_workspace-lib.mjs');
      mkdirSync(join(root, 'connect'), { recursive: true });
      writeFileSync(join(root, 'connect', name), 'opaque bytes');
      expect(() => assertWorkspaceGuards(root)).toThrow(/Secret-bearing/);
    },
  );

  it.each(['secrets.local.json.bak', 'secrets.local.json.tmp', '.rv-0123456789abcdef0123456789abcdef.bak'])(
    'refuses %s even when its extension would escape content scanning', (name) => {
      mkdirSync(join(root, 'connect'), { recursive: true });
      writeFileSync(join(root, 'connect', name), 'opaque bytes');
      expect(() => assertNoSecrets(root)).toThrow(`Secret-bearing file is forbidden: connect/${name}`);
    },
  );
  it('throws on a secret file and names it', () => {
    mkdirSync(join(root, 'connect'), { recursive: true });
    writeFileSync(join(root, 'connect', 'secrets.local.json'), '{"ApiKey":"x"}');
    expect(() => assertNoSecrets(root)).toThrow(/secrets\.local\.json/);
  });

  it('passes a clean tree', () => {
    mkdirSync(join(root, 'docs'), { recursive: true });
    writeFileSync(join(root, 'docs', 'manual.md'), '# Manual\n');
    writeFileSync(join(root, 'project.json'), '{"name":"p"}');
    expect(() => assertNoSecrets(root)).not.toThrow();
  });
});

describe('secretContentViolation', () => {
  it('flags a PEM block and a token-shaped literal', () => {
    expect(secretContentViolation('a.ts', '.ts', '-----BEGIN PRIVATE KEY-----')).toMatch(/PEM/);
    expect(secretContentViolation('a.ts', '.ts', 'const k = "ghp_abcdefghijklmnopqrstuvwxyz01";')).toMatch(/Token-like/);
  });

  it('leaves an ordinary source file alone', () => {
    expect(secretContentViolation('a.ts', '.ts', 'export const speed = 100; // mm/s')).toBeNull();
  });

  /**
   * The identifier band, both edges of it.
   *
   * These two names aborted every customer delivery: their CamelCase middle runs 25-26 characters,
   * over the old 24-character segment cap, so the separated-identifier exemption never applied and
   * a contract-test name read as a leaked token. The cap moved to 30 — still under the 33 that the
   * calibration comment claims for real token formats, which the second half asserts.
   */
  it('excuses long compound engineering identifiers', () => {
    for (const name of ['myShares_DeleteRemovesAndReturns410', 'upload_CrossOwnerConfirmOrDelete_403']) {
      expect(containsHighEntropyFragment(name), name).toBe(false);
      expect(secretContentViolation('a.tsx', '.tsx', `// see \`${name}\``), name).toBeNull();
    }
  });

  it('still catches a real token behind an identifier-shaped prefix', () => {
    // One dense run and no separator inside it — the shape the raised cap must not excuse.
    // Assembled at runtime so the literal never looks like a live Stripe key to
    // GitHub push protection (it blocked the mirror snapshot on this fixture).
    expect(containsHighEntropyFragment(['sk', 'live', '9dK2mQ7pXbR4tYw1LzA6vNc8HjE3sFgU'].join('_'))).toBe(true);
    expect(containsHighEntropyFragment('aws_secret_wJalrXUtnFEMIK7MDENGbPxRfiCYEXAMPLEKEY')).toBe(true);
  });

  /**
   * The boundary itself, stated rather than implied — this is what raising the cap cost.
   *
   * A random run behind a separator prefix is detected from 30 characters up and excused below.
   * The previous edge was 24, so what opened is the 24..29 band. Every token format named in the
   * calibration comment keeps a run of 33+, which is why the band is believed to hold false
   * positives only; if a real format ever lands in it, this test is the place that has to change.
   */
  it('detects a random run from 30 characters and excuses shorter ones', () => {
    const random = 'A7bK9mQ2xR4tY6wL1zN8vC3hJ5sF0pT1uV2';
    expect(containsHighEntropyFragment(`prefix_${random.slice(0, 30)}`)).toBe(true);
    expect(containsHighEntropyFragment(`prefix_${random.slice(0, 29)}`)).toBe(false);
  });
});

/**
 * plan-679 Phase 1 — the scanner reads JS-family sources through the TypeScript parser.
 *
 * The quote pairer treated every apostrophe as a literal start, comments included: two of them in
 * two comments of `runtime-stage-export.ts` made one "literal" over code, and the entropy check
 * refused every 6.5.0 delivery (f482cba4 reworded the comments). The fixture below is that file in
 * its ORIGINAL wording.
 *
 * Every secret here is assembled at runtime so this test file never carries one as a literal.
 */
describe('comment-aware secret scan (plan-679)', () => {
  // A 35-character dense identifier: harmless in code, a "high-entropy literal" once a quote
  // pairer reads it as part of a string.
  const CODE_RUN = 'computeSegmentBoundsForChunkIndex42';
  const SECRET = ['Zq8', 'Lm3Xv9', 'Rt2Wb7Nk4', 'Ps6Hd1Gf5Jc0Yu'].join('');
  const GHP = ['ghp', '_', 'abcdefghijklmnopqrstuvwxyz01'].join('');
  const NO_PARSER = { loadTypeScript: () => null };
  const lines = (...parts: string[]) => parts.join('\n');
  const regression = readFileSync(resolve(__dirname, 'fixtures/secret-scan/runtime-stage-export.f482cba4.ts.txt'), 'utf8');

  it('the f482cba4 file in its original wording is clean', () => {
    expect(secretContentViolation('src/plugins/usd-live-link/runtime-stage-export.ts', '.ts', regression)).toBeNull();
  });

  it('without the parser the JS family falls back to the old reader (and its false positive)', () => {
    const fallbacks: string[] = [];
    const parts = secretScanParts(regression, 'src/x.ts', '.ts', { ...NO_PARSER, onFallback: (m: string) => fallbacks.push(m) });
    expect(parts.parser).toBe('fallback');
    expect(fallbacks).toHaveLength(1);
    expect(secretContentViolation('src/x.ts', '.ts', regression, NO_PARSER)).toMatch(/High-entropy/);
  });

  it('apostrophes in line and block comments open no literal', () => {
    const source = lines(
      `// the drive's position`,
      `const ${CODE_RUN} = 1;`,
      `/* it's here ... don't */`,
      `const b = ${CODE_RUN} + 1; // last tick's value`,
    );
    expect(secretContentViolation('src/a.ts', '.ts', source, NO_PARSER)).toMatch(/High-entropy/);
    expect(secretContentViolation('src/a.ts', '.ts', source)).toBeNull();
  });

  it('a URL with // inside a string is a literal, not a comment', () => {
    const source = lines(`const u = "https://x.y/a//b"; const s = 'it';`, `const ${CODE_RUN} = s;`);
    const parts = secretScanParts(source, 'src/a.ts', '.ts');
    expect(parts.literals).toEqual(['https://x.y/a//b', 'it']);
    expect(parts.prose).toEqual([]);
    expect(secretContentViolation('src/a.ts', '.ts', source)).toBeNull();
  });

  it('reads JSX text as prose and JSX attributes as literals', () => {
    const clean = lines(
      `export const A = () => <p>Don't touch, it's hot</p>;`,
      `const ${CODE_RUN} = 2;`,
      `export const B = () => <Foo title="it's" />;`,
    );
    expect(secretContentViolation('src/a.tsx', '.tsx', clean)).toBeNull();
    expect(secretContentViolation('src/a.tsx', '.tsx', `export const C = () => <Foo token="${SECRET}" />;`)).toMatch(/High-entropy/);
  });

  it('reads nested templates correctly', () => {
    const source = 'const t = `${a ? \'x\' : `y${b}`}`;';
    const parts = secretScanParts(source, 'src/a.ts', '.ts');
    expect(parts.literals).toEqual(expect.arrayContaining(['x', 'y', '']));
    expect(parts.prose).toEqual([]);
  });

  it('a regex literal is no literal start for the quote inside it', () => {
    const source = lines(
      `const q = /['"]/g;`,
      `function f(x: boolean, y: string) { if (x) /a'b/.test(y); return /a'b/; }`,
      `const ${CODE_RUN} = 3; // it's fine`,
    );
    expect(secretContentViolation('src/a.ts', '.ts', source)).toBeNull();
  });

  it('a division followed by an apostrophe comment stays clean', () => {
    const source = lines(`const r = a / b / c; // the result's unit`, `const ${CODE_RUN} = r; // it's mm`);
    expect(secretContentViolation('src/a.ts', '.ts', source)).toBeNull();
  });

  it('still reports a real secret after JSX, regex and template constructs', () => {
    for (const [ext, prefix] of [
      ['.tsx', `const A = () => <p>Don't</p>;`],
      ['.ts', `const q = /['"]/g; if (q) /a'b/.test('x');`],
      ['.ts', 'const t = `${a ? \'x\' : `y${b}`}`;'],
    ] as const) {
      expect(secretContentViolation(`src/a${ext}`, ext, lines(prefix, `const k = '${SECRET}';`)), prefix).toMatch(/High-entropy/);
    }
  });

  it('a known token format in a comment or JSX text is still a leak', () => {
    expect(secretContentViolation('src/a.ts', '.ts', `// key: ${GHP}\nexport const x = 1;`)).toMatch(/Token-like/);
    expect(secretContentViolation('src/a.tsx', '.tsx', `export const A = () => <p>${GHP}</p>;`)).toMatch(/Token-like/);
    // ...but entropy alone in prose is not judged (that is the false positive being fixed).
    expect(secretContentViolation('src/a.ts', '.ts', `// ${SECRET}\nexport const x = 1;`)).toBeNull();
  });

  it('a high-entropy string literal is still reported', () => {
    expect(secretContentViolation('src/a.ts', '.ts', `export const k = "${SECRET}";`)).toMatch(/High-entropy/);
  });

  it('a file with a syntax error still has its secret reported', () => {
    expect(secretContentViolation('src/a.ts', '.ts', `export const k = "${SECRET}";\nfunction ( {{ broken`)).toMatch(/High-entropy/);
  });

  it('text files: a word-internal apostrophe opens no literal, a quoted token still does', () => {
    expect(secretContentViolation('docs/a.md', '.md', lines(`We don't ship ${CODE_RUN} here,`, `it's internal.`))).toBeNull();
    expect(secretContentViolation('docs/a.md', '.md', `Paste '${SECRET}' here.`)).toMatch(/High-entropy/);
  });

  it('the delivery guard refuses to scan without the parser instead of falling back', async () => {
    const { assertWorkspaceGuards } = await import('../scripts/_workspace-lib.mjs');
    mkdirSync(join(root, 'src'), { recursive: true });
    writeFileSync(join(root, 'src', 'a.ts'), 'export const a = 1;\n');
    expect(() => assertWorkspaceGuards(root, NO_PARSER)).toThrow(/TypeScript parser/);
    expect(() => assertWorkspaceGuards(root)).not.toThrow();
  });

  it('assertNoSecrets (incoming trees) falls back with one warning', () => {
    mkdirSync(join(root, 'src'), { recursive: true });
    writeFileSync(join(root, 'src', 'a.ts'), 'export const a = 1;\n');
    writeFileSync(join(root, 'src', 'b.ts'), 'export const b = 2;\n');
    const warnings: string[] = [];
    expect(() => assertNoSecrets(root, { ...NO_PARSER, warn: (m: string) => warnings.push(m) })).not.toThrow();
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(/Falling back/);
  });

  it('a staged tree without node_modules is read with the parser of the executing checkout', () => {
    // `root` is a temp dir outside the repository: no node_modules anywhere above it.
    mkdirSync(join(root, 'src'), { recursive: true });
    writeFileSync(join(root, 'src', 'stage.ts'), regression);
    const warnings: string[] = [];
    expect(() => assertNoSecrets(root, { warn: (m: string) => warnings.push(m) })).not.toThrow();
    expect(warnings).toEqual([]);
  });
});

/**
 * The point of the whole module: one list, not five.
 *
 * Greps the four historical call sites for a locally defined pattern array. A
 * new copy is the exact regression this plan exists to prevent, and it is
 * invisible in review because each copy looks reasonable on its own.
 */
describe('no guard drift', () => {
  const CALLERS = [
    join(SCRIPTS, '_workspace-lib.mjs'),
    join(SCRIPTS, '_web-dist.mjs'),
    join(SCRIPTS, 'validate-project.mjs'),
    join(SCRIPTS, 'bunny-deploy.mjs'),
    join(SCRIPTS, 'assert-public-safe.mjs'),
    join(SCRIPTS, 'pull-customer-project.mjs'),
    join(SCRIPTS, '_bunny-lib.mjs'),
    join(SCRIPTS, '_demo-projects.mjs'),
    join(SCRIPTS, 'lib/rv-extension-delivery.mjs'),
    join(SCRIPTS, '_rv-private-assets.mjs'),
    resolve(SCRIPTS, '../../realvirtual-Connect~/tools/stage-project.mjs'),
  ];

  it.each(CALLERS)('%s defines no secret/deny list of its own', (file) => {
    let source: string;
    try {
      source = readFileSync(file, 'utf8');
    } catch {
      // The CONNECT repo is a sibling checkout and may be absent; a missing
      // caller cannot drift.
      return;
    }
    // Strip comments before matching: the call sites carry prose that names
    // these very files, and a comment explaining the rule must not trip it.
    const code = source
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .split('\n').filter(line => !/^\s*(\/\/|\*|#)/.test(line)).join('\n');

    for (const forbidden of [
      /const\s+SECRET_FILES\s*=/,
      /const\s+SECRET_FILE_PATTERNS\s*=/,
      /const\s+SECRET_SCAN_EXTENSIONS\s*=/,
      /const\s+KNOWN_SECRET_FORMAT\s*=/,
      /const\s+skipDirs\s*=\s*new\s+Set/,
      /knownProjectKeys\s*:\s*\[/,
    ]) {
      expect(code, `${file} must not redefine ${forbidden}`).not.toMatch(forbidden);
    }
  });

  it('the generator reads the project keys from disk instead of hardcoding them (B4)', () => {
    const source = readFileSync(join(SCRIPTS, 'generate-customer-workspace.mjs'), 'utf8');
    // Narrowed to customer projects in plan-434 §2.6 — still read from disk.
    expect(source).toMatch(/knownProjectKeys\(privateRoot, \{ kind: 'customer' \}\)/);
    expect(source).not.toMatch(/'acme3dhmi',\s*'Contoso'/);
  });
});

/**
 * plan-718 §2.6 / §9.4 — secrets as REFERENCES.
 *
 * The allowlist gains one entry and the module gains one concept; both live
 * here, in the single home, so `validate-project.mjs` can keep having no list of
 * its own (the drift test above is what enforces that).
 */
describe('secret references (plan-718)', () => {
  it('allows a $secretRef leaf in a connect config, and nothing beside it', () => {
    expect(isAllowedSecretSchemaPath(
      'connect/linie-1.connect.json',
      ['Interfaces', 0, 'Settings', 'Password', '$secretRef'],
    )).toBe(true);
    // The value the reference replaces is still scanned.
    expect(isAllowedSecretSchemaPath(
      'connect/linie-1.connect.json',
      ['Interfaces', 0, 'Settings', 'Password'],
    )).toBe(false);
    // And the allowance does not leak out of connect/.
    expect(isAllowedSecretSchemaPath('settings/x.json', ['A', '$secretRef'])).toBe(false);
  });

  it('keeps the three pre-718 allowances exactly as they were', () => {
    expect(isAllowedSecretSchemaPath('connect/project-config.json', ['Diagnosis', 'RequestyApiKey'])).toBe(true);
    expect(isAllowedSecretSchemaPath('connect/project-config.json', ['Agents', 'DeliveredApiKeys', 'acme'])).toBe(true);
    expect(isAllowedSecretSchemaPath('realvirtual-web/public/settings.json', ['connectLicensePrefill'])).toBe(true);
    expect(isAllowedSecretSchemaPath('connect/project-config.json', ['Diagnosis', 'Something'])).toBe(false);
  });

  it('knows a credential-named property from an innocent one', () => {
    for (const name of ['Password', 'password', 'ApiKey', 'clientSecret', 'AccessKey', 'Passphrase']) {
      expect(isCredentialPropertyName(name), name).toBe(true);
    }
    for (const name of ['KeyFile', 'Keyword', 'Monkey', 'Name', 'Host', 'Port']) {
      expect(isCredentialPropertyName(name), name).toBe(false);
    }
  });

  it('accepts only the two reference forms as "not a value"', () => {
    expect(isSecretReferenceValue({ $secretRef: 'plc.pw' })).toBe(true);
    expect(isSecretReferenceValue('${env:RV_PLC_PW}')).toBe(true);
    expect(isSecretReferenceValue('')).toBe(true);
    expect(isSecretReferenceValue(null)).toBe(true);
    expect(isSecretReferenceValue('hunter2')).toBe(false);
    expect(isSecretReferenceValue({ $secretRef: '' })).toBe(false);
    expect(isSecretReferenceValue({ ref: 'plc.pw' })).toBe(false);
    // Not a substitution, just a string that starts like one.
    expect(isSecretReferenceValue('${env:A} and more')).toBe(false);
  });

  it('finds a plaintext secret wherever it is nested, and only there', () => {
    expect(plaintextSecretPaths({
      Interfaces: [
        { Settings: { Password: 'hunter2', Host: '10.0.0.1' } },
        { Settings: { Password: { $secretRef: 'plc.pw' } } },
      ],
      KeyFile: 'certs/plc.pem',
    })).toEqual(['Interfaces.0.Settings.Password']);
    expect(plaintextSecretPaths({})).toEqual([]);
  });

  it('collects every $secretRef key, for the collision warning', () => {
    expect(collectSecretRefKeys({
      A: { Password: { $secretRef: 'plc.pw' } },
      B: [{ Token: { $secretRef: 'mqtt.token' } }],
      C: { $secretRef: '   ' },
    }).sort()).toEqual(['mqtt.token', 'plc.pw']);
  });
});

// ─── plan-759: hosted deploy deny list + .rvprojectignore ─────────────────

describe('hosted deploy deny list (plan-759 F1)', () => {
  const rules = parseProjectIgnoreRules('# derived\n.trash/\n*.log\n\n.env\nbuild/out/\n');

  it('parses the gitignore-lite template and refuses negation', () => {
    expect(rules.map((r) => r.source)).toEqual(['.trash/', '*.log', '.env', 'build/out/']);
    expect(rules[0].dirOnly).toBe(true);
    expect(rules[1].dirOnly).toBe(false);
    expect(rules[3].anchored).toBe(true);
    expect(() => parseProjectIgnoreRules('!keep.glb')).toThrow(/negation/);
  });

  it('never removes project.json and lets ordinary project content travel', () => {
    for (const rel of ['project.json', 'models/a.glb', 'cad/deep/b.glb', 'scenes/c.scene.glb',
      'assets/branding/logo.png', 'docs/manual.pdf', 'settings/project-settings.json', '.rvprojectignore']) {
      expect(hostedDeployDenyReason(rel, { ignoreRules: rules }), rel).toBeNull();
    }
  });

  it('names a reason for everything it removes', () => {
    const reason = (rel: string, isDir = false) => hostedDeployDenyReason(rel, { isDir, ignoreRules: rules });
    expect(reason('secrets.local.json')).toBe('secret');
    expect(reason('connect/.env.local')).toBe('secret');
    expect(reason('.trash', true)).toBe('denied-dir');
    expect(reason('.trash/x.glb')).toBe('denied-dir');
    expect(reason('sub/.git/config')).toBe('denied-dir');
    expect(reason('.cad-cache/x.bin')).toBe('denied-dir');
    expect(reason('plugins/index.ts')).toBe('denied-file');
    expect(reason('plugins/Panel.tsx')).toBe('denied-file');
    for (const ext of ['TS', 'TsX', 'MTS', 'ctS', 'js.MaP']) {
      expect(reason('shared/helper.' + ext)).toBe('denied-file');
    }
    expect(reason('tsconfig.json')).toBe('denied-file');
    expect(reason('cad/old/project.json.bak')).toBe('denied-file');
    // CAD source formats in the top-level CAD/ folder never travel (any case);
    // GLB documents there still do, and a deeper cad/ folder is ordinary content.
    expect(reason('CAD/machine.step')).toBe('cad-source');
    expect(reason('cad/sub/part.JT')).toBe('cad-source');
    expect(reason('CAD/converted.glb')).toBeNull();
    expect(reason('docs/cad/drawing.step')).toBeNull();
    expect(reason('foo.tmp')).toBe('denied-file');   // built-in editor-leftover rule wins
    expect(reason('debug.log')).toBe('ignore:*.log'); // the project's own .rvprojectignore
    expect(reason('build/out/x.js')).toBe('ignore:build/out/');
    expect(reason('build/out', true)).toBe('ignore:build/out/');
    // the publish/embed artefact rule still applies — except to the manifest
    expect(reason('connect/project-config.json')).toBe('artifact');
    expect(reason('llm.json')).toBe('artifact');
    expect(reason('docs/nested/hidden.KEY')).toBe('artifact');
    expect(reason('index/state.bin')).toBe('artifact');
    expect(isHostedDeployDenied('project.json')).toBe(false);
    expect(isHostedDeployDenied('secret.key')).toBe(true);
  });
});
