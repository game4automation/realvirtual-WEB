// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { describe, expect, it } from 'vitest';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import ts from 'typescript';
import { nativeConsentKey } from '../src/core/engine/rv-native-consent-key';
import { NativeGrants, NativeConsentRequiredError, NATIVE_GRANTS_STORAGE_KEY } from '../src/core/project/rv-native-grants';
import { nativeGrantDecision } from '../src/core/project/rv-native-grant-decision';

const A = 'a'.repeat(64), B = 'b'.repeat(64), C = 'c'.repeat(64);
function fixture(initial: string | null = null) {
  const data = new Map<string, string>();
  if (initial !== null) data.set(NATIVE_GRANTS_STORAGE_KEY, initial);
  const storage = { getItem: (key: string) => data.get(key) ?? null, setItem: (key: string, value: string) => { data.set(key, value); } };
  return { grants: new NativeGrants(() => storage), data, storage };
}
const decision = (grants: NativeGrants, openId: number | undefined, key = A) => nativeGrantDecision({ openId, key }, grants);

describe('nativeConsentKey: effective source, runtime and version', () => {
  it('is SHA-256, deterministic, and distinct from the old text-only hash', async () => {
    const { computeCodeHash } = await import('../src/core/engine/rv-parametric-hash');
    const key = await nativeConsentKey('Three', 'code');
    expect(key).toMatch(/^[a-f0-9]{64}$/);
    expect(await nativeConsentKey('Three', 'code')).toBe(key);
    expect(await computeCodeHash('code')).not.toBe(key);
    for (const variant of [nativeConsentKey('Sandbox', 'code'), nativeConsentKey('Three', 'code '),
      nativeConsentKey('Three', 'code', 2), nativeConsentKey('Three', 'code', 1, 2)]) expect(await variant).not.toBe(key);
  });
  it('encodes field boundaries, escaping, Unicode and empty text unambiguously', async () => {
    const inputs = [['a|b', 'c'], ['a', 'b|c'], ['Three', ''], ['Three', '\u0000'],
      ['Three', '"],1'], ['Three', '\ud800'], ['Three', '\ufffd'], ['Three', 'é'], ['Three', 'e\u0301']];
    const keys = await Promise.all(inputs.map(([runtime, code]) => nativeConsentKey(runtime!, code!)));
    expect(new Set(keys).size).toBe(keys.length);
  });
  it.each([NaN, Infinity, -1, 0, 1.5])('refuses non-version %s instead of encoding it as null', version => {
    expect(() => nativeConsentKey('Three', 'code', version)).toThrow('Invalid native consent key input');
    expect(() => nativeConsentKey('Three', 'code', 1, version)).toThrow('Invalid native consent key input');
  });
});

describe('NativeGrants: byte admission, direct edits and answers', () => {
  it('a completed code-free load uses session editing, saves edits, and never promotes later remembered bytes', () => {
    const { grants } = fixture(JSON.stringify([A]));
    grants.admitFromBytes(1, [], true);
    expect(() => grants.admitFromEdit(1, B)).toThrow(NativeConsentRequiredError);
    grants.completeLoadedOpening(1);
    expect(grants.inspectOpening(1).status).toBe('session');
    grants.admitFromEdit(1, B);
    grants.admitFromBytes(1, [A], true);
    expect(grants.inspectOpening(1).status).toBe('session');
    expect(grants.listGrants()).toEqual([A]);
    grants.onSaved(1); expect(grants.listGrants()).toEqual([A, B]);
  });

  it.each(['pending', 'deny'] as const)('unknown initial child bytes keep the whole load unapproved when %s', answer => {
    const { grants } = fixture(JSON.stringify([A]));
    grants.admitFromBytes(1, [A], true);
    grants.admitFromBytes(1, [B]);
    if (answer === 'deny') grants.answerConsent(1, 'deny', [B]);
    grants.completeLoadedOpening(1);
    expect(grants.inspectOpening(1).status).toBe('none');
    expect(() => grants.admitFromEdit(1, C)).toThrow(NativeConsentRequiredError);
    expect(grants.isGranted(1, B)).toBe(false);
    grants.onSaved(1); expect(grants.listGrants()).toEqual([A]);
  });

  it('a late unknown byte key stays denied while clean edits survive and only edit hashes are saved', () => {
    const { grants } = fixture();
    grants.admitFromBytes(1, [], true); grants.completeLoadedOpening(1);
    grants.admitFromBytes(1, [A]); grants.admitFromEdit(1, B);
    expect(() => grants.admitFromEdit(1, A)).toThrow(NativeConsentRequiredError);
    grants.answerConsent(1, 'deny', [A]); grants.admitFromEdit(1, C);
    grants.completeLoadedOpening(1);
    expect(grants.inspectOpening(1).status).toBe('session');
    expect(grants.isGranted(1, A)).toBe(false);
    grants.onSaved(1); expect(grants.listGrants()).toEqual([B, C]);
    grants.closeOpening(1); grants.admitFromBytes(2, [A], true);
    expect(() => grants.admitFromEdit(2, B)).toThrow(NativeConsentRequiredError);
  });

  it.each(['{broken', '{}', 'null', '42', '["forged",null,1]'])('ignores corrupt storage %s', raw => {
    const { grants } = fixture(raw);
    expect(grants.listGrants()).toEqual([]);
    expect(decision(grants, 1)).toBe('required');
  });
  it('handles unavailable storage and write failures without granting another opening', () => {
    const grants = new NativeGrants(() => { throw new Error('storage denied'); });
    grants.admitFromBytes(1, [A]); grants.answerConsent(1, 'always', [A]);
    expect(decision(grants, 1)).toBe('granted');
    expect(decision(grants, 2)).toBe('required');
    expect(grants.listGrants()).toEqual([]);
  });
  it('revokes locally even when durable storage refuses the removal', () => {
    const grants = new NativeGrants(() => ({ getItem: () => JSON.stringify([A]), setItem() { throw new Error('quota'); } }));
    grants.admitFromBytes(1, [A]); grants.revokeGrant(A);
    expect(decision(grants, 1)).toBe('granted');
    expect(decision(grants, 2)).toBe('required');
  });
  it('admits remembered bytes, keeps unknown bytes unanswered and separates openings', () => {
    const { grants } = fixture(JSON.stringify([A, A, 'invalid']));
    grants.admitFromBytes(1, [A, B]); grants.admitFromBytes(2, [B]);
    expect(grants.inspectOpening(1)).toMatchObject({ status: 'none', allowed: [A], unanswered: [B] });
    grants.answerConsent(1, 'session', [B]);
    expect(decision(grants, 1, B)).toBe('granted');
    expect(decision(grants, 2, B)).toBe('required');
    expect(grants.listGrants()).toEqual([A]);
  });
  it('restores always for an opening containing only remembered keys', () => {
    const { grants } = fixture(JSON.stringify([A]));
    grants.admitFromBytes(1, [A], true); grants.admitFromEdit(1, B);
    expect(grants.inspectOpening(1).status).toBe('always');
    expect(grants.listGrants()).toEqual([A]);
    grants.onSaved(1); expect(grants.listGrants()).toEqual([A, B]);
  });
  it('requires consent for an edit without model permission and for pending bytes', () => {
    const { grants } = fixture();
    expect(() => grants.admitFromEdit(1, A)).toThrow(NativeConsentRequiredError);
    expect(decision(grants, 1)).toBe('required');
    grants.markNewEmptyModel(1); grants.admitFromBytes(1, [A]);
    expect(() => grants.admitFromEdit(1, A)).toThrow(NativeConsentRequiredError);
    grants.admitFromEdit(1, B); expect(decision(grants, 1, B)).toBe('granted');
  });
  it('keeps byte intake and command requests distinct across denial and review, only in the opening', () => {
    const { grants, data } = fixture();
    grants.admitFromBytes(1, [A]);
    // An execution request for file code does not label it as command-submitted code.
    grants.consentRequired(1, [A]);
    expect(grants.inspectOpening(1)).toMatchObject({ byteKeys: [A], commandKeys: [] });
    expect(() => grants.admitFromEdit(1, B)).toThrow(NativeConsentRequiredError);
    expect(grants.inspectOpening(1)).toMatchObject({ byteKeys: [A], commandKeys: [B] });
    grants.answerConsent(1, 'deny', [A, B]); grants.reviewConsent(1);
    expect(grants.inspectOpening(1)).toMatchObject({ byteKeys: [A], commandKeys: [B], unanswered: [A, B] });
    expect(data.size).toBe(0);
    // The UI receives copies; a caller cannot reclassify the stored question.
    grants.inspectOpening(1).commandKeys.push(C);
    expect(grants.inspectOpening(1).commandKeys).toEqual([B]);
    grants.closeOpening(1);
    expect(grants.inspectOpening(1)).toMatchObject({ byteKeys: [], commandKeys: [] });
    expect(grants.inspectOpening(2)).toMatchObject({ byteKeys: [], commandKeys: [] });
  });
  it('remembered secondary bytes grant their keys without granting editing permission', () => {
    const { grants } = fixture(JSON.stringify([A]));
    grants.admitFromBytes(1, [A]);
    expect(decision(grants, 1)).toBe('granted'); expect(grants.inspectOpening(1).status).toBe('none');
    expect(() => grants.admitFromEdit(1, B)).toThrow(NativeConsentRequiredError);
  });
  it.each(['session', 'always'] as const)('%s main approval retains its own save policy after the opposite byte answer', first => {
    const { grants } = fixture(), edit = 'd'.repeat(64);
    grants.admitFromBytes(1, [A], true); grants.answerConsent(1, first, [A]); grants.admitFromEdit(1, B);
    grants.admitFromBytes(1, [C]); grants.answerConsent(1, first === 'session' ? 'always' : 'session', [C]);
    grants.admitFromEdit(1, edit); grants.onSaved(1);
    expect(grants.inspectOpening(1).status).toBe(first);
    expect(grants.listGrants()).toEqual(first === 'session' ? [C] : [A, B, edit]);
  });
  it('a session byte answer cannot downgrade a new empty model or persist its byte key', () => {
    const { grants } = fixture(); grants.markNewEmptyModel(1);
    grants.admitFromBytes(1, [A]); grants.answerConsent(1, 'session', [A]); grants.admitFromEdit(1, B); grants.onSaved(1);
    expect(grants.inspectOpening(1).status).toBe('always'); expect(grants.listGrants()).toEqual([B]);
  });
  it('projection in the same opening cannot turn later byte keys into the main-document approval', () => {
    const { grants } = fixture(); grants.admitFromBytes(1, [], true);
    grants.admitFromBytes(1, [A], true); grants.answerConsent(1, 'always', [A]);
    grants.admitFromEdit(1, B); grants.onSaved(1);
    expect(grants.inspectOpening(1).status).toBe('session'); expect(grants.listGrants()).toEqual([A]);
  });
  it('new empty models are always; saves include direct edits and never unanswered bytes', () => {
    const { grants } = fixture();
    grants.markNewEmptyModel(1); grants.admitFromEdit(1, A); grants.admitFromBytes(1, [B]);
    expect(grants.inspectOpening(1).status).toBe('always');
    grants.onSaved(1);
    expect(grants.listGrants()).toEqual([A]); expect(decision(grants, 1, B)).toBe('required');
  });
  it('session edits run without asking, later byte keys still require an answer; save writes nothing', () => {
    const { grants } = fixture();
    grants.admitFromBytes(1, [A]); grants.answerConsent(1, 'session', [A]); grants.admitFromEdit(1, B);
    grants.admitFromBytes(1, [C]); grants.onSaved(1);
    expect(decision(grants, 1, B)).toBe('granted'); expect(decision(grants, 1, C)).toBe('required');
    expect(grants.listGrants()).toEqual([]);
  });
  it('deny clears answered keys, preserves remaining questions, and cannot admit unasked keys', () => {
    const { grants } = fixture();
    grants.admitFromBytes(1, [A, B]);
    const error = grants.consentRequired(1, [A, B]);
    expect(error).toMatchObject({ code: 'consent-required', openId: 1, keys: [A, B], requestId: expect.any(String) });
    expect(error).not.toHaveProperty('then');
    grants.answerConsent(1, 'deny', [A]); grants.answerConsent(1, 'always', [C]);
    expect(grants.inspectOpening(1)).toMatchObject({ status: 'none', allowed: [], unanswered: [B], requests: [{ keys: [B], openId: 1 }] });
    expect(grants.listGrants()).toEqual([]);
  });
  it('always persists answered keys only; answers have no execution continuation', () => {
    const { grants, storage } = fixture();
    grants.admitFromBytes(1, [A, B]); grants.consentRequired(1, [A, B]);
    grants.answerConsent(1, 'always', [A]); grants.onSaved(1);
    expect(grants.listGrants()).toEqual([A]);
    expect(decision(new NativeGrants(() => storage), 2)).toBe('granted');
    expect(decision(grants, 1, B)).toBe('required');
    expect(grants.inspectOpening(1).requests).toEqual([expect.objectContaining({ keys: [B], openId: 1 })]);
  });
  it('revocation removes durable grants for future openings and preserves current sessions', () => {
    const { grants } = fixture();
    for (const id of [1, 2]) { grants.admitFromBytes(id, [A]); grants.answerConsent(id, 'always', [A]); }
    grants.revokeGrant(A);
    expect(grants.listGrants()).toEqual([]);
    for (const id of [1, 2]) {
      expect(decision(grants, id)).toBe('granted');
      grants.onSaved(id);
    }
    expect(grants.listGrants()).toEqual([]);
    grants.admitFromBytes(3, [A]);
    expect(decision(grants, 3)).toBe('required');
  });
  it('close discards grants and requests and a stale opening can never resume', () => {
    const { grants } = fixture(); grants.markNewEmptyModel(1); grants.admitFromEdit(1, A);
    grants.admitFromBytes(1, [B]); grants.consentRequired(1, [B]); grants.closeOpening(1);
    expect(grants.inspectOpening(1)).toMatchObject({ status: 'none', allowed: [], unanswered: [], requests: [] });
    expect(decision(grants, 1)).toBe('required'); expect(decision(grants, undefined)).toBe('required');
    expect(() => grants.answerConsent(1, 'always', [B])).toThrow(NativeConsentRequiredError);
  });
  it('host loss discards request records without changing admission or granting code', () => {
    const { grants } = fixture(); grants.admitFromBytes(1, [A]); grants.consentRequired(1, [A]);
    grants.discardRequests(1);
    expect(grants.inspectOpening(1)).toMatchObject({ requests: [], unanswered: [A], allowed: [] });
    expect(decision(grants, 1)).toBe('required');
  });
});

const ROOT = join(__dirname, '..');
function sourceFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true }).flatMap(e => e.isDirectory() ? sourceFiles(join(dir, e.name))
    : /\.[cm]?[jt]sx?$/.test(e.name) ? [join(dir, e.name)] : []);
}
describe('native consent import guards', () => {
  it('the store and sole decision import neither provenance nor Viewer/UI code', () => {
    for (const name of ['rv-native-grants.ts', 'rv-native-grant-decision.ts']) {
      const text = readFileSync(join(ROOT, 'src/core/project', name), 'utf8');
      const ast = ts.createSourceFile(name, text, ts.ScriptTarget.Latest, true);
      const imports: string[] = [];
      function visit(n: ts.Node) {
        if (ts.isStringLiteral(n) && (ts.isImportDeclaration(n.parent) || ts.isExportDeclaration(n.parent)
          || ts.isCallExpression(n.parent) && n.parent.expression.kind === ts.SyntaxKind.ImportKeyword)) imports.push(n.text);
        ts.forEachChild(n, visit);
      }
      visit(ast);
      expect(imports.filter(i => /script-trust|viewer|\/hmi\/|\/plugins\/|react|mui/.test(i)), name).toEqual([]);
    }
  });
  it('MCP, macro modules and command run implementations never import or call answerConsent', () => {
    const files = [...sourceFiles(join(ROOT, 'src')), ...sourceFiles(join(ROOT, '../realvirtual-WebViewer-Private~/src'))];
    const offenders: string[] = [];
    for (const file of files) {
      const text = readFileSync(file, 'utf8');
      if (!/[/\\]plugins[/\\]mcp-bridge[/\\]|macro/i.test(file) && !/\brun\s*[(=:]/.test(text)) continue;
      // Most command modules cannot contain any forbidden AST node. Any escape
      // stays a candidate too, including escaped identifiers and continued strings.
      if (!/answerConsent|rv-native-grants|\\/.test(text)) continue;
      const ast = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
      let forbidden = /\.\s*answerConsent\s*\(/.test(text);
      function visit(n: ts.Node) {
        if (ts.isIdentifier(n) && n.text === 'answerConsent') forbidden = true;
        if (ts.isImportSpecifier(n) || ts.isExportSpecifier(n)) forbidden ||= (n.propertyName ?? n.name).text === 'answerConsent';
        // Namespace/dynamic imports could call the writer through arbitrary aliases.
        if (ts.isImportDeclaration(n) && ts.isStringLiteral(n.moduleSpecifier) && /rv-native-grants$/.test(n.moduleSpecifier.text)) {
          forbidden ||= !!n.importClause?.namedBindings && ts.isNamespaceImport(n.importClause.namedBindings);
        }
        if (ts.isCallExpression(n) && n.expression.kind === ts.SyntaxKind.ImportKeyword
          && n.arguments.some(a => ts.isStringLiteral(a) && /rv-native-grants$/.test(a.text))) forbidden = true;
        ts.forEachChild(n, visit);
      }
      visit(ast);
      if (forbidden) offenders.push(relative(ROOT, file));
    }
    expect(offenders).toEqual([]);
  });
  it('only buildNativeVariant obtains the executable runner in product code', () => {
    const users = sourceFiles(join(ROOT, 'src')).filter(file => /\bgetNativeRuleRunner\b/.test(readFileSync(file, 'utf8')))
      .map(file => relative(ROOT, file).replace(/\\/g, '/')).sort();
    expect(users).toEqual(['src/core/engine/rv-parametric-family.ts', 'src/core/engine/rv-parametric-native.ts']);
    const family = readFileSync(join(ROOT, users[0]!), 'utf8');
    const ast = ts.createSourceFile('family.ts', family, ts.ScriptTarget.Latest, true);
    const callers: string[] = [];
    function visit(n: ts.Node) {
      if (ts.isCallExpression(n) && ts.isIdentifier(n.expression) && n.expression.text === 'getNativeRuleRunner') {
        let owner: ts.Node | undefined = n.parent;
        while (owner && !ts.isFunctionDeclaration(owner)) owner = owner.parent;
        callers.push(owner && ts.isFunctionDeclaration(owner) ? owner.name?.text ?? '' : '');
      }
      ts.forEachChild(n, visit);
    }
    visit(ast); expect(callers).toEqual(['buildNativeVariant']);
  });
});
