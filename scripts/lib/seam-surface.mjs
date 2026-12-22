// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * seam-surface.mjs — the versioned plugin surface and the seam inventory (plan-2673, plan-2598 2.4a).
 *
 * Three things live here, shared by `scripts/seam-surface.mjs` (CLI) and
 * `tests/seam-surface.node.test.ts` (guard):
 *
 * 1. `readSeamSurface(root)` — the surface plugins dock onto, read from the TypeScript CHECKER
 *    exactly like the RVViewer surface (`rv-viewer-api-surface.mjs`): every member of
 *    `PluginContext` (inherited ones and the module augmentation of
 *    `src/core/multiuser/rv-mu-plugin-context.ts`, which is a program root for that reason), the
 *    members of `UIPluginRegistry` and the registration methods of the listed seams
 *    (`FeatureLoader.define`, `CommandRegistry.register`). Named argument, return and capability
 *    types of those methods, and the facade/capability types of the context, are resolved with
 *    their fields to depth 2 (cycles cut), so a field change inside a named type is a diff.
 *    Only interfaces and type aliases declared in `src/` are resolved; classes (implementation,
 *    e.g. `SignalStore`), library types and `RVViewer` (pinned by its own fixture) stay names.
 * 2. `scanRegistrationPoints(root)` — every registration point in `src/` (WEB, and the private
 *    sibling when present): exported `register[A-Z]*` functions, `register*` / `add[A-Z]*` methods
 *    of classes and object literals named `*Registry` / `*Store`, and the registry column of the
 *    "Other surfaces" table of `contract-ui-surfaces.md` (private, when present). Every hit must be
 *    classified in the fixture: `seams[]`, `legacySeams[]` or `notSeams[]` (plan-2673 D12).
 * 3. The journal and monotonic rules (`checkFixture`, `compareWithBase`, `writeRefusal`): a changed
 *    surface needs a higher `version` with an appended `versions[]` entry; `versions[]` only
 *    grows, `knownGaps[]` and `legacySeams[]` only shrink, `seams[]` only grows (a removal names
 *    the seam in a new journal entry). The merge base is read like `core-plugin-boundary.mjs`
 *    (`fileAtReference`): absent = first landing (empty base), no `.git` = only the historical
 *    comparison is skipped with a note, any other git failure = fail closed.
 *
 * Only `surface`, `typescript` and `anyEntries` are generated; `version`, `versions[]`,
 * `seams[]`, `knownGaps[]`, `legacySeams[]` and `notSeams[]` are kept by people and plans.
 * Nothing here is imported by `src/` (0 B at runtime, plan-2673 D3).
 */

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { fileAtReference } from './git-reference-state.mjs';
import { openSurfaceProgram, surfaceTools } from './rv-viewer-api-surface.mjs';

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
export const FIXTURE_REL = 'tests/fixtures/seam-surface.json';
export const WRITE_HINT = 'node scripts/seam-surface.mjs --write';
export const CONTRACT_TEST_GLOB = /^seam-contract-.+\.node\.test\.ts$/;
export const MULTIUSER_AUGMENTATION = 'src/core/multiuser/rv-mu-plugin-context.ts';

/**
 * The surface targets. `members` limits a class to its registration methods; without it every
 * public member counts. `expand` names the members whose named types are resolved with fields.
 */
export const SEAM_TARGETS = [
  { name: 'AppProfile', module: 'src/core/rv-app-profile.ts', symbol: 'AppProfile' },
  { name: 'applyAppProfile', module: 'src/core/rv-app-profile.ts', symbol: 'applyAppProfile' },
  { name: 'ModelPluginModule', module: 'src/core/rv-model-plugin-manager.ts', symbol: 'ModelPluginModule' },
  { name: 'TooltipContentRegistry', module: 'src/core/hmi/tooltip/tooltip-registry.ts', symbol: 'TooltipContentRegistry', members: ['registerNodeClaim'] },
  { name: 'PointEditKindRegistry', module: 'src/core/engine/rv-robot-point-kinds.ts', symbol: 'PointEditKindRegistry' },
  { name: 'PluginContext', module: 'src/core/rv-plugin-context.ts', symbol: 'PluginContext' },
  { name: 'UIPluginRegistry', module: 'src/core/rv-ui-registry.ts', symbol: 'UIPluginRegistry' },
  { name: 'FeatureLoader', module: 'src/core/rv-feature-loader.ts', symbol: 'FeatureLoader', members: ['define'] },
  { name: 'CommandRegistry', module: 'src/core/hmi/rv-command-registry.ts', symbol: 'CommandRegistry', members: ['register'] },
  // plan-2665 P3 seam inspector-component-groups (registration functions; their named spec types expand to depth 2).
  { name: 'registerInspectorComponentGroup', module: 'src/core/hmi/rv-inspector-component-group-registry.ts', symbol: 'registerInspectorComponentGroup' },
  { name: 'registerInspectorComponentGroupMember', module: 'src/core/hmi/rv-inspector-component-group-registry.ts', symbol: 'registerInspectorComponentGroupMember' },
  // plan-2700 P1 seam dev-menu-sections (registration function; DevMenuSection/DevMenuSectionOwner expand).
  { name: 'registerDevMenuSection', module: 'src/core/hmi/dev-menu-sections.ts', symbol: 'registerDevMenuSection' },
  { name: 'registerHierarchySection', module: 'src/core/hmi/hierarchy-sections.ts', symbol: 'registerHierarchySection' },
];

/** Members whose named types are expanded: registration methods and facade/capability members. */
const EXPAND_MEMBER = /^(register\w*|define|unregister|setProvider|install\w*)$/;
const EXPAND_TYPE_NAME = /(Facade|Capability|Capabilities)$/;
/** Never expanded: pinned elsewhere (RVViewer by rv-viewer-api-surface.json) or the event map. */
const NEVER_EXPAND = new Set(['RVViewer', 'EventEmitter', 'ViewerEvents']);
export const EXPAND_DEPTH = 2;

const norm = (p) => p.replace(/\\/g, '/');

// ---------------------------------------------------------------------------------------------
// 1. The surface
// ---------------------------------------------------------------------------------------------

/**
 * Reads the seam surface. `options.modules` / `options.targets` replace the defaults (the
 * synthetic tests use their own sources). Returns `{ surface, anyEntries, typescript }` with
 * `surface = { members: { <target>: string[] }, types: { <Name>: string[] } }`.
 */
export function readSeamSurface(root = ROOT, { targets = SEAM_TARGETS, extraRoots = [MULTIUSER_AUGMENTATION], tsRoot = ROOT } = {}) {
  const modules = [...new Set([...targets.map((t) => t.module), ...extraRoots])];
  const opened = openSurfaceProgram(root, modules, { tsRoot });
  const { ts, checker } = opened;
  const srcDir = norm(resolve(root, 'src')) + '/';
  const inProject = (symbol) => (symbol?.declarations ?? []).some((d) => {
    const file = norm(d.getSourceFile().fileName);
    return file.startsWith(srcDir) && !file.includes('/node_modules/');
  });
  const named = (symbol) => !!symbol && inProject(symbol) && !NEVER_EXPAND.has(symbol.name)
    && (symbol.flags & (ts.SymbolFlags.Interface | ts.SymbolFlags.TypeAlias)) !== 0
    // A class is implementation, not contract: it appears by name in the member text only.
    && (symbol.flags & ts.SymbolFlags.Class) === 0;

  // The checker flattens unions, losing references such as Kind in Kind | "community".
  // Read only declaration type nodes, never implementation bodies, at the same expansion depth.
  const namedInNode = (node, out) => {
    if (!node) return;
    if (ts.isTypeReferenceNode(node)) {
      let symbol = checker.getSymbolAtLocation(node.typeName);
      if (symbol?.flags & ts.SymbolFlags.Alias) symbol = checker.getAliasedSymbol(symbol);
      if (named(symbol)) out.add(symbol);
    }
    ts.forEachChild(node, (child) => namedInNode(child, out));
  };
  const namedInDeclaration = (decl, out) => {
    namedInNode(decl?.type, out);
    for (const p of decl?.parameters ?? []) namedInNode(p.type, out);
    for (const p of decl?.typeParameters ?? []) {
      namedInNode(p.constraint, out);
      namedInNode(p.default, out);
    }
  };

  /** The named project types a type mentions (aliases, interfaces, classes), structure walked. */
  const namedIn = (type, out, seen = new Set()) => {
    if (!type || seen.has(type)) return;
    seen.add(type);
    const alias = type.aliasSymbol;
    if (alias && named(alias)) {
      out.add(alias);
      for (const a of type.aliasTypeArguments ?? []) namedIn(a, out, seen);
      return;
    }
    if (type.isUnion?.() || type.isIntersection?.()) {
      for (const t of type.types) namedIn(t, out, seen);
      return;
    }
    if (!(type.flags & ts.TypeFlags.Object)) return;
    const symbol = type.getSymbol?.();
    const isRef = (type.objectFlags & ts.ObjectFlags.Reference) !== 0;
    const args = isRef ? checker.getTypeArguments(type) : [];
    for (const a of args) namedIn(a, out, seen);
    if (symbol && (symbol.flags & (ts.SymbolFlags.Interface | ts.SymbolFlags.Class)) !== 0) {
      if (named(symbol)) out.add(symbol);
      return;
    }
    for (const sig of [...type.getCallSignatures(), ...type.getConstructSignatures()]) {
      for (const p of sig.getParameters()) namedIn(checker.getTypeOfSymbol(p), out, seen);
      namedIn(sig.getReturnType(), out, seen);
    }
    // Anonymous object types: their properties belong to the same level.
    if (symbol && (symbol.flags & (ts.SymbolFlags.TypeLiteral | ts.SymbolFlags.ObjectLiteral)) !== 0) {
      for (const p of checker.getPropertiesOfType(type)) namedIn(checker.getTypeOfSymbol(p), out, seen);
      for (const info of checker.getIndexInfosOfType(type)) {
        namedIn(info.keyType, out, seen);
        namedIn(info.type, out, seen);
      }
    }
  };

  const namedInSignatures = (type, out) => {
    for (const sig of [...type.getCallSignatures(), ...type.getConstructSignatures()]) {
      for (const p of sig.getParameters()) namedIn(checker.getTypeOfSymbol(p), out);
      namedIn(sig.getReturnType(), out);
      namedInDeclaration(sig.getDeclaration(), out);
    }
    for (const info of checker.getIndexInfosOfType(type)) {
      namedIn(info.keyType, out);
      namedIn(info.type, out);
      namedInDeclaration(info.declaration, out);
    }
  };
  const signatureEntries = (type, sf, tools) => {
    // Primitive aliases have library-provided string indexers; those are not project contracts.
    if (!(type.flags & ts.TypeFlags.Object) && !type.isIntersection?.()) return [];
    const show = (sig, kind) => checker.signatureToString(sig, sf, tools.FLAGS, kind).replace(/\s+/g, ' ')
      .replace(/import\("[^"]*?[\\/](src|node_modules)[\\/]/g, 'import("$1/').replace(/\\\\/g, '/');
    return [
      ...type.getCallSignatures().map((sig) => `call: ${show(sig, ts.SignatureKind.Call)}`),
      ...type.getConstructSignatures().map((sig) => `construct: ${show(sig, ts.SignatureKind.Construct)}`),
      ...checker.getIndexInfosOfType(type).map((info) => {
        const key = info.declaration?.parameters[0]?.name.getText() ?? 'key';
        return `index: ${info.isReadonly ? 'readonly ' : ''}[${key}: ${tools.show(info.keyType)}]: ${tools.show(info.type)}`;
      }),
    ].sort();
  };

  const members = {};
  const anyEntries = [];
  /** Named types to expand: symbol -> depth at which it was found (1 = root). */
  const queue = new Map();
  const enqueue = (set, depth) => {
    for (const s of set) if (!queue.has(s) || queue.get(s) > depth) queue.set(s, depth);
  };

  for (const target of targets) {
    const sf = opened.sourceFile(target.module);
    const tools = surfaceTools(opened, sf);
    const moduleSymbol = checker.getSymbolAtLocation(sf);
    const symbol = moduleSymbol && checker.getExportsOfModule(moduleSymbol).find((s) => s.name === target.symbol);
    if (!symbol) throw new Error(`${target.symbol} is not exported by ${target.module}`);
    const resolved = symbol.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol;
    // A function target (plan-2665 P3) has no declared type; its value type carries the call signature.
    const type = resolved.flags & ts.SymbolFlags.Function ? checker.getTypeOfSymbol(resolved) : checker.getDeclaredTypeOfSymbol(resolved);
    const props = checker.getPropertiesOfType(type).filter((s) => !tools.hidden(s))
      .filter((s) => !target.members || target.members.includes(s.name));
    if (target.members) {
      const missing = target.members.filter((m) => !props.some((p) => p.name === m));
      if (missing.length) throw new Error(`${target.name}: no member ${missing.join(', ')}`);
    }
    members[target.name] = [...props.map(tools.member), ...(!target.members ? signatureEntries(type, sf, tools) : [])].sort();
    for (const p of props) {
      const found = new Set();
      namedIn(checker.getTypeOfSymbolAtLocation(p, sf), found);
      for (const decl of p.declarations ?? []) namedInDeclaration(decl, found);
      const expand = EXPAND_MEMBER.test(p.name) || target.members
        ? found
        : new Set([...found].filter((s) => EXPAND_TYPE_NAME.test(s.name)));
      enqueue(expand, 1);
    }
    if (!target.members) {
      const found = new Set();
      namedInSignatures(type, found);
      enqueue(found, 1);
    }
  }

  const types = {};
  const keyOf = new Map();
  const done = new Set();
  // Breadth first, so a type reached at depth 1 is never cut at depth 2 by a longer path.
  for (let depth = 1; depth <= EXPAND_DEPTH; depth++) {
    const level = [...queue].filter(([s, d]) => d === depth && !done.has(s)).map(([s]) => s);
    for (const symbol of level) {
      done.add(symbol);
      const decl = symbol.declarations[0];
      const sf = decl.getSourceFile();
      const tools = surfaceTools(opened, sf);
      const declared = checker.getDeclaredTypeOfSymbol(symbol);
      const entries = [];
      if (symbol.flags & ts.SymbolFlags.TypeAlias) {
        const text = checker.typeToString(declared, sf, tools.FLAGS | ts.TypeFormatFlags.InTypeAlias).replace(/\s+/g, ' ')
          .replace(/import\("[^"]*?[\\/](src|node_modules)[\\/]/g, 'import("$1/').replace(/\\\\/g, '/');
        entries.push(`= ${text}`);
      }
      const isObject = !(declared.isUnion?.() || declared.isIntersection?.()) && (declared.flags & ts.TypeFlags.Object);
      const props = isObject || (symbol.flags & (ts.SymbolFlags.Interface | ts.SymbolFlags.Class))
        ? checker.getPropertiesOfType(declared).filter((s) => !tools.hidden(s)) : [];
      entries.push(...[...props.map(tools.member), ...signatureEntries(declared, sf, tools)].sort());
      let key = symbol.name;
      if (types[key] && keyOf.get(key) !== symbol) key = `${symbol.name}@${norm(relative(root, sf.fileName))}`;
      keyOf.set(key, symbol);
      types[key] = entries;
      if (depth < EXPAND_DEPTH) {
        const found = new Set();
        for (const p of props) {
          namedIn(checker.getTypeOfSymbolAtLocation(p, sf), found);
          for (const decl of p.declarations ?? []) namedInDeclaration(decl, found);
        }
        namedInSignatures(declared, found);
        if (symbol.flags & ts.SymbolFlags.TypeAlias) {
          namedIn(declared, found);
          for (const d of symbol.declarations) namedInDeclaration(d, found);
        }
        found.delete(symbol);
        enqueue(found, depth + 1);
      }
    }
  }
  // A unique symbol prints as __@name@<checker id>; the id shifts with any unrelated code change
  // (06.12.: @12623 -> @12628 after an unrelated landing), so it never reaches the fixture.
  const stable = (line) => line.replace(/__@([A-Za-z_$][\w$]*)@\d+/g, '[unique $1]');
  for (const k of Object.keys(members)) members[k] = members[k].map(stable).sort();
  for (const k of Object.keys(types)) types[k] = types[k].map(stable).sort();
  const sortedTypes = Object.fromEntries(Object.keys(types).sort().map((k) => [k, types[k]]));
  for (const [k, list] of [...Object.entries(members), ...Object.entries(sortedTypes)]) {
    for (const m of list) if (/: any$/.test(m)) anyEntries.push(`${k}: ${m}`);
  }
  return { surface: { members, types: sortedTypes }, anyEntries, typescript: ts.version };
}

// ---------------------------------------------------------------------------------------------
// 2. The registration-point scanner (D12)
// ---------------------------------------------------------------------------------------------

/** Private sibling roots, in the order vitest.node.config.ts resolves them. */
export function privateRoot(root = ROOT) {
  return [resolve(root, '../realvirtual-WebViewer-Private~'), resolve(root, '../realvirtual-web-pro')]
    .find((p) => existsSync(resolve(p, 'src'))) ?? null;
}

/** Stub trees mirror the private / extension API; the real points are scanned where they live. */
const SKIP_DIRS = new Set(['node_modules', 'private-stubs', 'ext-stubs']);

function listSources(dir) {
  const out = [];
  const walk = (d) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      if (e.isDirectory()) { if (!SKIP_DIRS.has(e.name)) walk(join(d, e.name)); continue; }
      if (/\.(ts|tsx)$/.test(e.name) && !/\.d\.ts$/.test(e.name) && !/\.test\.tsx?$/.test(e.name)) out.push(join(d, e.name));
    }
  };
  if (existsSync(dir)) walk(dir);
  return out.sort();
}

const REGISTER_FN = /^register[A-Z]\w*$/;
const REGISTRY_NAME = /(Registry|Store)$/;
const REGISTRY_METHOD = /^(register([A-Z]\w*)?|add[A-Z]\w*)$/;

/** Hits of one source text: `fn:<rel>#name` and `method:<rel>#Owner.name`. */
export function scanSource(text, rel, ts = createRequire(resolve(ROOT, 'package.json'))('typescript')) {
  const sf = ts.createSourceFile(rel, text, ts.ScriptTarget.Latest, false, rel.endsWith('x') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const hits = [];
  const exported = (node) => !!ts.getModifiers?.(node)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword);
  const hiddenMember = (m) => !!ts.getModifiers?.(m)?.some((x) => x.kind === ts.SyntaxKind.PrivateKeyword || x.kind === ts.SyntaxKind.ProtectedKeyword)
    || (m.name && ts.isPrivateIdentifier(m.name));
  const nameOf = (n) => (n && (ts.isIdentifier(n) || ts.isStringLiteral(n)) ? n.text : null);
  const bindings = new Map();
  const exports = new Map();
  const addExport = (local, name) => exports.set(local, [...(exports.get(local) ?? []), name]);
  for (const st of sf.statements) {
    if (ts.isFunctionDeclaration(st) && st.name) {
      bindings.set(st.name.text, st);
      if (exported(st)) addExport(st.name.text, st.name.text);
    }
    if (ts.isVariableStatement(st)) for (const d of st.declarationList.declarations) {
      const name = nameOf(d.name);
      if (name && d.initializer) bindings.set(name, d.initializer);
      if (name && exported(st)) addExport(name, name);
    }
    if (ts.isExportDeclaration(st) && !st.isTypeOnly && !st.moduleSpecifier && st.exportClause && ts.isNamedExports(st.exportClause)) {
      for (const e of st.exportClause.elements) if (!e.isTypeOnly) addExport((e.propertyName ?? e.name).text, e.name.text);
    }
  }
  const unwrap = (node) => {
    while (node && (ts.isAsExpression(node) || ts.isSatisfiesExpression?.(node) || ts.isParenthesizedExpression(node))) node = node.expression;
    return node;
  };
  const callable = (node, seen = new Set()) => {
    node = unwrap(node);
    if (!node || seen.has(node)) return false;
    seen.add(node);
    if (ts.isFunctionDeclaration(node) || ts.isArrowFunction(node) || ts.isFunctionExpression(node)) return true;
    return ts.isIdentifier(node) && callable(bindings.get(node.text), seen);
  };
  for (const [local, names] of exports) if (callable(bindings.get(local))) {
    for (const name of names) if (REGISTER_FN.test(name)) hits.push(`fn:${rel}#${name}`);
  }
  const methodsOf = (owner, list) => {
    for (const m of list) {
      if (hiddenMember(m)) continue;
      const isFn = ts.isMethodDeclaration(m) || ts.isMethodSignature?.(m)
        || ((ts.isPropertyDeclaration(m) || ts.isPropertyAssignment(m)) && callable(m.initializer))
        || (ts.isShorthandPropertyAssignment(m) && callable(bindings.get(m.name.text)));
      const name = nameOf(m.name);
      if (isFn && name && REGISTRY_METHOD.test(name)) hits.push(`method:${rel}#${owner}.${name}`);
    }
  };
  for (const st of sf.statements) {
    if (ts.isClassDeclaration(st) && st.name && REGISTRY_NAME.test(st.name.text)) methodsOf(st.name.text, st.members);
    if (ts.isVariableStatement(st)) {
      for (const d of st.declarationList.declarations) {
        const name = nameOf(d.name);
        if (!name || !d.initializer) continue;
        const init = unwrap(d.initializer);
        if (REGISTRY_NAME.test(name) && ts.isObjectLiteralExpression(init)) methodsOf(name, init.properties);
        if (REGISTRY_NAME.test(name) && ts.isClassExpression(init)) methodsOf(name, init.members);
      }
    }
  }
  return [...new Set(hits)].sort();
}

/** The registry tokens of the "Other surfaces" table of contract-ui-surfaces.md. */
export function uiSurfaceTokens(contractText) {
  const start = contractText.indexOf('### Other surfaces');
  if (start < 0) return [];
  const tokens = [];
  for (const line of contractText.slice(start).split('\n').slice(1)) {
    if (/^#{2,3} /.test(line)) break;
    const cells = line.split('|').map((c) => c.trim());
    if (cells.length < 4 || cells[1] === 'Surface' || /^-+$/.test(cells[1])) continue;
    for (const m of cells[2].matchAll(/`([^`]+)`/g)) tokens.push(`surface:${m[1]}`);
  }
  return tokens;
}

/**
 * All registration points. Returns `{ hits, privateScanned, surfacesScanned }`; private hits
 * carry the prefix `private:` in their path (`fn:private:src/…#name`).
 */
export function scanRegistrationPoints(root = ROOT, { privateDir = privateRoot(root) } = {}) {
  const ts = createRequire(resolve(root, 'package.json'))('typescript');
  const hits = [];
  for (const file of listSources(resolve(root, 'src'))) {
    hits.push(...scanSource(readFileSync(file, 'utf8'), norm(relative(root, file)), ts));
  }
  if (privateDir) {
    for (const file of listSources(resolve(privateDir, 'src'))) {
      hits.push(...scanSource(readFileSync(file, 'utf8'), `private:${norm(relative(privateDir, file))}`, ts));
    }
  }
  const contract = privateDir ? resolve(privateDir, '.contracts/contract-ui-surfaces.md') : null;
  const surfacesScanned = !!contract && existsSync(contract);
  if (surfacesScanned) hits.push(...uiSurfaceTokens(readFileSync(contract, 'utf8')));
  return { hits: [...new Set(hits)].sort(), privateScanned: !!privateDir, surfacesScanned };
}

const isPrivateHit = (h) => /^(fn|method):private:/.test(h);
const isSurfaceHit = (h) => h.startsWith('surface:');

/** Every classified hit and where it is listed: `[{ hit, list, id }]`. */
export function classifiedHits(fixture) {
  const out = [];
  for (const s of fixture.seams ?? []) for (const h of s.hits ?? []) out.push({ hit: h, list: 'seams', id: s.id });
  for (const s of fixture.legacySeams ?? []) for (const h of s.hits ?? []) out.push({ hit: h, list: 'legacySeams', id: s.id });
  for (const s of fixture.notSeams ?? []) for (const h of s.hits ?? []) out.push({ hit: h, list: 'notSeams', id: s.reason });
  return out;
}

/**
 * Both directions (D12): every scanned hit is classified exactly once; every classified hit is
 * still found (private hits only when the private tree was scanned, surface tokens only when the
 * contract was read); every anchor names a file that contains its symbol.
 */
export function checkCompleteness(fixture, scan, { root = ROOT, privateDir = privateRoot(root) } = {}) {
  const v = [];
  const listed = classifiedHits(fixture);
  const seen = new Map();
  for (const { hit, list, id } of listed) {
    if (seen.has(hit)) v.push(`${hit} is classified twice (${seen.get(hit)} and ${list} ${id})`);
    else seen.set(hit, `${list} ${id}`);
  }
  const found = new Set(scan.hits);
  for (const h of scan.hits) {
    if (!seen.has(h)) v.push(`unclassified registration point ${h}: list it in seams[] (with a profile and a contract test), legacySeams[] (with the plan that takes it up) or notSeams[] (with a one-line reason) of ${FIXTURE_REL}`);
  }
  for (const { hit, list, id } of listed) {
    if (found.has(hit)) continue;
    if (isPrivateHit(hit) && !scan.privateScanned) continue;
    if (isSurfaceHit(hit) && !scan.surfacesScanned) continue;
    v.push(`${list} ${id} lists ${hit}, which the scanner no longer finds: remove or rename it (legacySeams only shrink)`);
  }
  for (const s of [...(fixture.seams ?? []), ...(fixture.legacySeams ?? [])]) {
    if (!(s.hits?.length) && !(s.anchors?.length)) v.push(`${s.id}: neither hits nor anchors`);
    for (const a of s.anchors ?? []) {
      const priv = a.file.startsWith('private:');
      if (priv && !privateDir) continue;
      const path = priv ? resolve(privateDir, a.file.slice('private:'.length)) : resolve(root, a.file);
      if (!existsSync(path)) v.push(`${s.id}: anchor file ${a.file} is missing`);
      else if (!readFileSync(path, 'utf8').includes(a.symbol)) v.push(`${s.id}: anchor ${a.file} no longer contains ${a.symbol}`);
    }
  }
  return v;
}

// ---------------------------------------------------------------------------------------------
// 3. Fixture rules
// ---------------------------------------------------------------------------------------------

export const PROFILE_FIELDS = ['id', 'family', 'entry', 'latestRegistration', 'callPoints', 'order', 'lateRegistration', 'release', 'contractTest'];
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const canon = (v) => JSON.stringify(v);
export const sameSurface = (a, b) => canon(a ?? null) === canon(b ?? null);
const gapKey = (g) => `${g.seam}/${g.case}`;

/** Structure of the hand-kept parts: journal, profiles, gaps, legacy, notSeams. */
/**
 * contract-plugins 11: a profiled seam's registration API is part of the versioned surface.
 * `fn:<module>#<name>` needs a target { module, symbol: name }; `method:<module>#<Class>.<m>`
 * needs a target { module, symbol: Class } whose `members` are unrestricted or name `m`.
 */
export function uncoveredSeamHits(seams, targets = SEAM_TARGETS) {
  const out = [];
  for (const s of seams ?? []) {
    for (const hit of s.hits ?? []) {
      // A contract-ui-surfaces token names the seam in the contract; its API is the seam's fn:/method: hit.
      if (hit.startsWith('surface:')) continue;
      const m = /^(fn|method):(.+)#([^#]+)$/.exec(hit);
      if (!m) { out.push(`seam ${s.id}: hit ${hit} has no fn:/method: form`); continue; }
      const [, kind, module, name] = m;
      const [symbol, member] = kind === 'method' ? name.split('.') : [name, undefined];
      const covered = targets.some((t) => t.module === module && t.symbol === symbol
        && (!member || !t.members || t.members.includes(member)));
      if (!covered) out.push(`seam ${s.id}: registration ${hit} is not in the versioned surface; add it to SEAM_TARGETS (scripts/lib/seam-surface.mjs) and raise the version`);
    }
  }
  return out;
}

export function checkFixture(fixture, { root = ROOT, contractTests, targets = SEAM_TARGETS } = {}) {
  const v = [];
  if (!Number.isInteger(fixture.version) || fixture.version < 1) v.push('version must be an integer >= 1');
  const versions = fixture.versions ?? [];
  if (!versions.length) v.push('versions[] is empty');
  versions.forEach((e, i) => {
    for (const f of ['version', 'plan', 'reason', 'date', 'approvedBy']) if (e[f] === undefined || e[f] === '') v.push(`versions[${i}] has no ${f}`);
    if (e.date !== undefined && !DATE_RE.test(e.date)) v.push(`versions[${i}].date ${e.date} is not YYYY-MM-DD`);
    if (i > 0 && !(e.version > versions[i - 1].version)) v.push(`versions[${i}].version ${e.version} does not rise`);
  });
  if (versions.length && versions[versions.length - 1].version !== fixture.version) {
    v.push(`version ${fixture.version} is not the journal head (${versions[versions.length - 1].version})`);
  }
  const ids = new Set();
  for (const s of fixture.seams ?? []) {
    for (const f of PROFILE_FIELDS) if (!s[f]) v.push(`seam ${s.id ?? '?'} has no profile field ${f}`);
    if (ids.has(s.id)) v.push(`seam ${s.id} is listed twice`);
    ids.add(s.id);
    if (s.contractTest && !existsSync(resolve(root, s.contractTest))) v.push(`seam ${s.id}: contract test ${s.contractTest} does not exist`);
  }
  v.push(...uncoveredSeamHits(fixture.seams, targets));
  const tests = contractTests ?? (existsSync(resolve(root, 'tests'))
    ? readdirSync(resolve(root, 'tests')).filter((f) => CONTRACT_TEST_GLOB.test(f)).map((f) => `tests/${f}`) : []);
  for (const t of tests) if (!(fixture.seams ?? []).some((s) => s.contractTest === t)) v.push(`${t} is not the contractTest of any seam in seams[]`);
  const gaps = new Set();
  for (const g of fixture.knownGaps ?? []) {
    for (const f of ['seam', 'case', 'today', 'closedBy']) if (!g[f]) v.push(`knownGap ${gapKey(g)} has no ${f}`);
    if (!ids.has(g.seam)) v.push(`knownGap ${gapKey(g)} names no seam of seams[]`);
    if (gaps.has(gapKey(g))) v.push(`knownGap ${gapKey(g)} is listed twice`);
    gaps.add(gapKey(g));
    const seam = (fixture.seams ?? []).find((s) => s.id === g.seam);
    if (seam?.contractTest && existsSync(resolve(root, seam.contractTest))
      && !readFileSync(resolve(root, seam.contractTest), 'utf8').includes(`'${g.case}'`)) {
      v.push(`knownGap ${gapKey(g)}: ${seam.contractTest} does not exercise the case '${g.case}'`);
    }
  }
  const legacy = new Set();
  for (const l of fixture.legacySeams ?? []) {
    for (const f of ['id', 'entry', 'takenUpBy']) if (!l[f]) v.push(`legacySeam ${l.id ?? '?'} has no ${f}`);
    if (legacy.has(l.id) || ids.has(l.id)) v.push(`legacySeam ${l.id} is listed twice or also in seams[]`);
    legacy.add(l.id);
  }
  for (const n of fixture.notSeams ?? []) if (!n.reason || !(n.hits?.length)) v.push('every notSeams[] entry needs a reason and hits');
  return v;
}

/**
 * Against the fixture at the merge base (null = first landing): the surface changed only with a
 * higher version; versions[] only appended; knownGaps[] and legacySeams[] only shrink; seams[]
 * only grows unless a new journal entry names the removed seam.
 */
export function compareWithBase(base, cur) {
  if (!base) return [];
  const v = [];
  const bv = base.versions ?? [];
  const cv = cur.versions ?? [];
  if ((cur.version ?? 0) < (base.version ?? 0)) v.push(`version fell from ${base.version} to ${cur.version} since the merge base`);
  if (cv.length < bv.length || bv.some((e, i) => canon(e) !== canon(cv[i]))) {
    v.push(`versions[] was changed other than by appending since the merge base (entries ${bv.map((e) => e.version).join(', ')}); restore them and append`);
  }
  if (!sameSurface(base.surface, cur.surface) && !((cur.version ?? 0) > (base.version ?? 0))) {
    v.push(`seam surface changed without a version bump: version ${cur.version} = ${base.version} at the merge base; raise "version", append versions[] {version, plan, approvedBy, reason, date}, then ${WRITE_HINT}`);
  }
  const newEntries = cv.slice(bv.length).map(canon).join('\n');
  for (const s of base.seams ?? []) {
    if ((cur.seams ?? []).some((c) => c.id === s.id)) continue;
    if (!newEntries.includes(s.id)) v.push(`seam ${s.id} was removed without a versions[] entry that names it (seams[] only grows)`);
  }
  const curGaps = new Set((cur.knownGaps ?? []).map(gapKey));
  const baseGaps = new Set((base.knownGaps ?? []).map(gapKey));
  for (const g of curGaps) if (!baseGaps.has(g)) v.push(`knownGap ${g} is new since the merge base; knownGaps[] only shrinks`);
  const baseLegacy = new Map((base.legacySeams ?? []).map((l) => [l.id, l]));
  for (const l of cur.legacySeams ?? []) {
    const before = baseLegacy.get(l.id);
    if (!before) {
      v.push(`legacySeam ${l.id} is new since the merge base; legacySeams[] only shrinks (a new seam gets a profile and a contract test)`);
      continue;
    }
    for (const field of ['hits', 'anchors']) {
      const key = (item) => field === 'anchors' ? canon([item.file, item.symbol]) : canon(item);
      const old = new Set((before[field] ?? []).map(key));
      for (const item of l[field] ?? []) if (!old.has(key(item))) {
        v.push(`legacySeam ${l.id} has new ${field} entry ${canon(item)}; legacySeams[] only shrinks (a new registration point needs a seam profile and a contract test)`);
      }
    }
  }
  return v;
}

/** What `--write` refuses: a changed surface while the version did not rise against `base`. */
export function writeRefusal(base, onDisk, generated) {
  if (!onDisk) return null;
  if (sameSurface(onDisk.surface, generated.surface)) return null;
  const baseVersion = base?.version ?? 0;
  if (base && sameSurface(base.surface, generated.surface)) return null;
  if ((onDisk.version ?? 0) > baseVersion) return null;
  return [
    'seam surface changed without a version bump',
    ...surfaceDiff(onDisk.surface, generated.surface).map((l) => `  ${l}`),
    `  version ${onDisk.version} (fixture) = ${onDisk.versions?.at(-1)?.version} (journal head), ${baseVersion} at the merge base`,
    `  -> raise "version", append versions[] {version: ${baseVersion + 1}, plan, approvedBy, reason, date}, then ${WRITE_HINT}`,
  ].join('\n');
}

/** Readable added/removed lines between two surfaces. */
export function surfaceDiff(a, b) {
  const flat = (s) => {
    const out = new Set();
    for (const [k, list] of Object.entries(s?.members ?? {})) for (const m of list) out.add(`${k}  ${m}`);
    for (const [k, list] of Object.entries(s?.types ?? {})) for (const m of list) out.add(`type ${k}  ${m}`);
    return out;
  };
  const fa = flat(a), fb = flat(b);
  return [...[...fb].filter((x) => !fa.has(x)).map((x) => `+ ${x}`), ...[...fa].filter((x) => !fb.has(x)).map((x) => `- ${x}`)];
}

/** The fixture at the merge base, fail closed (see `fileAtReference`). */
export function fixtureAtMergeBase(root = ROOT, { git = 'git' } = {}) {
  return fileAtReference(root, FIXTURE_REL, { git });
}

/** The fixture text `--write` produces: hand-kept fields unchanged, generated ones replaced. */
export function fixtureText(prev, generated) {
  const keep = prev ?? {};
  return JSON.stringify({
    $note: [
      'Versioned seam surface and seam inventory (plan-2673, plan-2598 2.4a). Generated parts: surface, typescript, anyEntries.',
      `Hand-kept parts (people and plans): version, versions[], seams[], knownGaps[], legacySeams[], notSeams[]. Rewrite with \`${WRITE_HINT}\`; never edit surface by hand.`,
      'A surface change needs a higher version and an appended versions[] entry. versions[] and seams[] only grow, knownGaps[] and legacySeams[] only shrink (against the merge base).',
      'Checked by tests/seam-surface.node.test.ts; each seam has a contract test built on tests/helpers/seam-harness.ts.',
    ],
    typescript: generated.typescript,
    version: keep.version ?? 1,
    versions: keep.versions ?? [],
    anyEntries: generated.anyEntries,
    seams: keep.seams ?? [],
    knownGaps: keep.knownGaps ?? [],
    legacySeams: keep.legacySeams ?? [],
    notSeams: keep.notSeams ?? [],
    surface: generated.surface,
  }, null, 1) + '\n';
}

/**
 * The complete guard for test and CLI: generated surface = fixture, fixture structure, merge-base
 * rules, scanner completeness. `onNote` receives the no-repo skip. Returns violation strings.
 */
export function guard({ root = ROOT, fixture, generated, base, scan, git = 'git', onNote, privateDir = privateRoot(root) } = {}) {
  const v = [];
  const fx = fixture ?? (existsSync(resolve(root, FIXTURE_REL)) ? JSON.parse(readFileSync(resolve(root, FIXTURE_REL), 'utf8')) : null);
  if (!fx) return [`${FIXTURE_REL} is missing; run ${WRITE_HINT}`];
  const gen = generated ?? readSeamSurface(root);
  if (gen.typescript !== fx.typescript) v.push(`typescript ${gen.typescript} differs from the fixture (${fx.typescript}): rewrite in its own commit after a TypeScript upgrade`);
  if (!sameSurface(gen.surface, fx.surface)) {
    v.push(['generated seam surface differs from the fixture:', ...surfaceDiff(fx.surface, gen.surface).map((l) => `  ${l}`),
      `  if the change is intended: raise "version", append versions[], then ${WRITE_HINT}`].join('\n'));
  }
  if (canon(gen.anyEntries) !== canon(fx.anyEntries ?? [])) v.push(`anyEntries differ: ${canon(gen.anyEntries)} vs ${canon(fx.anyEntries)}`);
  v.push(...checkFixture(fx, { root }));
  const at = base ?? fixtureAtMergeBase(root, { git });
  if (at.status === 'ok') v.push(...compareWithBase(at.json, fx));
  else if (at.status === 'no-repo') onNote?.(`no .git at ${root} (export tree) - merge-base comparison of ${FIXTURE_REL} skipped; surface, journal, profiles and scanner completeness still run`);
  else if (at.status !== 'absent') v.push(`merge-base comparison impossible (${at.status}): ${at.error}; the guard fails closed`);
  v.push(...checkCompleteness(fx, scan ?? scanRegistrationPoints(root, { privateDir }), { root, privateDir }));
  return v;
}
