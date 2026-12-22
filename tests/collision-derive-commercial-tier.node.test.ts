// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/** plan-2522: tier-boundary 1-7, including proof against real tier builds.
 * Build discovery matches mechanism-tier: dist-public / dist-customer, overridable
 * with RV_DIST_PUBLIC / RV_DIST_CUSTOMER. RV_TIER_ARTIFACT_GATE=1 makes missing
 * builds FAIL; ordinary source-only runs skip loudly. Build commands below must
 * run first, with RV_INTERNAL and RV_SOURCEMAP unset (compiled delivery only).
 */
import { describe, expect, it } from 'vitest';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import ts from 'typescript';
import { featureTier, loadTierManifest, resolveTier } from '../scripts/_workspace-lib.mjs';
import { dynamicSpecifiers, eagerGraphPaths, norm, resolveSpec } from './helpers/static-import-graph';
import { MAIN_BOOT_SOURCE_FILES } from './helpers/main-boot-sources';
import { VIEWER_SOURCE_FILES } from './helpers/viewer-source-files';

const ROOT = resolve(import.meta.dirname, '..');
const PRIVATE = resolve(ROOT, '../realvirtual-WebViewer-Private~');
const HAS_PRIVATE = existsSync(join(PRIVATE, 'src/private-plugins.ts'));
const readPrivate = (path: string): string => readFileSync(join(PRIVATE, path), 'utf8');
const isDerivation = (path: string): boolean => /\/src\/(?:collision-derive\/|features\/collision-derive\.)/.test(norm(path));

function walk(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const path = join(dir, entry.name);
    return entry.isDirectory() ? walk(path) : [path];
  });
}

describe.skipIf(!HAS_PRIVATE)('collision derivation belongs to Commercial (plan-2522)', () => {
  it('the manifest assigns the registration and every implementation module to commercial', () => {
    const manifest = loadTierManifest(PRIVATE);
    expect(manifest.registrations['collision-derive']).toMatchObject({
      adapter: './features/collision-derive.register', activation: ['component:CollisionDeriveActivation'],
    });
    expect(featureTier(manifest, 'collision-derive')).toBe('commercial');
    const files = walk(join(PRIVATE, 'src/collision-derive')).filter(file => /\.tsx?$/.test(file));
    files.push(join(PRIVATE, 'src/features/collision-derive.register.ts'), join(PRIVATE, 'src/features/collision-derive.body.ts'));
    expect(files.length).toBeGreaterThan(2);
    for (const file of files) expect(resolveTier(manifest, norm(relative(PRIVATE, file))).tier, file).toBe('commercial');
  });

  it('registers in the commercial block, never in internal, with a lazy commercial body', () => {
    // plan-2674: the customer list is the generated index private-plugins.generated.ts.
    const entry = readPrivate('src/private-plugins.generated.ts');
    expect(entry).toContain("['collision-derive', () => import('./features/collision-derive.register')]");
    expect(readPrivate('src/internal-plugins.generated.ts')).not.toMatch(/collision-derive/);
    const registration = readPrivate('src/features/collision-derive.register.ts');
    expect(registration).toContain("origin: 'commercial'");
    expect(registration).toMatch(/load:\s*\(\)\s*=>\s*import\('\.\/collision-derive\.body'\)/);
    expect(dynamicSpecifiers(entry)).toContain('./features/collision-derive.register');
    expect(resolveSpec(join(PRIVATE, 'src/private-plugins.generated.ts'), './features/collision-derive.register')).not.toBeNull();
    expect(readPrivate('src/features/collision-derive.body.ts')).toMatch(/viewer\.use\(new RVCollisionDerivePlugin\(\), 'commercial'\)/);
  });

  it('keeps derivation off all eager entry graphs, including the registration adapter', () => {
    expect(eagerGraphPaths(join(ROOT, 'src/main.ts')).length).toBeGreaterThan(100);
    for (const entry of [join(ROOT, 'src/main.ts'), join(ROOT, 'src/core/rv-viewer.ts'),
      join(ROOT, 'src/embed/index.ts'), join(PRIVATE, 'src/private-plugins.ts'),
      join(PRIVATE, 'src/features/collision-derive.register.ts')]) {
      // The adapter itself declares the feature; only its body and implementation are forbidden.
      expect(eagerGraphPaths(entry).filter(file => isDerivation(file) && file !== norm(entry)), entry).toEqual([]);
    }
  });
});

describe('the open collision seam contains no private implementation', () => {
  it('WEB never imports private collision-derive code, including type and dynamic imports', () => {
    // Track split boot/viewer modules explicitly in the source guard inventory.
    const files = [...new Set([
      ...walk(join(ROOT, 'src')).filter(file => /\.[cm]?[jt]sx?$/.test(file)),
      ...MAIN_BOOT_SOURCE_FILES.map(file => join(ROOT, file)),
      ...VIEWER_SOURCE_FILES.map(file => join(ROOT, file)),
    ])];
    expect(files.length).toBeGreaterThan(100);
    const offenders: string[] = [];
    for (const file of files) {
      const source = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true);
      const visit = (node: ts.Node): void => {
        if (ts.isStringLiteralLike(node)) {
          const spec = node.text.replace(/\\/g, '/');
          if (/^(?:\.|@rv-private\/)/.test(spec)
            && (/collision-derive(?:\/|\.|$)/.test(spec))
            && (spec.startsWith('@rv-private/') || spec.includes('realvirtual-WebViewer-Private~')
              || isDerivation(resolveSpec(file, spec) ?? ''))) offenders.push(`${relative(ROOT, file)}: ${spec}`);
        }
        ts.forEachChild(node, visit);
      };
      visit(source);
    }
    expect(offenders).toEqual([]);
  }, 30_000);

  it('the port has only erased imports, types, literal constants and simple type guards', () => {
    const path = join(ROOT, 'src/core/engine/rv-collision-candidate-port.ts');
    const source = ts.createSourceFile(path, readFileSync(path, 'utf8'), ts.ScriptTarget.Latest, true);
    const literal = (node: ts.Expression): boolean => ts.isLiteralExpression(node)
      || [ts.SyntaxKind.TrueKeyword, ts.SyntaxKind.FalseKeyword, ts.SyntaxKind.NullKeyword].includes(node.kind)
      || ((ts.isAsExpression(node) || ts.isSatisfiesExpression(node) || ts.isParenthesizedExpression(node)) && literal(node.expression))
      || (ts.isArrayLiteralExpression(node) && node.elements.every(element => literal(element)))
      || (ts.isObjectLiteralExpression(node) && node.properties.every(prop => ts.isPropertyAssignment(prop) && literal(prop.initializer)));
    const offenders: string[] = [];
    for (const statement of source.statements) {
      if (ts.isInterfaceDeclaration(statement) || ts.isTypeAliasDeclaration(statement)) continue;
      if (ts.isImportDeclaration(statement) && (statement.importClause?.isTypeOnly
        || (statement.importClause && !statement.importClause.name && statement.importClause.namedBindings
          && ts.isNamedImports(statement.importClause.namedBindings)
          && statement.importClause.namedBindings.elements.every(element => element.isTypeOnly)))) continue;
      if (ts.isVariableStatement(statement) && (statement.declarationList.flags & ts.NodeFlags.Const)
        && statement.declarationList.declarations.every(decl => decl.initializer && literal(decl.initializer))) continue;
      if (ts.isFunctionDeclaration(statement) && statement.type && ts.isTypePredicateNode(statement.type)
        && statement.body?.statements.length === 1 && ts.isReturnStatement(statement.body.statements[0])) {
        let executable = false;
        const visit = (node: ts.Node): void => {
          if (ts.isCallExpression(node) || ts.isNewExpression(node) || ts.isFunctionLike(node)
            || ts.isBinaryExpression(node) && node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment
              && node.operatorToken.kind <= ts.SyntaxKind.LastAssignment) executable = true;
          ts.forEachChild(node, visit);
        };
        visit(statement.body);
        if (!executable) continue;
      }
      offenders.push(statement.getText(source).slice(0, 160));
    }
    expect(source.statements.some(ts.isInterfaceDeclaration)).toBe(true);
    expect(offenders, 'No runtime registry/kinematics imports, scene walks or derivation in the open port').toEqual([]);
  });
});

// Private-only literals from executable code, not shared feature ids, schema or
// public command descriptions. Search compiled JS for presence, never maps alone.
const PRIVATE_MARKERS = [
  'Collision derivation: cyclic logical hierarchy.',
  'Automatic collision pairs require PluginContext',
  'This penetration is allowed while the relative pose stays within the start tolerances.',
];
const GATE = process.env.RV_TIER_ARTIFACT_GATE === '1';
const TIERS = [
  { name: 'Community', dir: resolve(ROOT, process.env.RV_DIST_PUBLIC ?? 'dist-public'), commercial: false,
    command: "$env:VITE_PRIVATE_BUILD=$null; $env:RV_INTERNAL=$null; $env:RV_SOURCEMAP=$null; $env:VITE_PUBLIC_BUILD='1'; npx vite build --outDir dist-public --emptyOutDir" },
  { name: 'Commercial', dir: resolve(ROOT, process.env.RV_DIST_CUSTOMER ?? 'dist-customer'), commercial: true,
    command: "$env:VITE_PUBLIC_BUILD=$null; $env:RV_INTERNAL=$null; $env:RV_SOURCEMAP=$null; $env:VITE_PRIVATE_BUILD='1'; npx vite build --outDir dist-customer --emptyOutDir" },
];

for (const tier of TIERS) {
  const built = existsSync(join(tier.dir, 'index.html'));
  const hint = `${tier.name} build missing at ${tier.dir}. Run the build first: ${tier.command}`;
  if (!built && !GATE) console.warn(`[collision-derive-tier] SKIPPING artifact proof: ${hint}. Set RV_TIER_ARTIFACT_GATE=1 to require both builds.`);
  describe.skipIf(!built && !GATE)(`${tier.name} collision derivation artifact (plan-2522)`, () => {
    it('delivers the correct implementation tier as compiled code', () => {
      expect(built, hint).toBe(true);
      const files = walk(tier.dir);
      const js = files.filter(file => /\.[cm]?js$/.test(file));
      expect(js.length, 'A real build must contain executable JavaScript').toBeGreaterThan(0);
      const compiled = js.map(file => readFileSync(file));
      // Shared open schema survives both tiers: prevents a vacuous empty-directory proof.
      expect(compiled.some(code => code.includes(Buffer.from('CollisionRole')))).toBe(true);
      const scanned = tier.commercial ? compiled : files
        .filter(file => /\.(?:[cm]?js|map|tsx?)$/.test(file)).map(file => readFileSync(file));
      for (const marker of PRIVATE_MARKERS) {
        expect(scanned.some(code => code.includes(Buffer.from(marker))), `${tier.name}: ${marker}`).toBe(tier.commercial);
      }
      expect(files.filter(file => /collision-derive/i.test(relative(tier.dir, file)) && !tier.commercial)).toEqual([]);
      if (tier.commercial) {
        expect(files.filter(file => /\.(?:tsx?|map)$/.test(file)), 'Compiled Commercial delivery contains no TypeScript or source maps').toEqual([]);
        expect(compiled.some(code => /sourceMappingURL\s*=\s*data:/i.test(code.toString('utf8'))), 'No inline source maps').toBe(false);
      }
    }, 120_000);
  });
}
