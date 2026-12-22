// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

// UI surfaces N1-N4. Parse candidate files only, without building a TS program.
import { readFileSync, readdirSync } from 'node:fs';
import { join, relative } from 'node:path';
import ts from 'typescript';

export type NoticeClass = 'feedback' | 'runtime' | 'n2' | 'exception' | 'legacy';
export interface NoticeInventory {
  callers: Record<string, NoticeClass>;
  legacy: string[];
  storageKinds?: string[];
  standaloneN2?: string[];
  exceptions?: string[];
}

function owner(node: ts.Node): string {
  const names: string[] = [];
  for (let p = node.parent; p; p = p.parent) {
    if (ts.isFunctionDeclaration(p) || ts.isClassDeclaration(p) || ts.isMethodDeclaration(p)
        || ts.isVariableDeclaration(p) || ts.isPropertyDeclaration(p)) {
      if (p.name) names.unshift(p.name.getText());
    }
  }
  return names.join('.') || 'module';
}

function value(node: ts.Node, name: string): ts.Node | undefined {
  if (!ts.isObjectLiteralExpression(node)) return;
  const prop = node.properties.find(p => p.name?.getText() === name);
  return prop && ts.isPropertyAssignment(prop) ? prop.initializer : prop;
}

// Ignore styling and line moves. Keep visible literals, translation keys and dynamic bindings.
function jsxMessage(node: ts.JsxElement | ts.JsxSelfClosingElement): string {
  const parts: string[] = [];
  function collect(n: ts.Node): void {
    if (ts.isJsxAttribute(n) && !['message', 'title', 'label'].includes(n.name.getText())) return;
    if (ts.isJsxText(n) || ts.isStringLiteralLike(n) || ts.isTemplateExpression(n)) {
      parts.push(n.getText());
      return;
    }
    if (ts.isJsxExpression(n) && n.expression &&
        (ts.isIdentifier(n.expression) || ts.isPropertyAccessExpression(n.expression))) parts.push(n.expression.getText());
    ts.forEachChild(n, collect);
  }
  collect(node);
  return compact(parts.join(' '));
}

function compact(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

export function scanNoticeSource(file: string, source: string, dialogs = new Set<string>()): string[] {
  const keys: string[] = [];
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  // A shared Snackbar can relay several distinct producers in the same file.
  const setters = new Set<string>();
  if (/<(?:\w+\.)?(?:Snackbar|Alert)\b/.test(source)) {
    const content = new Set<string>();
    function collect(n: ts.Node): void {
      if (ts.isJsxAttribute(n) && !['message', 'title', 'label'].includes(n.name.getText())) return;
      if (ts.isIdentifier(n) && !(ts.isPropertyAccessExpression(n.parent) && n.parent.name === n)) {
        content.add(n.text);
      }
      ts.forEachChild(n, collect);
    }
    function findSurfaces(n: ts.Node): void {
      if (ts.isJsxElement(n) || ts.isJsxSelfClosingElement(n)) {
        const open = ts.isJsxElement(n) ? n.openingElement : n;
        if (['Snackbar', 'Alert'].includes(open.tagName.getText().split('.').pop()!)) collect(n);
      }
      ts.forEachChild(n, findSurfaces);
    }
    findSurfaces(tree);
    for (const [, state, setter] of source.matchAll(/\[\s*(\w+)\s*,\s*(\w+)\s*\]\s*=\s*(?:React\.)?useState\b/g)) {
      if (content.has(state) || (/snack|toast|notice/i.test(state) && source.includes('<Snackbar'))) setters.add(setter);
    }
  }
  // A banner may spread its props from a local const (`<Paper {...panel}>`).
  const locals = new Map<string, string>();
  (function declarations(n: ts.Node): void {
    if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.initializer) locals.set(n.name.text, n.initializer.getText());
    ts.forEachChild(n, declarations);
  })(tree);
  function add(node: ts.Node, route: string, message: string): void {
    keys.push([file, owner(node), route, compact(message)].join(' | '));
  }
  function visit(n: ts.Node): void {
    if (ts.isCallExpression(n)) {
      const name = ts.isPropertyAccessExpression(n.expression) ? n.expression.name.text : n.expression.getText();
      if (setters.has(name) && ['null', "''", 'false'].includes(n.arguments[0]?.getText())) return;
      if (['showInstruction', 'showInfoOverlay', 'reportOrphanedBindings', 'reportAutosaveError'].includes(name)
          || dialogs.has(name) || setters.has(name)) {
        const arg = n.arguments[0];
        const text = arg && (value(arg, 'text') ?? value(arg, 'message') ?? value(arg, 'title') ?? arg);
        add(n, name, text?.getText() ?? '');
      }
    }
    if (ts.isObjectLiteralExpression(n)) {
      const slot = value(n, 'slot');
      if (slot && ts.isStringLiteral(slot) && ['messages', 'hint'].includes(slot.text)) {
        add(n, slot.text, value(n, 'component')?.getText() ?? '');
      }
    }
    if (ts.isJsxElement(n) || ts.isJsxSelfClosingElement(n)) {
      const open = ts.isJsxElement(n) ? n.openingElement : n;
      const name = open.tagName.getText().split('.').pop()!;
      const attrs = open.attributes.properties.map(a => ts.isJsxSpreadAttribute(a) && ts.isIdentifier(a.expression)
        ? locals.get(a.expression.text) ?? a.getText() : a.getText()).join(' ');
      const contents = n.getText();
      const fixed = /\bposition:\s*['"]fixed['"]/.test(attrs) && /\brole\s*=\s*(?:\{[^}]*?)?['"](?:alert|status)['"]/.test(contents);
      if (fixed || ['ConnectWriteSeatNotice', 'SharedViewBanner', 'Snackbar', 'Alert', 'Popover', 'Popper'].includes(name)) {
        add(n, fixed ? 'fixed' : name, jsxMessage(n));
      }
    }
    ts.forEachChild(n, visit);
  }
  visit(tree);
  return keys;
}

export function scanNoticeTree(root: string, dirs = ['src']): string[] {
  const sources = new Map<string, string>();
  const dialogs = new Set<string>();
  function walk(dir: string): void {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) { if (entry.name !== 'node_modules') walk(path); continue; }
      if (!/\.tsx?$/.test(path)) continue;
      const file = relative(root, path).replace(/\\/g, '/');
      const source = readFileSync(path, 'utf8');
      if (/dialog.*store/i.test(file)) {
        for (const m of source.matchAll(/\b(?:function|const)\s+((?:show|ask)\w+)/g)) dialogs.add(m[1]);
      }
      if (/show[A-Z]|ask[A-Z]|reportOrphanedBindings|reportAutosaveError|ConnectWriteSeatNotice|SharedViewBanner|Snackbar|Alert|Popover|Popper|\bslot\s*:|\bfixed\b/.test(source)) sources.set(file, source);
    }
  }
  for (const dir of dirs) walk(join(root, dir));
  return [...sources].flatMap(([file, source]) => scanNoticeSource(file, source, dialogs));
}

/** Number only after all additional routes have been collected. */
export function numberNoticeKeys(keys: string[]): string[] {
  const counts = new Map<string, number>();
  return keys.sort().map(key => {
    const count = (counts.get(key) ?? 0) + 1;
    counts.set(key, count);
    return count === 1 ? key : key + ' #' + count;
  });
}

export function noticeDrift(keys: string[], inventory: NoticeInventory, ceiling: number, kinds?: string[]): string[] {
  const errors: string[] = [];
  const { callers, legacy } = inventory;
  const listed = (key: string, names?: string[]) => names?.some(name => key.split(' | ')[0].endsWith('/' + name + '.tsx'));
  for (const key of keys) {
    if (!Object.hasOwn(callers, key)) errors.push('Unknown caller ' + key);
    else if (!['feedback', 'runtime', 'n2', 'exception', 'legacy'].includes(callers[key])) errors.push('Missing class ' + key);
    if (kinds && callers[key] === 'exception' && !listed(key, inventory.exceptions)) errors.push('Unknown exception ' + key);
    if (kinds && callers[key] === 'n2' && key.includes(' | fixed | ')
        && !listed(key, ['StorageNoticeBanner', ...inventory.standaloneN2 ?? []])) errors.push('Unknown banner ' + key);
    if ((callers[key] === 'legacy') !== legacy.includes(key)) errors.push('Legacy mismatch ' + key);
  }
  for (const key of new Set([...Object.keys(callers), ...legacy])) if (!keys.includes(key)) errors.push('Stale caller ' + key);
  if (legacy.length > ceiling) errors.push('Legacy ceiling exceeded');
  if (kinds) {
    const allowed = [...inventory.storageKinds ?? []];
    if (legacy.some(k => k.includes(' | reportOrphanedBindings | '))) allowed.push('orphaned-bindings');
    for (const k of kinds) if (!allowed.includes(k)) errors.push('Unknown banner ' + k);
    for (const k of allowed) if (!kinds.includes(k)) errors.push('Stale banner ' + k);
  }
  return errors;
}
