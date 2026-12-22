// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { relative, resolve } from 'node:path';
import ts from 'typescript';
import { expect, it } from 'vitest';
import { eagerGraph, REPO_ROOT } from './helpers/static-import-graph';

function files(dir: string): string[] {
  return existsSync(dir) ? readdirSync(dir, { withFileTypes: true }).flatMap(e => e.isDirectory() ? files(resolve(dir, e.name))
    : /\.[cm]?[jt]sx?$/.test(e.name) ? [resolve(dir, e.name)] : []) : [];
}
// Keep the namespace guard even in files that never spell answerConsent.
// A token scan skips comments/strings without constructing thousands of ASTs.
function namespaceGrantImport(source: string): boolean {
  if (!source.includes('rv-native-grants')) return false;
  const scanner = ts.createScanner(ts.ScriptTarget.Latest, true, ts.LanguageVariant.Standard, source);
  let inImport = false, namespace = false;
  for (let token = scanner.scan(); token !== ts.SyntaxKind.EndOfFileToken; token = scanner.scan()) {
    if (token === ts.SyntaxKind.ImportKeyword) { inImport = true; namespace = false; }
    else if (inImport && token === ts.SyntaxKind.AsteriskToken) namespace = true;
    else if (inImport && token === ts.SyntaxKind.StringLiteral) {
      if (namespace && /rv-native-grants$/.test(scanner.getTokenValue())) return true;
      inImport = false;
    } else if (token === ts.SyntaxKind.SemicolonToken) inImport = false;
  }
  return false;
}
it('the native consent dialog is the only product importer/caller of answerConsent', () => {
  const importers: string[] = [], illegal: string[] = [];
  const store = resolve(REPO_ROOT, 'src/core/project/rv-native-grants.ts');
  const dialog = resolve(REPO_ROOT, 'src/core/hmi/NativeConsentDialog.tsx');
  for (const file of [...files(resolve(REPO_ROOT, 'src')), ...files(resolve(REPO_ROOT, '../realvirtual-WebViewer-Private~/src'))]) {
    if (file === store) continue;
    const source = readFileSync(file, 'utf8');
    if (!source.includes('answerConsent')) {
      if (namespaceGrantImport(source)) illegal.push(relative(REPO_ROOT, file));
      continue;
    }
    const ast = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
    function visit(n: ts.Node) {
      if ((ts.isImportSpecifier(n) || ts.isExportSpecifier(n)) && (n.propertyName ?? n.name).text === 'answerConsent') importers.push(file);
      if ((ts.isIdentifier(n) || ts.isStringLiteral(n)) && n.text === 'answerConsent' && file !== dialog) illegal.push(relative(REPO_ROOT, file));
      // Avoid hidden namespace and computed-member paths to the store writer.
      if (ts.isImportDeclaration(n) && ts.isStringLiteral(n.moduleSpecifier) && /rv-native-grants$/.test(n.moduleSpecifier.text)
        && n.importClause?.namedBindings && ts.isNamespaceImport(n.importClause.namedBindings)) illegal.push(relative(REPO_ROOT, file));
      ts.forEachChild(n, visit);
    }
    visit(ast);
  }
  expect(importers).toEqual([dialog]); expect(illegal).toEqual([]);
});
it('the dialog, settings, store and regeneration stay behind import() from startup', () => {
  const graph = eagerGraph(resolve(REPO_ROOT, 'src/main.ts'));
  for (const file of ['src/core/hmi/NativeConsentDialog.tsx', 'src/core/hmi/settings/NativeConsentList.tsx',
    'src/core/project/rv-native-grants.ts', 'src/core/hmi/rv-native-consent-model.ts', 'src/core/editor/rv-native-consent-regenerate.ts',
    'src/core/project/rv-native-consent-protocol.ts', 'src/core/hmi/rv-parametric-placement-target.ts',
    'src/core/engine/rv-native-byte-inventory.ts', 'src/core/ops/rv-native-op-check.ts',
    'src/core/project/rv-native-document-state.ts', 'src/core/project/rv-native-opening-lifecycle.ts',
    'src/core/project/rv-native-document-creation-context.ts', 'src/core/engine/rv-native-cache-intake.ts',
    'src/core/hmi/NativeConsentContent.tsx', 'src/core/project/rv-native-headless-result.ts',
    'src/core/ops/rv-native-edit-admission.ts']) {
    expect(graph.has(resolve(REPO_ROOT, file)), file).toBe(false);
  }
  const app = readFileSync(resolve(REPO_ROOT, 'src/core/hmi/App.tsx'), 'utf8');
  expect(app.indexOf('<NativeConsentHost />')).toBeLessThan(app.indexOf('{shell ?'));
  const help = readFileSync(resolve(REPO_ROOT, 'src/plugins/mcp-bridge/help/parametric.md'), 'utf8');
  expect(help).toContain('Review native code…'); expect(help).toContain('`consent-required`');
});
