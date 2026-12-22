// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * static-import-graph.ts — walks the STATIC import graph of a TypeScript entry.
 *
 * Extracted from `tests/bundle-eager-imports.node.test.ts` (plan-499 §9.12)
 * when plan-773 Phase 5 needed the same walk for the robot program export.
 * Shared rather than copied for the reason `tests/helpers/mcp-schemas.ts`
 * states about itself: a second private copy is how one of them goes stale.
 *
 * ## What counts as an edge, and why the exclusions matter
 *
 * Only VALUE-level `import` / `export … from` edges are followed. The two
 * things that are deliberately NOT edges are exactly the two mechanisms a lazy
 * feature is built out of:
 *
 * - **`import('…')`** — a dynamic import is a chunk boundary. Rollup emits the
 *   target as a separate chunk, so it is not in the entry chunk by definition.
 *   The customer extension seam is one: main.ts reaches `@rv-ext` ONLY as an awaited
 *   `import('@rv-ext')` (plan-2329; `ext-boot-seam.node.test.ts` checks that with
 *   {@link dynamicSpecifiers} and {@link isExtensionSpecifier}).
 * - **`import type { … }`** — erased at build time; it carries no code at all.
 *   A clause is type-only when EVERY name in it is prefixed with `type`.
 *
 * The full measurement additionally follows .mjs and literal eager import.meta.glob
 * matches. Lazy globs remain excluded boundaries, just like dynamic import(). The
 * pin uses full since plan-2656 P3 (Thomas D4, 05.12.2026); callers pass PIN_METRIC.
 * Explicit legacy pin measurements keep the original .ts/.tsx edges.
 *
 * This is a lexical approximation of what Rollup does, not a bundle run — which
 * is the point: it is fast enough to be a guard, and it answers the only
 * question a lazy-loading rule asks, namely whether a file is REACHABLE from
 * the entry without crossing an `import()`.
 */

import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import ts from 'typescript';
import { resolveExtensionsRoot } from '../../scripts/lib/rv-extensions-root.mjs';

export type EagerMetric = 'pin' | 'full';
export type MetricOptions = { metric?: EagerMetric };
export type EagerFileSystem = {
  existsSync(path: string): boolean;
  readFileSync: {
    (path: string): Buffer;
    (path: string, encoding: 'utf8'): string;
  };
  inventory(directory: string): { name: string; directory: boolean }[];
};

/** All measured file access, including glob enumeration, uses this single interface. */
export const DISK_FILE_SYSTEM: EagerFileSystem = {
  existsSync, readFileSync,
  inventory: directory => existsSync(directory) ? readdirSync(directory, { withFileTypes: true })
    .map(entry => ({ name: entry.name, directory: entry.isDirectory() })) : [],
};

/** Repository root (the folder that holds `src/`), derived from this file. */
export const REPO_ROOT = resolve(__dirname, '..', '..');

/** A separate walker instance binds the whole filesystem before resolving any measured path. */
export function createEagerWalker({ root = REPO_ROOT, fs = DISK_FILE_SYSTEM, strict = false }:
  { root?: string; fs?: EagerFileSystem; strict?: boolean } = {}) {
  const REPO_ROOT = resolve(root);

  /** The private sister repo's src/ (may not exist — check HAS_PRIVATE / existsSync). */
  const PRIVATE_SRC = resolve(REPO_ROOT, '../realvirtual-WebViewer-Private~/src');

  /** True when the private sister repo is checked out next to this one. */
  const HAS_PRIVATE = fs.existsSync(PRIVATE_SRC);

  /**
   * What `@rv-ext` resolves to (plan-2329): the customer extension folder, or the typed stub
   * `src/ext-stubs/`. The SAME resolver as the Vite alias (`scripts/lib/rv-extensions-root.mjs`),
   * so the guards and the bundler agree on what the seam points at.
   */
  const EXT_ALIAS_TARGET = resolveExtensionsRoot({ viteRoot: REPO_ROOT, exists: path => {
    // Strict measurements have no sibling extension tree: skip only default discovery.
    // Explicit overrides and actual import edges always go through the injected interface.
    if (strict && !process.env.RV_EXTENSIONS_DIR?.trim() && path === resolve(REPO_ROOT, '../extensions')) return false;
    return fs.existsSync(path);
  } }).aliasTarget;

  /** True for the customer extension seam, `@rv-ext` itself or a path below it. */
  function isExtensionSpecifier(spec: string): boolean {
    return spec === '@rv-ext' || spec.startsWith('@rv-ext/');
  }

  /** Resolve one specifier against the file that wrote it; null for a package. */
  function resolveSpec(from: string, spec: string, { metric = 'pin' }: MetricOptions = {}): string | null {
    let base: string;
    if (spec.startsWith('.')) base = resolve(dirname(from), spec);
    else if (spec.startsWith('@rv-private/')) {
      base = resolve(
        HAS_PRIVATE ? PRIVATE_SRC : resolve(REPO_ROOT, 'src/private-stubs'),
        spec.slice('@rv-private/'.length),
      );
    } else if (spec.startsWith('@rv/')) base = resolve(REPO_ROOT, 'src', spec.slice(4));
    else if (isExtensionSpecifier(spec)) base = resolve(EXT_ALIAS_TARGET, spec.slice('@rv-ext/'.length));
    else return null; // a package
    const candidates = [base, `${base}.ts`, `${base}.tsx`, resolve(base, 'index.ts'), resolve(base, 'index.tsx')];
    if (metric === 'full') candidates.push(`${base}.mjs`, resolve(base, 'index.mjs'));
    for (const c of candidates) {
      if (fs.existsSync(c) && (metric === 'full' ? /\.(ts|tsx|mjs)$/ : /\.(ts|tsx)$/).test(c)) return c;
    }
    return null;
  }

  /** Static, value-level `import` / `export … from` specifiers of one source text. */
  function staticSpecifiers(src: string): string[] {
    const out: string[] = [];
    const re = /^\s*(import|export)\s+(?!type\b)([^'";]*?\bfrom\s*)?['"]([^'"]+)['"]/gm;
    for (let m; (m = re.exec(src)) !== null;) {
      // `import { type A, type B } from` is still type-only when EVERY name is a type.
      const clause = (m[2] ?? '').trim();
      const onlyBraces = /^\{([^}]*)\}\s*from$/.exec(clause);
      if (onlyBraces && onlyBraces[1].split(',').map((n) => n.trim()).filter(Boolean).every((n) => n.startsWith('type '))) {
        continue;
      }
      out.push(m[3]);
    }
    return out;
  }

  // One walker sees a fixed source tree. Different entries often share most of their imports.
  const imports = new Map<string, string[]>();
  const graphs = new Map<string, ReadonlySet<string>>();
  const paths = new Map<string, readonly string[]>();

  function directImports(file: string, metric: EagerMetric): string[] {
    const key = `${metric}:${file}`;
    const cached = imports.get(key);
    if (cached) return cached;
    let source: string;
    try { source = fs.readFileSync(file, 'utf8'); } catch (error) { if (strict) throw error; return []; }
    // Keep pin walks at their original regex-only cost; report inventories use eagerEdges.
    const targets = metric === 'pin'
      ? staticSpecifiers(source).map(spec => resolveSpec(file, spec, { metric }))
      : eagerEdges(file, { metric, source }).map(edge => edge.target);
    const resolved = targets.filter((target): target is string => target !== null);
    imports.set(key, resolved);
    return resolved;
  }

  /** Every file statically reachable from `entry` (absolute paths, `entry` included). */
  function eagerGraph(entry: string, { metric = 'pin' }: MetricOptions = {}): ReadonlySet<string> {
    const key = `${metric}:${entry}`;
    const cached = graphs.get(key);
    if (cached) return cached;
    const seen = new Set<string>();
    const stack = [entry];
    while (stack.length) {
      const f = stack.pop()!;
      if (seen.has(f)) continue;
      seen.add(f);
      for (const target of directImports(f, metric)) if (!seen.has(target)) stack.push(target);
    }
    graphs.set(key, seen);
    return seen;
  }

  /** Forward slashes, so a suffix test reads the same on Windows and Linux. */
  const norm = (p: string): string => p.replace(/\\/g, '/');

  /** {@link eagerGraph} as normalised strings — what a test actually compares. */
  function eagerGraphPaths(entry: string, { metric = 'pin' }: MetricOptions = {}): readonly string[] {
    const key = `${metric}:${entry}`;
    const cached = paths.get(key);
    if (cached) return cached;
    const normalized = [...eagerGraph(entry, { metric })].map(norm);
    paths.set(key, normalized);
    return normalized;
  }

  /**
   * Size of one file in bytes with CRLF counted as LF, independent of the checkout.
   *
   * `statSync().size` depends on `core.autocrlf`: a fresh worktree on Windows checks the
   * same commit out with CRLF and measured +2_234 B over the canonical LF tree (2026-11-04).
   * Done at Buffer level (drop the 0x0D of every 0x0D 0x0A), so UTF-8 multibyte sequences stay exact.
   */
  function lfBytes(file: string): number {
    const buf = fs.readFileSync(file);
    let n = buf.length;
    for (let i = buf.indexOf(0x0d); i !== -1; i = buf.indexOf(0x0d, i + 1)) {
      if (buf[i + 1] === 0x0a) n--;
    }
    return n;
  }

  // The byte guard runs two independent comment scans back to back. Keep only
  // their current tree, plus the few sources already parsed for glob discovery.
  let lastSource: { ast: ts.SourceFile; kind: ts.ScriptKind } | undefined;
  function parseCodeSource(file: string, text: string, kind: ts.ScriptKind): ts.SourceFile {
    const cached = globCallCache.get(file) ?? lastSource;
    if (cached?.ast.fileName === file && cached.ast.text === text && cached.kind === kind) return cached.ast;
    const ast = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, kind);
    lastSource = { ast, kind };
    return ast;
  }

  /** UTF-8 code bytes, LF-normalised, with every TypeScript/TSX or .mjs JavaScript comment removed (plan-2531). */
  function codeBytes(file: string): number {
    return Buffer.byteLength(codeText(file), 'utf8');
  }

  /** The exact comment-free, LF-normalised text measured by {@link codeBytes}. */
  function codeText(file: string): string {
    const text = fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n');
    const sf = parseCodeSource(file, text,
      file.endsWith('.tsx') ? ts.ScriptKind.TSX : file.endsWith('.mjs') ? ts.ScriptKind.JS : ts.ScriptKind.TS);
    const comments = new Map<number, ts.CommentRange>();
    const tokens: { pos: number; end: number }[] = [];
    function visit(node: ts.Node): void {
      // JSDoc parses @link names and types into nodes too; that entire subtree is
      // comment trivia, so its identifiers must never protect a comment from removal.
      if (node.kind === ts.SyntaxKind.JSDocComment) return;
      for (const pos of [node.pos, node.end]) {
        for (const range of ts.getLeadingCommentRanges(text, pos) ?? []) comments.set(range.pos, range);
        for (const range of ts.getTrailingCommentRanges(text, pos) ?? []) comments.set(range.pos, range);
      }
      // getChildren includes tokens, SyntaxLists and EOF: forEachChild alone misses trivia
      // in empty JSX expressions and comments immediately before the end of the file.
      if (node.kind <= ts.SyntaxKind.LastToken) {
        tokens.push({ pos: node.kind === ts.SyntaxKind.JsxText ? node.pos : node.getStart(sf), end: node.end });
      }
      for (const child of node.getChildren(sf)) visit(child);
    }
    visit(sf);
    tokens.sort((a, b) => a.pos - b.pos);
    const chunks: string[] = [];
    let offset = 0;
    let tokenIndex = 0;
    for (const range of [...comments.values()].sort((a, b) => a.pos - b.pos)) {
      while (tokenIndex < tokens.length && tokens[tokenIndex].end <= range.pos) tokenIndex++;
      // Comment-range APIs have no JSX context. Reject apparent comments overlapping a
      // parsed token, preserving JSX text, strings, regexes and template literal text.
      if (tokenIndex < tokens.length && tokens[tokenIndex].pos < range.end) continue;
      chunks.push(text.slice(offset, range.pos));
      offset = range.end;
    }
    chunks.push(text.slice(offset));
    return chunks.join('');
  }

  /** Fixed headroom above a measurement; growth inside it needs no re-pin. */
  function reservedBudget(measuredBytes: number, reserveBytes: number): number {
    return measuredBytes + reserveBytes;
  }

  /** Equality is already red, matching the existing absolute budget guards. */
  function isOverBudget(bytes: number, pin: { budgetBytes: number }): boolean {
    return bytes >= pin.budgetBytes;
  }

  /** The dynamic `import('…')` specifiers written in one source text. */
  function dynamicSpecifiers(src: string): string[] {
    const out: string[] = [];
    const re = /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g;
    for (let m; (m = re.exec(src)) !== null;) out.push(m[1]);
    return out;
  }

  /** Unwrap the actual behaviors.ts callee as well as plain import.meta.glob. */
  function unwrap(expression: ts.Expression): ts.Expression {
    while (ts.isParenthesizedExpression(expression) || ts.isAsExpression(expression)
      || ts.isTypeAssertionExpression(expression) || ts.isNonNullExpression(expression)
      || ts.isSatisfiesExpression(expression)) expression = expression.expression;
    return expression;
  }

  const globCallCache = new Map<string, { source: string; ast: ts.SourceFile; kind: ts.ScriptKind; calls: ReturnType<typeof globCalls> }>();

  function globCalls(file: string, src: string): { spec: string; patterns: string[] | null; eager: boolean }[] {
    if (!src.includes('import.meta') || !src.includes('glob')) return [];
    const cached = globCallCache.get(file);
    if (cached?.source === src) return cached.calls;
    const kind = file.endsWith('.mjs') ? ts.ScriptKind.JS : file.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
    const ast = parseCodeSource(file, src.replace(/\r\n/g, '\n'), kind);
    const calls: ReturnType<typeof globCalls> = [];
    const visit = (node: ts.Node): void => {
      if (ts.isCallExpression(node)) {
        const callee = unwrap(node.expression);
        if (ts.isPropertyAccessExpression(callee) && callee.name.text === 'glob') {
          const receiver = unwrap(callee.expression);
          if (ts.isMetaProperty(receiver) && receiver.keywordToken === ts.SyntaxKind.ImportKeyword) {
            const argument = node.arguments[0];
            const values = argument && ts.isArrayLiteralExpression(argument) ? [...argument.elements] : argument ? [argument] : [];
            const patterns = values.length && values.every(ts.isStringLiteralLike)
              ? values.map(value => (value as ts.StringLiteralLike).text) : null;
            const options = node.arguments[1] && unwrap(node.arguments[1]);
            // A spread or a later assignment can override an earlier eager property.
            let eager = false;
            if (options && ts.isObjectLiteralExpression(options)) {
              for (const property of options.properties) {
                if (ts.isSpreadAssignment(property)) eager = false;
                else if (property.name && (ts.isIdentifier(property.name) || ts.isStringLiteralLike(property.name))
                  && property.name.text === 'eager') {
                  eager = ts.isPropertyAssignment(property) && unwrap(property.initializer).kind === ts.SyntaxKind.TrueKeyword;
                }
              }
            }
            calls.push({ spec: patterns?.join(', ') ?? argument?.getText(ast) ?? '', patterns, eager });
          }
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(ast);
    globCallCache.set(file, { source: src, ast, kind, calls });
    return calls;
  }

  function globRegExp(pattern: string): RegExp {
    let source = '^';
    for (let index = 0; index < pattern.length; index++) {
      const character = pattern[index];
      if (character === '*' && pattern[index + 1] === '*') {
        index++;
        if (pattern[index + 1] === '/') { source += '(?:.*/)?'; index++; }
        else source += '.*';
      } else if (character === '*') source += '[^/]*';
      else if (character === '?') source += '[^/]';
      else source += character.replace(/[\\^$+?.()|{}\[\]]/g, '\\$&');
    }
    return new RegExp(source + '$');
  }

  function globFiles(file: string, patterns: string[]): string[] {
    const selected = new Set<string>();
    const excluded: RegExp[] = [];
    for (const literal of patterns) {
      const negative = literal.startsWith('!');
      const pattern = negative ? literal.slice(1) : literal;
      if (!pattern.startsWith('.') && !pattern.startsWith('/')) {
        throw new Error('Only relative or root-relative eager glob patterns are supported');
      }
      const absolute = norm(pattern.startsWith('/') ? resolve(REPO_ROOT, pattern.slice(1)) : resolve(dirname(file), pattern));
      const matcher = globRegExp(absolute);
      if (negative) { excluded.push(matcher); continue; }
      const wildcard = absolute.search(/[*?]/);
      const directory = wildcard < 0 ? dirname(absolute) : absolute.slice(0, absolute.lastIndexOf('/', wildcard));
      const walk = (dir: string): void => {
        for (const item of fs.inventory(resolve(dir)).sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0)) {
          const path = resolve(dir, item.name);
          if (item.directory) walk(path);
          else if (matcher.test(norm(path)) && /\.(ts|tsx|mjs)$/.test(path)) selected.add(path);
        }
      };
      walk(directory);
    }
    return [...selected].filter(path => !excluded.some(pattern => pattern.test(norm(path)))).sort();
  }

  /** One edge inventory drives both the walker and report, including excluded boundaries. */
  function eagerEdges(file: string, { metric = 'pin', source }: MetricOptions & { source?: string } = {}):
    { spec: string; target: string | null; kind: 'static' | 'mjs' | 'glob' | 'dynamic' }[] {
    const src = source ?? fs.readFileSync(file, 'utf8');
    const edges: ReturnType<typeof eagerEdges> = staticSpecifiers(src).map(spec => ({
      spec, target: resolveSpec(file, spec, { metric }),
      kind: /\.mjs$/.test(spec) && (spec.startsWith('.') || spec.startsWith('@rv/')
        || spec.startsWith('@rv-private/') || isExtensionSpecifier(spec)) ? 'mjs' : 'static',
    }));
    // Glob syntax is supplementary inventory for pin; only full resolves its targets.
    for (const call of globCalls(file, src)) {
      if (metric === 'full' && call.eager && call.patterns) {
        for (const target of globFiles(file, call.patterns)) edges.push({ spec: call.spec, target, kind: 'glob' });
      } else edges.push({ spec: call.spec, target: null, kind: 'glob' });
    }
    for (const spec of dynamicSpecifiers(src)) edges.push({ spec, target: null, kind: 'dynamic' });
    return edges;
  }

  return { REPO_ROOT, PRIVATE_SRC, HAS_PRIVATE, EXT_ALIAS_TARGET, fs, resolveSpec, staticSpecifiers,
    eagerGraph, eagerGraphPaths, eagerEdges, norm, lfBytes, parseCodeSource, codeBytes, codeText, reservedBudget, isOverBudget,
    dynamicSpecifiers, isExtensionSpecifier };
}

// The ordinary test imports retain their existing API; injected callers use createEagerWalker.
export const { PRIVATE_SRC, HAS_PRIVATE, EXT_ALIAS_TARGET, resolveSpec, staticSpecifiers,
  eagerGraph, eagerGraphPaths, eagerEdges, norm, lfBytes, parseCodeSource, codeBytes, codeText, reservedBudget, isOverBudget,
  dynamicSpecifiers, isExtensionSpecifier } = createEagerWalker();
