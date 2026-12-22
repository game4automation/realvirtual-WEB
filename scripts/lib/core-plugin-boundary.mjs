// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * core-plugin-boundary — measurement and comparison for the core growth stop
 * (plan-2617, contract-plugins Rule 10). Used by tests/core-plugin-boundary.node.test.ts
 * and by the CLI scripts/core-plugin-boundary.mjs.
 *
 * What is measured, per protected entry file (PROTECTED_FILES):
 *   import         static value / side-effect / `import {} from` / re-export targets (AST, `import type` excluded)
 *   dynamicImport  `import('literal')` targets
 *   computed       `import(expression)` calls (text)
 *   switch         top-level constants whose initializer is an array / Set / Map / object literal holding
 *                  string literals (array elements may also be identifiers): key `NAME` plus `NAME:element`;
 *                  spreads are resolved statically, an unresolvable spread is the element `...<expr>`
 *   mutation       mutation sites of such a switch (.add/.set/.push/.unshift/.splice/.delete, also as
 *                  `X['add']`, Object.assign, element/property assignment, ++/--, delete) in the file and,
 *                  for an exported switch, in every src file importing it (named, namespace, local alias),
 *                  resolved by binding (a shadowing parameter or local is not the switch): key `NAME@site-file#n`
 *   lines          logic lines (countLines); in the declaration hosts the import line of a form-clean
 *                  `src/features/*.register.ts` and its call statement with declarative arguments only
 *                  do not count (plugin-first path)
 *   index          (declaration hosts only) problems of the one import of the generated core index
 *                  `src/features/core-features.index.ts` (plan-2703): the import form, a second import,
 *                  mutation sites of CORE_FEATURES in the host, the generator grammar of the index file
 *                  (coreIndexGrammar in feature-index.mjs, D4) and that every entry resolves to a register file
 * and per register file (`src/features/*.register.ts`):
 *   registerImport value imports
 *   deviation      departures from the declaration form (see registerDeviations)
 *
 * Allowed = (anchor − allowlist.removed) ∪ allowlist.approvals; a host may import a form-clean
 * register file without an approval; the core index import needs an approval AND a clean `index`
 * measurement (no problem). Everything else is a violation. `guard()` is the complete
 * check (anchor integrity, monotonic against the merge base, check) shared by test and CLI.
 */

import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, posix, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { CORE_INDEX_EXPORT, CORE_INDEX_FILE, coreIndexGrammar } from './feature-index.mjs';
import { countLines } from './file-size-ratchet.mjs';
import { fileAtReference } from './git-reference-state.mjs';
import { parseEdges } from './robotics-phase0-graph.mjs';

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
export const ANCHOR_PATH = 'tests/fixtures/core-plugin-anchor.json';
export const ALLOWLIST_PATH = 'tests/fixtures/core-plugin-allowlist.json';
/**
 * Canonical sha256 of the immutable anchor (plan-2617 F3). Test and CLI check against this one
 * constant (the test pins the same value once more). A changed anchor is a contract exception.
 */
export const ANCHOR_SHA256 = '33668e662a4d91e5e89a2596b93b74687e60affa42c7e9a737f4f4ffc33e4063';
export const TOLERANCE = 20;
export const REGISTER_MAX_LINES = 120;

/** The 13 protected entry files (plan-2617 §1). */
export const PROTECTED_FILES = Object.freeze([
  'src/boot/boot-core-plugins.ts',
  'src/core/rv-viewer-features.ts',
  'src/core/engine/rv-scene-loader.ts',
  'src/core/viewer/rv-viewer-boot.ts',
  'src/core/engine/rv-pre-bake-hooks.ts',
  'src/core/hmi/App.tsx',
  'src/core/hmi/TopBar.tsx',
  'src/core/hmi/MessagePanel.tsx',
  'src/core/hmi/ActivityBar.tsx',
  'src/core/hmi/ButtonPanel.tsx',
  'src/core/hmi/SettingsPanel.tsx',
  'src/core/hmi/problems-store.ts',
  'src/core/hmi/left-panel-visibility.ts',
]);

/** Where a thin register file may be imported without an approval (F7). */
export const DECLARATION_HOSTS = Object.freeze(['src/core/rv-viewer-features.ts', 'src/boot/boot-core-plugins.ts']);

export const REGISTER_PATTERN = /^src\/features\/[^/]+\.register\.ts$/;
export const FILE_KINDS = Object.freeze(['import', 'dynamicImport', 'computed', 'switch', 'mutation']);
export const REGISTER_KINDS = Object.freeze(['registerImport', 'deviation']);
export const APPROVAL_KINDS = Object.freeze([...FILE_KINDS, ...REGISTER_KINDS, 'lines']);
const ALLOWLIST_KEYS = new Set(['$note', 'removed', 'linePins', 'grandfatheredRemoved', 'removedApprovals', 'approvals']);
const MUTATING_METHODS = new Set(['add', 'set', 'push', 'unshift', 'splice', 'delete']);
const CODE_EXT = ['.ts', '.tsx', '.mts', '.mjs', '.js'];

const norm = p => p.replace(/\\/g, '/');
const uniqSorted = list => [...new Set(list)].sort();

// ---------------------------------------------------------------------------------------------
// Source access (disk, cached; overrides for in-memory cases: rel path -> text, null = deleted)
// ---------------------------------------------------------------------------------------------

const diskCache = new Map();
function diskText(root, rel) {
  const key = `${root}|${rel}`;
  if (!diskCache.has(key)) {
    const abs = resolve(root, rel);
    diskCache.set(key, existsSync(abs) && statSync(abs).isFile() ? readFileSync(abs, 'utf8') : null);
  }
  return diskCache.get(key);
}

const srcListCache = new Map();
function srcFiles(root) {
  if (srcListCache.has(root)) return srcListCache.get(root);
  const out = [];
  const walk = rel => {
    for (const e of readdirSync(resolve(root, rel), { withFileTypes: true })) {
      const child = `${rel}/${e.name}`;
      if (e.isDirectory()) walk(child);
      else if (/\.(?:tsx?|mts|m?js)$/.test(e.name) && !e.name.endsWith('.d.ts')) out.push(child);
    }
  };
  if (existsSync(resolve(root, 'src'))) walk('src'); // a synthetic root (tests, CLI --root) may have none
  srcListCache.set(root, out.sort());
  return out;
}

function makeSource(root, overrides) {
  const has = rel => Object.hasOwn(overrides, rel);
  return {
    root,
    read: rel => (has(rel) ? overrides[rel] : diskText(root, rel)),
    exists: rel => (has(rel) ? overrides[rel] != null : diskText(root, rel) != null),
    srcFiles: () => uniqSorted([...srcFiles(root), ...Object.keys(overrides).filter(k => k.startsWith('src/'))])
      .filter(rel => !(has(rel) && overrides[rel] == null)),
  };
}

/**
 * Module identity of an import target: repo-relative resolved path for a relative
 * specifier, the specifier itself for packages and aliases (`@rv-private/…`, `@rv-ext`, `@rv/…`).
 */
export function moduleTarget(fromRel, specifier, exists) {
  if (!specifier.startsWith('.')) return specifier;
  const [spec, query] = specifier.split('?');
  const joined = posix.normalize(posix.join(posix.dirname(fromRel), spec));
  const stem = joined.replace(/\.js$/, '');
  for (const c of [joined, ...CODE_EXT.map(e => stem + e), `${joined}/index.ts`, `${joined}/index.tsx`]) {
    if (/\.(?:tsx?|mts|m?js)$/.test(c) && exists(c)) return c;
  }
  return query === undefined ? joined : `${joined}?${query}`;
}

// ---------------------------------------------------------------------------------------------
// AST helpers
// ---------------------------------------------------------------------------------------------

const astCache = new Map();
function parse(rel, text) {
  const key = `${rel}\0${text.length}\0${createHash('sha1').update(text).digest('hex')}`;
  if (!astCache.has(key)) {
    astCache.set(key, ts.createSourceFile(rel, text, ts.ScriptTarget.Latest, true,
      rel.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS));
    if (astCache.size > 400) astCache.delete(astCache.keys().next().value);
  }
  return astCache.get(key);
}

/** Removes parentheses and type-only wrappers (as, <T>, !, satisfies). */
function strip(expr) {
  let e = expr;
  while (e && (ts.isAsExpression(e) || ts.isParenthesizedExpression(e) || ts.isTypeAssertionExpression(e)
    || ts.isNonNullExpression(e) || (ts.isSatisfiesExpression && ts.isSatisfiesExpression(e)))) e = e.expression;
  return e;
}

/** strip() plus Object.freeze(x). */
function unwrap(expr) {
  let e = expr;
  for (;;) {
    e = strip(e);
    if (e && ts.isCallExpression(e) && e.expression.getText() === 'Object.freeze' && e.arguments.length === 1) e = e.arguments[0];
    else return e;
  }
}

/** Constant member name of `a.b` / `a['b']` / `a[0]`, else null. */
function memberName(e) {
  if (ts.isPropertyAccessExpression(e)) return e.name.text;
  if (ts.isElementAccessExpression(e)) {
    const a = strip(e.argumentExpression);
    if (a && (ts.isStringLiteral(a) || ts.isNoSubstitutionTemplateLiteral(a) || ts.isNumericLiteral(a))) return a.text;
  }
  return null;
}
const isMember = e => !!e && (ts.isPropertyAccessExpression(e) || ts.isElementAccessExpression(e));

/** Readable statement kind (`ts.SyntaxKind[k]` answers alias names such as FirstStatement). */
const kindName = node => (ts.isVariableStatement(node) ? 'VariableStatement' : ts.isExpressionStatement(node) ? 'ExpressionStatement'
  : ts.isIfStatement(node) ? 'IfStatement' : ts.isReturnStatement(node) ? 'ReturnStatement' : ts.SyntaxKind[node.kind]);
const isStr = e => e && (ts.isStringLiteral(e) || ts.isNoSubstitutionTemplateLiteral(e));
const hasExport = node => !!ts.getModifiers?.(node)?.some(m => m.kind === ts.SyntaxKind.ExportKeyword);
const propName = n => (n && (ts.isIdentifier(n) || ts.isStringLiteral(n) || ts.isNumericLiteral(n)) ? n.text : null);

/**
 * Elements of a feature switch, or null when the initializer is no switch. Spreads are resolved
 * statically (array / Set / object literals and top-level constants of the same file via
 * `constInit(name)`); an unresolvable spread becomes the element `...<expr>` so a switch can not
 * grow through it unnoticed (finding 4).
 */
export function switchElements(init, constInit = () => null) {
  const e = unwrap(init);
  if (!e) return null;
  const spreadKey = expr => `...${expr.getText().replace(/\s+/g, '')}`;
  /** The literal node a spread operand stands for (array / object literal), following local constants. */
  const resolveSpread = (expr, stack) => {
    const x = unwrap(expr);
    if (!x) return null;
    if (ts.isArrayLiteralExpression(x) || ts.isObjectLiteralExpression(x)) return { node: x, stack };
    if (ts.isNewExpression(x) && ts.isIdentifier(x.expression) && ['Set', 'Map'].includes(x.expression.text)) {
      const arg = unwrap(x.arguments?.[0]);
      return arg && ts.isArrayLiteralExpression(arg) ? { node: arg, stack } : null;
    }
    if (ts.isIdentifier(x) && !stack.includes(x.text)) {
      const i = constInit(x.text);
      return i ? resolveSpread(i, [...stack, x.text]) : null;
    }
    return null;
  };
  const fromArray = (arr, allowIds, acc = { out: [], strings: 0 }, stack = []) => {
    for (const el of arr.elements) {
      if (ts.isSpreadElement(el)) {
        const r = resolveSpread(el.expression, stack);
        if (r && ts.isArrayLiteralExpression(r.node)) fromArray(r.node, allowIds, acc, r.stack);
        else acc.out.push(spreadKey(el.expression));
        continue;
      }
      const v = unwrap(el);
      if (isStr(v)) { acc.out.push(v.text); acc.strings++; } else if (allowIds && v && ts.isIdentifier(v)) acc.out.push(`id:${v.text}`);
    }
    return acc;
  };
  const mapKeys = (arr, acc = { out: [], strings: 0 }, stack = []) => {
    for (const el of arr.elements) {
      if (ts.isSpreadElement(el)) {
        const r = resolveSpread(el.expression, stack);
        if (r && ts.isArrayLiteralExpression(r.node)) mapKeys(r.node, acc, r.stack);
        else acc.out.push(spreadKey(el.expression));
        continue;
      }
      const t = unwrap(el);
      const k = t && ts.isArrayLiteralExpression(t) ? unwrap(t.elements[0]) : null;
      if (isStr(k)) { acc.out.push(k.text); acc.strings++; }
    }
    return acc;
  };
  const fromObject = (obj, acc = { out: [], strings: 0 }, stack = []) => {
    for (const p of obj.properties) {
      if (ts.isSpreadAssignment(p)) {
        const r = resolveSpread(p.expression, stack);
        if (r && ts.isObjectLiteralExpression(r.node)) fromObject(r.node, acc, r.stack);
        else acc.out.push(spreadKey(p.expression));
        continue;
      }
      const key = propName(p.name);
      if (key === null) continue;
      if (p.name && ts.isStringLiteral(p.name)) acc.strings++;
      acc.out.push(key);
      if (ts.isPropertyAssignment(p) && isStr(unwrap(p.initializer))) { acc.out.push(`${key}=${unwrap(p.initializer).text}`); acc.strings++; }
    }
    return acc;
  };
  if (ts.isArrayLiteralExpression(e)) {
    const { out } = fromArray(e, true);
    return out.length ? uniqSorted(out) : null;
  }
  if (ts.isNewExpression(e) && ts.isIdentifier(e.expression) && ['Set', 'Map'].includes(e.expression.text)) {
    const arg = unwrap(e.arguments?.[0]);
    if (!arg || !ts.isArrayLiteralExpression(arg)) return null;
    const { out, strings } = e.expression.text === 'Set' ? fromArray(arg, false) : mapKeys(arg);
    return strings ? uniqSorted(out) : null;
  }
  if (ts.isObjectLiteralExpression(e)) {
    const { out, strings } = fromObject(e);
    return strings ? uniqSorted(out) : null;
  }
  return null;
}

/** Top-level switches of a file and which of them are exported (exported name -> local name). */
function fileSwitches(sf) {
  const switches = {};
  const exported = new Map();
  const decls = new Map();
  const consts = new Map();
  for (const st of sf.statements) {
    if (ts.isVariableStatement(st) && (st.declarationList.flags & ts.NodeFlags.Const)) {
      for (const d of st.declarationList.declarations) if (ts.isIdentifier(d.name) && d.initializer) consts.set(d.name.text, d.initializer);
    }
  }
  for (const st of sf.statements) {
    if (ts.isVariableStatement(st) && (st.declarationList.flags & ts.NodeFlags.Const)) {
      for (const d of st.declarationList.declarations) {
        if (!ts.isIdentifier(d.name)) continue;
        const els = switchElements(d.initializer, name => consts.get(name) ?? null);
        if (!els) continue;
        switches[d.name.text] = els;
        decls.set(d.name.text, d.name);
        if (hasExport(st)) exported.set(d.name.text, d.name.text);
      }
    }
  }
  for (const st of sf.statements) {
    if (ts.isExportDeclaration(st) && !st.moduleSpecifier && st.exportClause && ts.isNamedExports(st.exportClause)) {
      for (const el of st.exportClause.elements) {
        const local = (el.propertyName ?? el.name).text;
        if (switches[local]) exported.set(el.name.text, local);
      }
    }
  }
  return { switches, exported, decls };
}

/**
 * A type checker over this one file (no lib, no module resolution): enough to resolve every
 * identifier to its binding, so a parameter or local that shadows a switch name is not the
 * switch (finding 6). Imports stay unresolved alias symbols, which is what we compare against.
 */
const checkerCache = new Map();
function checkerFor(sf) {
  if (!checkerCache.has(sf)) {
    const name = sf.fileName;
    const host = {
      getSourceFile: f => (norm(f).endsWith(name) ? sf : undefined),
      fileExists: f => norm(f).endsWith(name),
      readFile: () => undefined,
      getDefaultLibFileName: () => 'lib.d.ts',
      writeFile: () => {},
      getCurrentDirectory: () => '',
      getCanonicalFileName: f => f,
      useCaseSensitiveFileNames: () => true,
      getNewLine: () => '\n',
      getDirectories: () => [],
    };
    const program = ts.createProgram({ rootNames: [name], options: { noLib: true, noResolve: true, types: [], noEmit: true, allowJs: true }, host });
    checkerCache.set(sf, program.getTypeChecker());
    if (checkerCache.size > 200) checkerCache.delete(checkerCache.keys().next().value);
  }
  return checkerCache.get(sf);
}

/**
 * Counts mutation sites per switch key, by binding (findings 5 and 6).
 *   roots       Map<declaration name node, key>: the switch itself (top-level const or import specifier)
 *   namespaces  Map<namespace import name node, Map<exported name, key>>
 * Recognised: `S.add(…)` / `S['add'](…)` / `(S).add(…)` (MUTATING_METHODS), `Object.assign(S…)`,
 * assignment / `++` / `--` / `delete` on a member of S at any depth, `ns.S…` for a namespace
 * import, and local aliases (`const s = S`, `const { S: s } = ns`) of S or of a member of S.
 */
function countMutations(sf, roots, namespaces = new Map()) {
  const checker = checkerFor(sf);
  const sym = id => checker.getSymbolAtLocation(id);
  const rootSym = new Map();
  for (const [node, key] of roots) { const s = sym(node); if (s) rootSym.set(s, key); }
  const nsSym = new Map();
  for (const [node, map] of namespaces) { const s = sym(node); if (s) nsSym.set(s, map); }

  /** The switch key `expr` is (or is a member of), else null. */
  const switchOf = expr => {
    const e = strip(expr);
    if (!e) return null;
    if (ts.isIdentifier(e)) return rootSym.get(sym(e)) ?? null;
    if (isMember(e)) {
      const inner = strip(e.expression);
      if (inner && ts.isIdentifier(inner)) {
        const ns = nsSym.get(sym(inner));
        if (ns) { const n = memberName(e); return n === null ? null : ns.get(n) ?? null; }
      }
      return switchOf(e.expression);
    }
    return null;
  };

  // Local aliases (repeat until stable: an alias of an alias).
  const decls = [];
  const collect = node => { if (ts.isVariableDeclaration(node) && node.initializer) decls.push(node); ts.forEachChild(node, collect); };
  collect(sf);
  for (let changed = true; changed;) {
    changed = false;
    for (const d of decls) {
      if (ts.isIdentifier(d.name)) {
        const s = sym(d.name);
        const key = switchOf(d.initializer);
        if (s && key && !rootSym.has(s)) { rootSym.set(s, key); changed = true; }
      } else if (ts.isObjectBindingPattern(d.name)) {
        const init = strip(d.initializer);
        const ns = init && ts.isIdentifier(init) ? nsSym.get(sym(init)) : null;
        const whole = ns ? null : switchOf(d.initializer);
        for (const el of d.name.elements) {
          if (el.dotDotDotToken || !ts.isIdentifier(el.name)) continue;
          const from = el.propertyName ? propName(el.propertyName) : el.name.text;
          const key = ns ? (from === null ? null : ns.get(from) ?? null) : whole;
          const s = sym(el.name);
          if (s && key && !rootSym.has(s)) { rootSym.set(s, key); changed = true; }
        }
      }
    }
  }

  const counts = new Map();
  const hit = key => { if (key) counts.set(key, (counts.get(key) ?? 0) + 1); };
  const memberOwner = n => { const e = strip(n); return isMember(e) ? switchOf(e.expression) : null; };
  const isAssign = k => k >= ts.SyntaxKind.FirstAssignment && k <= ts.SyntaxKind.LastAssignment;
  const isIncDec = k => k === ts.SyntaxKind.PlusPlusToken || k === ts.SyntaxKind.MinusMinusToken;
  const visit = node => {
    if (ts.isCallExpression(node)) {
      const c = strip(node.expression);
      if (isMember(c)) {
        const name = memberName(c);
        const owner = strip(c.expression);
        if (name !== null && MUTATING_METHODS.has(name)) hit(switchOf(c.expression));
        else if (name === 'assign' && owner && ts.isIdentifier(owner) && owner.text === 'Object' && node.arguments.length) hit(switchOf(node.arguments[0]));
      }
    } else if (ts.isBinaryExpression(node) && isAssign(node.operatorToken.kind)) {
      hit(memberOwner(node.left));
    } else if ((ts.isPrefixUnaryExpression(node) || ts.isPostfixUnaryExpression(node)) && isIncDec(node.operator)) {
      hit(memberOwner(node.operand));
    } else if (ts.isDeleteExpression(node)) {
      hit(memberOwner(node.expression));
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return counts;
}

const isFunctionLike = n => ts.isArrowFunction(n) || ts.isFunctionExpression(n) || ts.isFunctionDeclaration(n)
  || ts.isMethodDeclaration(n) || ts.isGetAccessorDeclaration(n) || ts.isSetAccessorDeclaration(n) || ts.isConstructorDeclaration(n);

/** Label of an expression that runs code when it is evaluated (outside any function body), else null. */
function executableKind(n) {
  if (ts.isCallExpression(n)) return n.expression.kind === ts.SyntaxKind.ImportKeyword ? 'import()' : 'call';
  if (ts.isNewExpression(n)) return 'new';
  if (ts.isAwaitExpression(n)) return 'await';
  if (ts.isYieldExpression(n)) return 'yield';
  if (ts.isTaggedTemplateExpression(n)) return 'tagged-template';
  if (ts.isDeleteExpression(n)) return 'delete';
  if (ts.isBinaryExpression(n) && n.operatorToken.kind >= ts.SyntaxKind.FirstAssignment
    && n.operatorToken.kind <= ts.SyntaxKind.LastAssignment) return 'assignment';
  if ((ts.isPrefixUnaryExpression(n) || ts.isPostfixUnaryExpression(n))
    && (n.operator === ts.SyntaxKind.PlusPlusToken || n.operator === ts.SyntaxKind.MinusMinusToken)) return 'assignment';
  return null;
}

/**
 * Departures of a register file from the declaration form (F7): top level only `import type`,
 * literal constants and exported functions whose body is only `….features.define({…})` calls.
 * In such a call `load` is a function (arrow, function expression or method) and nothing in the
 * arguments runs at registration: calls, IIFEs, `new`, `await`, assignments are only allowed inside
 * function bodies (finding 1). `import()` only inside the body of the `load` function; at most
 * REGISTER_MAX_LINES lines.
 */
export function registerDeviations(rel, text) {
  const sf = parse(rel, text);
  const out = [];
  const loadFns = new Set();
  const isLiteral = expr => {
    const e = unwrap(expr);
    if (!e) return false;
    if (isStr(e) || ts.isNumericLiteral(e) || e.kind === ts.SyntaxKind.TrueKeyword || e.kind === ts.SyntaxKind.FalseKeyword
      || e.kind === ts.SyntaxKind.NullKeyword) return true;
    if (ts.isPrefixUnaryExpression(e)) return ts.isNumericLiteral(e.operand);
    if (ts.isArrayLiteralExpression(e)) return e.elements.every(isLiteral);
    if (ts.isObjectLiteralExpression(e)) return e.properties.every(p => ts.isPropertyAssignment(p) && isLiteral(p.initializer));
    return false;
  };
  const isDefineCall = (st, fnName) => {
    if (!ts.isExpressionStatement(st) || !ts.isCallExpression(st.expression)) return false;
    const call = st.expression, c = call.expression;
    if (!ts.isPropertyAccessExpression(c) || c.name.text !== 'define') return false;
    const owner = c.expression;
    const ownerOk = (ts.isIdentifier(owner) && owner.text === 'features')
      || (ts.isPropertyAccessExpression(owner) && owner.name.text === 'features' && ts.isIdentifier(owner.expression));
    const arg = call.arguments[0];
    if (!ownerOk || !arg || !ts.isObjectLiteralExpression(arg)) return false;
    let load = 0;
    for (const p of arg.properties) {
      if (!p.name || propName(p.name) !== 'load') continue;
      load++;
      if (ts.isMethodDeclaration(p)) loadFns.add(p);
      else if (ts.isPropertyAssignment(p) && (ts.isArrowFunction(p.initializer) || ts.isFunctionExpression(p.initializer))) loadFns.add(p.initializer);
      else out.push(`define ${fnName}: load is not a function`);
    }
    if (load === 0) out.push(`define ${fnName}: no load`);
    // Nothing in the arguments may run at registration: only function bodies may hold code.
    for (const a of call.arguments) {
      const scan = (node, prop) => {
        if (isFunctionLike(node)) return;
        const kind = executableKind(node);
        if (kind) out.push(`define ${fnName}: ${kind} in ${prop}`);
        ts.forEachChild(node, child => scan(child, prop));
      };
      if (a === arg) {
        for (const p of arg.properties) {
          if (ts.isMethodDeclaration(p) || ts.isGetAccessorDeclaration(p) || ts.isSetAccessorDeclaration(p)) {
            if (p.name && ts.isComputedPropertyName(p.name)) scan(p.name.expression, '[computed]');
            continue;
          }
          scan(p, p.name ? (propName(p.name) ?? '[computed]') : '...spread');
        }
      } else scan(a, 'extra argument');
    }
    return true;
  };
  const describe = st => (ts.isExpressionStatement(st) && ts.isCallExpression(st.expression)
    ? `call ${st.expression.expression.getText(sf).replace(/\s+/g, '')}` : kindName(st));
  for (const st of sf.statements) {
    if (ts.isImportDeclaration(st) || ts.isExportDeclaration(st) || ts.isInterfaceDeclaration(st)
      || ts.isTypeAliasDeclaration(st) || ts.isEmptyStatement(st)) continue; // value imports are measured separately
    if (ts.isVariableStatement(st)) {
      const isConst = !!(st.declarationList.flags & ts.NodeFlags.Const);
      for (const d of st.declarationList.declarations) {
        if (!isConst || !isLiteral(d.initializer)) out.push(`const ${d.name.getText(sf)}`);
      }
      continue;
    }
    if (ts.isFunctionDeclaration(st)) {
      const name = st.name?.text ?? '(anonymous)';
      if (!hasExport(st)) out.push(`function-not-exported ${name}`);
      for (const b of st.body?.statements ?? []) if (!isDefineCall(b, name)) out.push(`body ${name}: ${describe(b)}`);
      continue;
    }
    out.push(`top-level ${describe(st)}`);
  }
  // Inside the BODY of a load function (not merely somewhere under the `load` property).
  const insideLoad = node => {
    for (let p = node.parent; p; p = p.parent) {
      if (loadFns.has(p)) return !!p.body && node.pos >= p.body.pos && node.end <= p.body.end;
    }
    return false;
  };
  const visit = node => {
    if (ts.isIdentifier(node) && node.text === 'isReleased') out.push('identifier isReleased');
    if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
      const arg = strip(node.arguments[0]);
      if (!arg || !isStr(arg)) out.push('import-computed');
      else if (!insideLoad(node)) out.push(`import-outside-load ${arg.text}`);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  if (countLines(text) > REGISTER_MAX_LINES) out.push(`lines-over-${REGISTER_MAX_LINES}`);
  // Occurrence suffix keeps a second identical departure visible as a new key.
  const seen = new Map();
  return out.map(k => { const n = (seen.get(k) ?? 0) + 1; seen.set(k, n); return n === 1 ? k : `${k} #${n}`; }).sort();
}

// ---------------------------------------------------------------------------------------------
// Measurement
// ---------------------------------------------------------------------------------------------

function valueEdges(rel, text) {
  return parseEdges(text, rel).filter(e => e.kind !== 'type');
}

/**
 * Problems of a declaration host's use of the generated core index (plan-2703 F3; empty when the host
 * does not import it). Allowed is exactly one `import { CORE_FEATURES } from '…/core-features.index'`,
 * no mutation of CORE_FEATURES in the host, an index file in generator grammar (coreIndexGrammar, D4)
 * and entries that resolve to register files. The import target itself still needs its approval.
 */
function hostIndexProblems(rel, sf, src) {
  const decls = sf.statements.filter(st => (ts.isImportDeclaration(st) || ts.isExportDeclaration(st)) && st.moduleSpecifier
    && ts.isStringLiteral(st.moduleSpecifier) && !(st.importClause?.isTypeOnly || st.isTypeOnly)
    && moduleTarget(rel, st.moduleSpecifier.text, src.exists) === CORE_INDEX_FILE);
  if (!decls.length) return [];
  const out = [];
  if (decls.length > 1) out.push(`${decls.length} imports of ${CORE_INDEX_FILE}; exactly one is allowed`);
  const roots = new Map();
  for (const st of decls) {
    const b = ts.isImportDeclaration(st) ? st.importClause?.namedBindings : null;
    const el = b && ts.isNamedImports(b) && b.elements.length === 1 && !st.importClause.name ? b.elements[0] : null;
    if (!el || el.isTypeOnly || el.propertyName || el.name.text !== CORE_INDEX_EXPORT) {
      out.push(`import form: only "import { ${CORE_INDEX_EXPORT} } from '…/core-features.index'" is allowed, found ${st.getText(sf)}`);
    } else roots.set(el.name, CORE_INDEX_EXPORT);
  }
  if (roots.size) {
    const n = countMutations(sf, roots).get(CORE_INDEX_EXPORT) ?? 0;
    if (n) out.push(`${n} mutation site(s) of ${CORE_INDEX_EXPORT}; the host iterates the index as generated`);
  }
  const text = src.read(CORE_INDEX_FILE);
  if (text == null) return [...out, `${CORE_INDEX_FILE} is missing`].map(p => `core index: ${p}`);
  const { entries, problems } = coreIndexGrammar(text, ts);
  out.push(...problems.map(p => `${CORE_INDEX_FILE} ${p}`));
  // The entries' register form is the register group's job (every src/features/*.register.ts is measured).
  for (const e of entries) {
    const target = moduleTarget(CORE_INDEX_FILE, e.module, src.exists);
    if (!REGISTER_PATTERN.test(target)) out.push(`index entry ${e.binding}: ${e.module} resolves to no src/features/*.register.ts`);
  }
  return out.map(p => `core index: ${p}`);
}

/**
 * Measures the whole boundary. `overrides` replaces file contents (rel path -> text, null = deleted)
 * without touching the disk, so tests check edits in memory.
 */
export function measureTree({ root = ROOT, overrides = {} } = {}) {
  const src = makeSource(root, overrides);
  const registerFiles = {};
  const registerList = uniqSorted([
    ...(existsSync(resolve(root, 'src/features')) ? readdirSync(resolve(root, 'src/features')).map(n => `src/features/${n}`) : []),
    ...Object.keys(overrides),
  ].filter(rel => REGISTER_PATTERN.test(rel) && src.exists(rel)));
  for (const rel of registerList) {
    const text = src.read(rel);
    const imports = valueEdges(rel, text).filter(e => e.kind === 'static').map(e => moduleTarget(rel, e.specifier, src.exists));
    registerFiles[rel] = { registerImport: uniqSorted(imports), deviation: registerDeviations(rel, text) };
  }
  const isCleanRegister = rel => !!registerFiles[rel] && !registerFiles[rel].registerImport.length && !registerFiles[rel].deviation.length;

  const files = {};
  const exportedSwitches = [];
  for (const rel of PROTECTED_FILES) {
    const text = src.read(rel);
    if (text == null) {
      files[rel] = { import: [], dynamicImport: [], computed: [], switch: [], mutation: [], switches: {}, lines: 0, cleanRegisterImports: [], indexProblems: [] };
      continue;
    }
    const sf = parse(rel, text);
    const edges = valueEdges(rel, text);
    const imports = edges.filter(e => e.kind === 'static').map(e => moduleTarget(rel, e.specifier, src.exists));
    const dynamics = edges.filter(e => e.kind === 'dynamic').map(e => moduleTarget(rel, e.specifier, src.exists));
    const computed = edges.filter(e => e.kind === 'computed').map(e => e.specifier.replace(/\s+/g, ' '));
    const { switches, exported, decls } = fileSwitches(sf);
    const switchKeys = Object.entries(switches).flatMap(([name, els]) => [name, ...els.map(el => `${name}:${el}`)]);
    const own = decls.size ? countMutations(sf, new Map([...decls].map(([n, node]) => [node, n]))) : new Map();
    const mutation = [];
    for (const [name, n] of own) for (let i = 1; i <= n; i++) mutation.push(`${name}@${rel}#${i}`);
    for (const [exportedName, local] of exported) exportedSwitches.push({ file: rel, exportedName, name: local });

    // Logic lines: the plugin-first declaration lines in the hosts do not count (F5, Gate R2-5).
    // Only a declarative call is exempt: its arguments are identifiers, literals or member chains
    // of those; an argument with a function body, a call or anything else counts in full (finding 2).
    let lines = countLines(text);
    const cleanRegisterImports = [];
    const indexProblems = DECLARATION_HOSTS.includes(rel) ? hostIndexProblems(rel, sf, src) : [];
    if (DECLARATION_HOSTS.includes(rel)) {
      const declLines = new Set();
      const callees = new Set();
      const lineOf = pos => sf.getLineAndCharacterOfPosition(pos).line;
      const mark = node => { for (let l = lineOf(node.getStart(sf)); l <= lineOf(node.getEnd()); l++) declLines.add(l); };
      for (const st of sf.statements) {
        if (!ts.isImportDeclaration(st) || st.importClause?.isTypeOnly) continue;
        const target = moduleTarget(rel, st.moduleSpecifier.text, src.exists);
        if (!REGISTER_PATTERN.test(target) || !isCleanRegister(target)) continue;
        cleanRegisterImports.push(target);
        mark(st);
        const b = st.importClause?.namedBindings;
        if (b && ts.isNamedImports(b)) for (const el of b.elements) callees.add(el.name.text);
      }
      const declarative = expr => {
        const e = strip(expr);
        if (!e) return false;
        if (ts.isIdentifier(e) || isStr(e) || ts.isNumericLiteral(e) || [ts.SyntaxKind.TrueKeyword, ts.SyntaxKind.FalseKeyword,
          ts.SyntaxKind.NullKeyword, ts.SyntaxKind.ThisKeyword].includes(e.kind)) return true;
        return ts.isPropertyAccessExpression(e) && declarative(e.expression);
      };
      const visit = node => {
        if (ts.isExpressionStatement(node) && ts.isCallExpression(node.expression)
          && ts.isIdentifier(node.expression.expression) && callees.has(node.expression.expression.text)
          && node.expression.arguments.every(declarative)) mark(node);
        ts.forEachChild(node, visit);
      };
      if (callees.size) visit(sf);
      lines -= declLines.size;
    }
    files[rel] = {
      import: uniqSorted(imports), dynamicImport: uniqSorted(dynamics), computed: uniqSorted(computed),
      switch: uniqSorted(switchKeys), mutation, switches, lines, cleanRegisterImports: uniqSorted(cleanRegisterImports), indexProblems,
    };
  }

  // Mutation sites of exported switches in importing files (Gate R2-3).
  if (exportedSwitches.length) {
    const names = [...new Set(exportedSwitches.map(s => s.exportedName))];
    for (const rel of src.srcFiles()) {
      const text = src.read(rel);
      if (text == null || !names.some(n => text.includes(n))) continue;
      const sf = parse(rel, text);
      const roots = new Map();
      const namespaces = new Map();
      for (const st of sf.statements) {
        if (!ts.isImportDeclaration(st) || st.importClause?.isTypeOnly) continue;
        const b = st.importClause?.namedBindings;
        if (!b) continue;
        const target = moduleTarget(rel, st.moduleSpecifier.text, src.exists);
        if (target === rel) continue;
        const ofTarget = exportedSwitches.filter(x => x.file === target);
        if (!ofTarget.length) continue;
        if (ts.isNamespaceImport(b)) {
          namespaces.set(b.name, new Map(ofTarget.map(s => [s.exportedName, `${s.file}|${s.name}`])));
          continue;
        }
        for (const el of b.elements) {
          if (el.isTypeOnly) continue;
          const s = ofTarget.find(x => x.exportedName === (el.propertyName ?? el.name).text);
          if (s) roots.set(el.name, `${s.file}|${s.name}`);
        }
      }
      if (!roots.size && !namespaces.size) continue;
      for (const [key, n] of countMutations(sf, roots, namespaces)) {
        const [file, name] = key.split('|');
        for (let i = 1; i <= n; i++) files[file].mutation.push(`${name}@${rel}#${i}`);
      }
    }
    for (const f of Object.values(files)) f.mutation = uniqSorted(f.mutation);
  }
  return { files, registerFiles };
}

// ---------------------------------------------------------------------------------------------
// Anchor
// ---------------------------------------------------------------------------------------------

/** sha256 over canonical JSON (parsed, keys sorted, no whitespace) — LF/CRLF do not change it (Gate R2-6). */
export function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map(k => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}
export const anchorSha256 = anchorText => createHash('sha256').update(canonicalJson(JSON.parse(anchorText))).digest('hex');

export function buildAnchor(measured, { commit, date, grandfatheredPlans }) {
  const files = {};
  for (const [rel, f] of Object.entries(measured.files)) {
    files[rel] = { import: f.import, dynamicImport: f.dynamicImport, computed: f.computed, switch: f.switch, mutation: f.mutation, lines: f.lines };
  }
  return {
    $note: [
      'plan-2617 / contract-plugins Rule 10. IMMUTABLE: its canonical sha256 is pinned in tests/core-plugin-boundary.node.test.ts.',
      'Changing it is a contract exception and needs Thomas\'s word. Shrinking goes into core-plugin-allowlist.json (node scripts/core-plugin-boundary.mjs --write).',
    ],
    takenAt: { commit, date },
    tolerance: TOLERANCE,
    registerMaxLines: REGISTER_MAX_LINES,
    protectedFiles: [...PROTECTED_FILES],
    files,
    registerFiles: measured.registerFiles,
    grandfatheredPlans: [...grandfatheredPlans],
  };
}

export function emptyAllowlist() {
  return {
    $note: [
      'plan-2617 / contract-plugins Rule 10. Only shrinks against tests/fixtures/core-plugin-anchor.json.',
      'Allowed = (anchor - removed) + approvals. removed/linePins/grandfatheredRemoved/removedApprovals are written by node scripts/core-plugin-boundary.mjs --write (never by hand to raise anything).',
      'An approval: { file, kind, value, approvedBy: "thomas" (+ reason, date) | "grandfathered:plan-NNNN" (+ date) }. kind: import | dynamicImport | computed | switch | mutation | registerImport | deviation | lines.',
      'removedApprovals: identities { file, kind, value, approvedBy, date } of dropped approvals; such an entry never comes back (a returning item needs a new approval with a new date).',
    ],
    removed: {},
    linePins: {},
    grandfatheredRemoved: [],
    removedApprovals: [],
    approvals: [],
  };
}

/** Identity of an approval entry (finding 7): file, kind, value, approvedBy, date. */
export const approvalIdentity = a => ({ file: a?.file, kind: a?.kind, value: a?.value, approvedBy: a?.approvedBy, date: a?.date });
const identityKey = a => canonicalJson(approvalIdentity(a));
const sortIdentities = list => [...new Map(list.map(a => [identityKey(a), approvalIdentity(a)])).entries()]
  .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([, a]) => a);

// ---------------------------------------------------------------------------------------------
// Check
// ---------------------------------------------------------------------------------------------

const WRITE_HINT = 'node scripts/core-plugin-boundary.mjs --write';
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function anchorKeys(anchor, file, kind) {
  if (REGISTER_KINDS.includes(kind)) return anchor.registerFiles?.[file]?.[kind] ?? [];
  return anchor.files?.[file]?.[kind] ?? [];
}

/** Effective grandfathered list = anchor list − allowlist.grandfatheredRemoved. */
export function effectiveGrandfathered(anchor, allowlist) {
  const removed = new Set(allowlist.grandfatheredRemoved ?? []);
  return (anchor.grandfatheredPlans ?? []).filter(n => !removed.has(n));
}

/** Validity of one approval entry; returns a reason string or null. */
export function approvalProblem(a, grandfathered) {
  if (!a || typeof a !== 'object') return 'not an object';
  if (typeof a.file !== 'string' || !a.file) return 'missing file';
  if (!APPROVAL_KINDS.includes(a.kind)) return `unknown kind ${JSON.stringify(a.kind)}`;
  if (a.kind === 'lines' ? !Number.isInteger(a.value) : typeof a.value !== 'string') return 'bad value';
  if (typeof a.date !== 'string' || !DATE_RE.test(a.date)) return 'missing date (yyyy-mm-dd)';
  if (a.approvedBy === 'thomas') return typeof a.reason === 'string' && a.reason.trim() ? null : 'approvedBy "thomas" needs a reason';
  const m = /^grandfathered:plan-(\d+)$/.exec(a.approvedBy ?? '');
  if (m) return grandfathered.includes(Number(m[1])) ? null : `plan-${m[1]} is not on the closed grandfathered list`;
  return `approvedBy must be "thomas" or "grandfathered:plan-NNNN", got ${JSON.stringify(a.approvedBy)}`;
}

/** Base line pin of a file: min(anchor, allowlist.linePins). */
const basePin = (anchor, allowlist, file) => Math.min(anchor.files[file]?.lines ?? 0, allowlist.linePins?.[file] ?? Infinity);

/**
 * Compares a measurement against anchor + allowlist. Returns violations as
 * `{ group, message }`; groups: anchor, imports, index, switches, lines, register, approvals.
 */
export function check(measured, anchor, allowlist) {
  const v = [];
  const push = (group, message) => v.push({ group, message });
  const grandfathered = effectiveGrandfathered(anchor, allowlist);

  // --- allowlist integrity against the anchor -----------------------------------------------
  for (const key of Object.keys(allowlist)) if (!ALLOWLIST_KEYS.has(key)) push('anchor', `allowlist: unknown key "${key}" (the grandfathered list lives in the anchor only)`);
  for (const n of allowlist.grandfatheredRemoved ?? []) {
    if (!(anchor.grandfatheredPlans ?? []).includes(n)) push('anchor', `allowlist.grandfatheredRemoved: plan-${n} is not in the anchor's list`);
  }
  for (const [file, kinds] of Object.entries(allowlist.removed ?? {})) {
    for (const [kind, keys] of Object.entries(kinds)) {
      const known = new Set(anchorKeys(anchor, file, kind));
      for (const k of keys) if (!known.has(k)) push('anchor', `allowlist.removed ${file} ${kind} "${k}" is not in the anchor`);
    }
  }
  for (const [file, pin] of Object.entries(allowlist.linePins ?? {})) {
    if (!anchor.files[file]) push('anchor', `allowlist.linePins: ${file} is not a protected file of the anchor`);
    else if (!Number.isInteger(pin) || pin > anchor.files[file].lines) {
      push('lines', `allowlist.linePins ${file}: ${pin} raises the anchor pin ${anchor.files[file].lines}; a raise needs an approval of kind "lines"`);
    }
  }

  const removedApprovals = allowlist.removedApprovals ?? [];
  if (!Array.isArray(removedApprovals)) push('anchor', 'allowlist.removedApprovals must be a list');
  const removedIds = new Set();
  for (const r of Array.isArray(removedApprovals) ? removedApprovals : []) {
    if (!r || typeof r !== 'object' || typeof r.file !== 'string' || !APPROVAL_KINDS.includes(r.kind) || r.value === undefined) {
      push('anchor', `allowlist.removedApprovals: malformed entry ${JSON.stringify(r)}`);
    } else removedIds.add(identityKey(r));
  }

  // --- approvals ------------------------------------------------------------------------------
  const valid = [];
  for (const a of allowlist.approvals ?? []) {
    const problem = approvalProblem(a, grandfathered)
      ?? (removedIds.has(identityKey(a)) ? `this approval was removed before (allowlist.removedApprovals) and does not come back; a returning item needs a new approval (new date, approvedBy "thomas" with reason)` : null);
    if (problem) push('approvals', `approval ${JSON.stringify(a)}: ${problem}`);
    else valid.push(a);
  }
  const approved = (file, kind, key) => valid.some(a => a.file === file && a.kind === kind && a.value === key);
  const removedOf = (file, kind) => new Set(allowlist.removed?.[file]?.[kind] ?? []);
  const anchored = (file, kind, key) => anchorKeys(anchor, file, kind).includes(key) && !removedOf(file, kind).has(key);
  const allowed = (file, kind, key) => anchored(file, kind, key) || approved(file, kind, key);

  // --- protected files --------------------------------------------------------------------------
  const tolerance = anchor.tolerance ?? TOLERANCE;
  for (const file of Object.keys(anchor.files)) {
    const m = measured.files[file];
    if (!m) continue;
    const host = DECLARATION_HOSTS.includes(file);
    if (host) for (const p of m.indexProblems ?? []) push('index', `${file}: ${p}`);
    for (const key of m.import) {
      if (allowed(file, 'import', key) || (host && m.cleanRegisterImports.includes(key))) continue;
      const hint = REGISTER_PATTERN.test(key) ? ' (that register file is not thin: see the register group)' : '';
      push('imports', `${file}: new import ${key}${hint} -> declare it in src/features/<id>.register.ts (thin: types + import() only) or add an approval with approvedBy "thomas" | "grandfathered:plan-NNNN"`);
    }
    for (const key of m.dynamicImport) if (!allowed(file, 'dynamicImport', key)) push('imports', `${file}: new dynamic import ${key} -> move it behind a feature declaration (src/features/<id>.register.ts) or add an approval`);
    for (const key of m.computed) if (!allowed(file, 'computed', key)) push('imports', `${file}: computed import ${key} is not in the anchor`);
    for (const key of m.switch) if (!allowed(file, 'switch', key)) push('switches', `${file}: new feature switch element ${key}; it belongs at a seam (plan-2598) or needs an approval`);
    for (const key of m.mutation) if (!allowed(file, 'mutation', key)) push('switches', `${file}: new mutation site of a feature switch ${key}; it belongs at a seam (plan-2598) or needs an approval`);

    const base = basePin(anchor, allowlist, file);
    const raise = valid.filter(a => a.file === file && a.kind === 'lines').reduce((mx, a) => Math.max(mx, a.value), -Infinity);
    const pin = Math.max(base, raise);
    if (m.lines > pin + tolerance) push('lines', `${file}: pinned ${pin}, now ${m.lines} (+${m.lines - pin} > tolerance ${tolerance})`);
  }

  // --- register files ---------------------------------------------------------------------------
  const gateModule = 'src/core/rv-release-gate.ts';
  for (const [file, r] of Object.entries(measured.registerFiles)) {
    const legacyGate = r.registerImport.includes(gateModule) && anchored(file, 'registerImport', gateModule);
    for (const key of r.registerImport) {
      if (key === gateModule && !legacyGate) {
        push('register', `${file}: value import ${key}; use gate: in define`);
      } else if (!allowed(file, 'registerImport', key)) {
        push('register', `${file}: value import ${key}; a register file imports types only and loads its body with import() in load`);
      }
    }
    for (const key of r.deviation) {
      // The two anchored gate imports each account for one binding and one call.
      if (legacyGate && (key === 'identifier isReleased' || key === 'identifier isReleased #2')) continue;
      if (key.startsWith('identifier isReleased')
        || /^import-outside-load (?:.*\/)?rv-release-gate(?:\.[cm]?[jt]sx?)?(?:[?#].*)?(?: #\d+)?$/.test(key)) {
        push('register', `${file}: ${key}; use gate: in define`);
      } else if (!allowed(file, 'deviation', key)) push('register', `${file}: not a thin declaration: ${key}`);
    }
  }

  // --- stale approvals (no counterpart in the code) --------------------------------------------
  for (const a of staleApprovals(measured, anchor, allowlist, valid)) {
    push('approvals', a.kind === 'lines'
      ? `stale approval: ${a.file} lines ${a.value} is no longer needed (${measured.files[a.file]?.lines ?? 0} lines <= pin ${basePin(anchor, allowlist, a.file)} + ${tolerance}); run ${WRITE_HINT}`
      : `stale approval: ${a.file} ${a.kind} "${a.value}" has no counterpart in the code; run ${WRITE_HINT}`);
  }
  return v;
}

/** Valid approvals without an actual counterpart: the key is not measured, or a line raise is not needed. */
export function staleApprovals(measured, anchor, allowlist, approvals) {
  const tolerance = anchor.tolerance ?? TOLERANCE;
  return approvals.filter(a => {
    if (a.kind === 'lines') return (measured.files[a.file]?.lines ?? 0) <= basePin(anchor, allowlist, a.file) + tolerance;
    const present = REGISTER_KINDS.includes(a.kind)
      ? measured.registerFiles[a.file]?.[a.kind]?.includes(a.value)
      : measured.files[a.file]?.[a.kind]?.includes(a.value);
    return !present;
  });
}

// ---------------------------------------------------------------------------------------------
// --write: only shrinks (never adds an approval, never raises a pin, never touches the anchor)
// ---------------------------------------------------------------------------------------------

/**
 * `prev` (optional) = the allowlist on the merge base: approvals it had that are gone now are
 * recorded in removedApprovals too, so a hand-deleted approval can not come back either.
 */
export function writeAllowlist(anchor, allowlist, measured, prev = null) {
  const base = { ...emptyAllowlist(), ...structuredClone(allowlist) };
  const next = { $note: emptyAllowlist().$note, removed: {}, linePins: {}, grandfatheredRemoved: [], removedApprovals: [], approvals: [] };
  for (const key of Object.keys(base)) if (!(key in next)) next[key] = base[key]; // unknown keys stay (and stay red)
  const addRemoved = (file, kind, keys) => {
    if (!keys.length) return;
    next.removed[file] ??= {};
    next.removed[file][kind] = uniqSorted([...(next.removed[file][kind] ?? []), ...keys]);
  };
  for (const [file, kinds] of Object.entries(base.removed ?? {})) for (const [kind, keys] of Object.entries(kinds)) addRemoved(file, kind, keys);
  for (const file of Object.keys(anchor.files)) {
    const m = measured.files[file];
    for (const kind of FILE_KINDS) addRemoved(file, kind, anchorKeys(anchor, file, kind).filter(k => !(m?.[kind] ?? []).includes(k)));
    const current = basePin(anchor, base, file);
    const lines = m?.lines ?? 0;
    const pin = Math.min(current, lines);
    if (pin < (anchor.files[file].lines ?? 0)) next.linePins[file] = pin;
  }
  for (const file of Object.keys(anchor.registerFiles ?? {})) {
    const r = measured.registerFiles[file];
    for (const kind of REGISTER_KINDS) addRemoved(file, kind, anchorKeys(anchor, file, kind).filter(k => !(r?.[kind] ?? []).includes(k)));
  }
  next.removed = Object.fromEntries(Object.entries(next.removed).sort(([a], [b]) => a.localeCompare(b))
    .map(([f, kinds]) => [f, Object.fromEntries(Object.entries(kinds).sort(([a], [b]) => a.localeCompare(b)))]));
  next.linePins = Object.fromEntries(Object.entries(next.linePins).sort(([a], [b]) => a.localeCompare(b)));
  next.grandfatheredRemoved = uniqSorted((base.grandfatheredRemoved ?? []).map(Number)).sort((a, b) => a - b);
  // Drop stale approvals only; invalid ones stay (and stay red).
  const grandfathered = effectiveGrandfathered(anchor, next);
  const approvals = base.approvals ?? [];
  const stale = new Set(staleApprovals(measured, anchor, next, approvals.filter(a => !approvalProblem(a, grandfathered))));
  next.approvals = approvals.filter(a => !stale.has(a));
  // Every dropped approval is recorded by its identity, permanently (finding 7).
  const kept = new Set(next.approvals.map(identityKey));
  const droppedSinceBase = (prev?.approvals ?? []).filter(a => a && typeof a === 'object' && !kept.has(identityKey(a)));
  next.removedApprovals = sortIdentities([...(Array.isArray(base.removedApprovals) ? base.removedApprovals : []), ...stale, ...droppedSinceBase]);
  return next;
}

// ---------------------------------------------------------------------------------------------
// Monotonic against the merge base (Gate R2-1)
// ---------------------------------------------------------------------------------------------

/** `prev` = allowlist on the merge base (null: none there, first landing). */
export function compareMonotonic(prev, cur) {
  if (!prev) return [];
  const v = [];
  for (const [file, kinds] of Object.entries(prev.removed ?? {})) {
    for (const [kind, keys] of Object.entries(kinds)) {
      const now = new Set(cur.removed?.[file]?.[kind] ?? []);
      for (const k of keys) if (!now.has(k)) v.push(`removed ${file} ${kind} "${k}" was dropped since the merge base; it comes back only through an approval`);
    }
  }
  const gNow = new Set(cur.grandfatheredRemoved ?? []);
  for (const n of prev.grandfatheredRemoved ?? []) if (!gNow.has(n)) v.push(`grandfatheredRemoved plan-${n} was dropped since the merge base`);
  for (const [file, pin] of Object.entries(prev.linePins ?? {})) {
    const now = cur.linePins?.[file];
    if (now === undefined) v.push(`linePins ${file} (${pin}) was deleted since the merge base`);
    else if (now > pin) v.push(`linePins ${file} rose from ${pin} to ${now} since the merge base`);
  }
  // Removed approvals only grow, and an approval gone since the merge base must be recorded (finding 7).
  const list = x => (Array.isArray(x) ? x : []);
  const rNow = new Set(list(cur.removedApprovals).map(identityKey));
  for (const r of list(prev.removedApprovals)) {
    if (!rNow.has(identityKey(r))) v.push(`removedApprovals ${identityKey(r)} was dropped since the merge base; a removed approval never comes back`);
  }
  const aNow = new Set(list(cur.approvals).map(identityKey));
  for (const a of list(prev.approvals)) {
    const k = identityKey(a);
    if (!aNow.has(k) && !rNow.has(k)) v.push(`approval ${k} was dropped since the merge base without a removedApprovals record; run ${WRITE_HINT}`);
  }
  return v;
}

// The runner and reference-state implementation live in git-reference-state.mjs.

/**
 * The allowlist on the merge base, fail closed (finding 3).
 *   base = `git merge-base origin/main HEAD` (no origin/main: `main`); no main ref or no merge base -> error.
 *   merge base == HEAD: only when HEAD provably is main (HEAD == the main ref, or the current branch
 *   is `main`) the parent HEAD~1 is the base (as bundle-budget-provenance does); otherwise error.
 *   'absent' (first landing) only when the base commit and its trees are readable AND
 *   `git cat-file -e <base>:<path>` says the path is not in that tree; any other failure -> error.
 *   'no-repo' when `repoRoot` itself has no `.git` entry (neither a directory nor, as in a worktree, a
 *   file): an exported tree without history (community export, tarball, precheck-community copy).
 *   git is not called at all then. A surrounding parent repository deliberately does not count, or an
 *   export tree could read the history of a foreign repository. With a `.git` entry every git failure
 *   (including a missing git binary) stays 'error' / 'git-unavailable', i.e. closed.
 * Returns { status: 'ok', ref, json } | { status: 'absent', ref } | { status: 'no-repo' }
 *   | { status: 'error' | 'git-unavailable', error }.
 * `options.git` = the git binary (tests use a missing one).
 */
export function allowlistAtMergeBase(repoRoot = ROOT, relPath = ALLOWLIST_PATH, { git = 'git' } = {}) {
  return fileAtReference(repoRoot, relPath, { git });
}

export function readJson(rel, root = ROOT) {
  return JSON.parse(readFileSync(resolve(root, rel), 'utf8'));
}

// ---------------------------------------------------------------------------------------------
// The complete guard: one function for test and CLI (finding 9)
// ---------------------------------------------------------------------------------------------

/**
 * Anchor integrity (canonical sha256 against ANCHOR_SHA256), monotonic against the merge base
 * (fail closed) and check(). Everything is read from `root` unless given.
 * Returns violations `{ group, message }`; extra groups: anchor (integrity), monotonic.
 * In a tree without `.git` (merge base status 'no-repo': community export, tarball) ONLY the
 * merge-base comparison is skipped, without a violation; anchor integrity and check() still run.
 * The skip is reported through `onNote(message)` (no violation, does not change the result).
 */
export function guard({ root = ROOT, anchorText, allowlist, measured, mergeBase, git = 'git', onNote } = {}) {
  const v = [];
  const text = anchorText ?? (existsSync(resolve(root, ANCHOR_PATH)) ? readFileSync(resolve(root, ANCHOR_PATH), 'utf8') : null);
  if (text == null) return [{ group: 'anchor', message: `${ANCHOR_PATH} is missing` }];
  let anchor;
  try { anchor = JSON.parse(text); } catch (error) { return [{ group: 'anchor', message: `${ANCHOR_PATH} is no JSON: ${error}` }]; }
  const sha = anchorSha256(text);
  if (sha !== ANCHOR_SHA256) {
    v.push({ group: 'anchor', message: `${ANCHOR_PATH} changed: canonical sha256 ${sha}, pinned ${ANCHOR_SHA256}. A changed anchor is a contract exception (contract-plugins Rule 10) and needs Thomas's word` });
  }
  const list = allowlist ?? (existsSync(resolve(root, ALLOWLIST_PATH)) ? readJson(ALLOWLIST_PATH, root) : emptyAllowlist());
  const base = mergeBase ?? allowlistAtMergeBase(root, ALLOWLIST_PATH, { git });
  if (base.status === 'ok') for (const m of compareMonotonic(base.json, list)) v.push({ group: 'monotonic', message: m });
  else if (base.status === 'no-repo') onNote?.(`no .git at ${root} (export tree) - merge-base monotonic comparison skipped; anchor and check still run`);
  else if (base.status !== 'absent') v.push({ group: 'monotonic', message: `merge-base comparison impossible (${base.status}): ${base.error}; the guard fails closed` });
  v.push(...check(measured ?? measureTree({ root }), anchor, list));
  return v;
}
