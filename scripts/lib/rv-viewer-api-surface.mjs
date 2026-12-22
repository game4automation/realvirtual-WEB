// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * rv-viewer-api-surface.mjs — the public surface of `src/core/rv-viewer.ts`, from the type checker.
 *
 * plan-2364 moves the implementation of `RVViewer` into internal controllers while the class
 * keeps every public member with the same signature. "The same" is decided here: every export of
 * the module and every non-private member of `RVViewer` (instance and static side) with the type
 * the CHECKER resolves for it, so inferred types and accessors are covered and a member that
 * silently becomes `any` shows up.
 *
 * Shared by `tests/rv-viewer-api-surface.node.test.ts` and `scripts/rv-viewer-api-surface.mjs`
 * (which writes the fixture). It builds one TypeScript program for the viewer module with the
 * repo's own tsconfig; `@rv-private` and `@rv-ext` are pinned to their stubs, so the surface is
 * the same with and without the private tree.
 *
 * plan-2673 generalises the reader: `openSurfaceProgram(root, modules)` builds the program for any
 * list of root modules and `surfaceTools(program, sf)` gives the member/export formatters, so the
 * seam surface (`scripts/lib/seam-surface.mjs`) is read exactly the same way. The viewer surface
 * itself is unchanged (its fixture stays byte-identical).
 */

import { createRequire } from 'node:module';
import { resolve } from 'node:path';

export const VIEWER_MODULE = 'src/core/rv-viewer.ts';

/**
 * One TypeScript program over `modules` (repo-relative) plus the project's ambient declarations,
 * with the repo tsconfig and `@rv-private` / `@rv-ext` pinned to their stubs.
 * `tsRoot` is where `typescript` is resolved from (default `root`; synthetic test trees use the repo).
 * Returns `{ ts, program, checker, sourceFile(rel) }`.
 */
export function openSurfaceProgram(root, modules, { tsRoot = root } = {}) {
  const ts = createRequire(resolve(tsRoot, 'package.json'))('typescript');
  const configPath = resolve(root, 'tsconfig.json');
  const read = ts.readConfigFile(configPath, ts.sys.readFile);
  if (read.error) throw new Error(ts.flattenDiagnosticMessageText(read.error.messageText, '\n'));
  const parsed = ts.parseJsonConfigFileContent(read.config, ts.sys, root);
  const options = {
    ...parsed.options,
    noEmit: true,
    skipLibCheck: true,
    paths: {
      ...parsed.options.paths,
      '@rv-private/*': ['src/private-stubs/*'],
      '@rv-ext': ['src/ext-stubs/index.ts'],
      '@rv-ext/*': ['src/ext-stubs/*'],
    },
  };
  const files = modules.map((m) => resolve(root, m));
  // The project's ambient declarations (src/**/*.d.ts) are roots too: without them a type that
  // only an ambient file declares resolves to any and its shape drops out of the surface.
  const ambient = ts.sys.readDirectory(resolve(root, 'src'), ['.d.ts'], ['**/node_modules/**']);
  const program = ts.createProgram([...files, ...ambient], options);
  const checker = program.getTypeChecker();
  const sourceFile = (rel) => {
    const sf = program.getSourceFile(resolve(root, rel));
    if (!sf) throw new Error(`cannot load ${rel}`);
    return sf;
  };
  return { ts, program, checker, sourceFile };
}

/**
 * The formatters every surface uses, bound to one source file `sf` (the enclosing scope of
 * `typeToString`): `show(type)`, `typeOf(symbol)`, `hidden(symbol)`, `member(symbol)`,
 * `members(type)`, `exported(symbol)` and the format `FLAGS`.
 */
export function surfaceTools({ ts, checker }, sf) {
  const FLAGS = ts.TypeFormatFlags.NoTruncation | ts.TypeFormatFlags.UseFullyQualifiedType
    | ts.TypeFormatFlags.WriteArrowStyleSignature | ts.TypeFormatFlags.UseAliasDefinedOutsideCurrentScope;
  const show = (type) => checker.typeToString(type, sf, FLAGS).replace(/\s+/g, ' ')
    // Absolute checkout paths inside import("…") must not reach the fixture.
    .replace(/import\("[^"]*?[\\/](src|node_modules)[\\/]/g, 'import("$1/').replace(/\\\\/g, '/');
  const typeOf = (symbol) => show(checker.getTypeOfSymbolAtLocation(symbol, sf));
  const modifiersOf = (decl) => (decl ? ts.getCombinedModifierFlags(decl) : 0);
  const hidden = (symbol) => (symbol.declarations ?? []).some((d) =>
    (modifiersOf(d) & (ts.ModifierFlags.Private | ts.ModifierFlags.Protected)) !== 0
    || (ts.isPropertyDeclaration(d) || ts.isMethodDeclaration(d) || ts.isAccessor(d)) && ts.isPrivateIdentifier(d.name));

  /** One member as `name[?]: type`, prefixed with what kind of member it is. */
  const member = (symbol) => {
    const decls = symbol.declarations ?? [];
    const getter = decls.some(ts.isGetAccessorDeclaration);
    const setter = decls.some(ts.isSetAccessorDeclaration);
    const method = decls.some((d) => ts.isMethodDeclaration(d) || ts.isMethodSignature(d));
    const readonly = decls.some((d) => (modifiersOf(d) & ts.ModifierFlags.Readonly) !== 0);
    const optional = (symbol.flags & ts.SymbolFlags.Optional) !== 0;
    const kind = method ? 'method' : getter && setter ? 'accessor' : getter ? 'getter' : setter ? 'setter'
      : readonly ? 'readonly' : 'property';
    return `${kind} ${symbol.name}${optional ? '?' : ''}: ${typeOf(symbol)}`;
  };
  const members = (type) => checker.getPropertiesOfType(type).filter((s) => !hidden(s)).map(member).sort();

  /** One module export: values by their type, types by their shape. */
  const exported = (symbol) => {
    const target = symbol.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol;
    const f = target.flags;
    if (f & ts.SymbolFlags.Class) return `class ${symbol.name}`;
    if (f & ts.SymbolFlags.Interface) {
      const shape = members(checker.getDeclaredTypeOfSymbol(target)).join('; ');
      return `interface ${symbol.name} { ${shape} }`;
    }
    if (f & ts.SymbolFlags.TypeAlias) {
      const declared = checker.getDeclaredTypeOfSymbol(target);
      const text = checker.typeToString(declared, sf, FLAGS | ts.TypeFormatFlags.InTypeAlias).replace(/\s+/g, ' ');
      const props = declared.isUnion() || declared.isIntersection() ? '' : members(declared).join('; ');
      return `type ${symbol.name} = ${text}${props && text === symbol.name ? ` { ${props} }` : ''}`;
    }
    if (f & ts.SymbolFlags.Function) return `function ${symbol.name}: ${typeOf(target)}`;
    if (f & ts.SymbolFlags.Variable) return `const ${symbol.name}: ${typeOf(target)}`;
    if (f & ts.SymbolFlags.Enum) return `enum ${symbol.name} { ${members(checker.getTypeOfSymbolAtLocation(target, sf)).join('; ')} }`;
    return `export ${symbol.name}: ${typeOf(target)}`;
  };
  return { FLAGS, show, typeOf, modifiersOf, hidden, member, members, exported };
}

/** The surface as plain data: `{ exports: string[], instance: string[], static: string[] }`. */
export function readViewerApiSurface(root) {
  const opened = openSurfaceProgram(root, [VIEWER_MODULE]);
  const { ts, checker } = opened;
  const sf = opened.sourceFile(VIEWER_MODULE);
  const moduleSymbol = checker.getSymbolAtLocation(sf);
  if (!moduleSymbol) throw new Error(`${VIEWER_MODULE} is not a module`);
  const { modifiersOf, hidden, member, members, exported } = surfaceTools(opened, sf);

  const exportsOfModule = checker.getExportsOfModule(moduleSymbol);
  const viewer = exportsOfModule.find((s) => s.name === 'RVViewer');
  if (!viewer) throw new Error('RVViewer is not exported');
  const staticType = checker.getTypeOfSymbolAtLocation(viewer, sf);
  const ctor = (viewer.declarations ?? []).flatMap((d) => (ts.isClassDeclaration(d) ? d.members.filter(ts.isConstructorDeclaration) : []))[0];
  const ctorVisibility = !ctor ? 'public' : (modifiersOf(ctor) & ts.ModifierFlags.Private) ? 'private'
    : (modifiersOf(ctor) & ts.ModifierFlags.Protected) ? 'protected' : 'public';

  const surface = {
    exports: exportsOfModule.map(exported).sort(),
    instance: members(checker.getDeclaredTypeOfSymbol(viewer)),
    static: [
      `constructor: ${ctorVisibility}`,
      ...checker.getPropertiesOfType(staticType).filter((s) => s.name !== 'prototype' && !hidden(s)).map(member).sort(),
    ],
  };
  // A surface full of `any` means the program could not resolve its imports (no node_modules).
  const anyCount = surface.instance.filter((m) => /: any$/.test(m)).length;
  // Every entry that ends in a bare any, exports and static side included: each one is either
  // declared that way in the source or an unresolved type, and must be looked at once.
  const anyEntries = [...surface.exports, ...surface.instance, ...surface.static].filter((m) => /: any$/.test(m));
  return { surface, anyCount, anyEntries, typescript: ts.version };
}
