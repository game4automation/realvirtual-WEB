// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * add-affordance-scan.mjs — the scanner behind the add rule R-ADD (plan-2701, DESIGN.md
 * "Add actions"). Every add in realvirtual WEB is an `AddActionButton`; this finds the
 * ones that are not.
 *
 * Two kinds of finding, both from the TypeScript AST of a `.tsx` file:
 *
 *  - `icon`: a JSX element whose tag is an add icon from `@mui/icons-material`, resolved
 *    through the import line (named `Add`, aliased `Add as Plus`, default
 *    `import AddIcon from '@mui/icons-material/Add'`) — wherever it sits (a Button's
 *    `startIcon`, an IconButton, a wrapper's `icon` prop).
 *  - `text`: a button-like element (tag ending in Button/Action/Chip/Fab/Link, `button`,
 *    or any element with `onClick`) whose visible text, `label` or `title` starts with
 *    "Add ", "New " or "+ " — this also catches wrappers such as a `SectionAction label=…`.
 *
 * The visible text is static label text, also when it is nested (`<Button><span>Add
 * item</span></Button>`).
 *
 * Menu entries are form (d) of R-ADD and stay silent: a `MenuItem` or `option` and
 * anything inside a `MenuItem`, `MenuList`, `Menu` or `ContextMenu`. A `ListItem*` is
 * NOT a menu entry: a `ListItemButton` "Add item" or an add icon button inside a
 * `ListItem` is reported (plan-2701 review fix 4). `AddActionButton` itself is the
 * rule, so it is silent too.
 *
 * Used by `tests/add-affordance.node.test.ts` (WEB) and the Private guard
 * `add-affordance.private.node.test.ts` (P2), each with its own exception list.
 */

import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import ts from 'typescript';

/** Material icon names that draw a plus / "create" glyph. */
export const ADD_ICON_NAMES = new Set([
  'Add', 'AddOutlined', 'AddRounded', 'AddSharp', 'AddTwoTone',
  'AddCircle', 'AddCircleOutline', 'AddCircleOutlined',
  'AddBox', 'AddBoxOutlined',
  'CreateNewFolder', 'CreateNewFolderOutlined',
  'PlaylistAdd', 'PostAdd', 'NoteAdd', 'NoteAddOutlined',
  'AddLink', 'AddPhotoAlternate', 'AddPhotoAlternateOutlined',
]);

/** The building block that IS the rule. */
export const ADD_BUILDING_BLOCK = 'AddActionButton';

/** A real menu entry (silent itself). */
const MENU_TAGS = /^(MenuItem|option)$/;
/** Containers whose entries are menu entries (silent inside). */
const MENU_CONTEXT_TAGS = /^(MenuItem|MenuList|Menu|ContextMenu|option)$/;
const BUTTONISH_TAGS = /(Button|Action|Chip|Fab|Link)$|^(button|ButtonBase)$/;
const ADD_TEXT = /^(Add|New) \S|^\+ ?\S/;

/** Local names of add icons imported by a source file (named, aliased, default). */
function addIconLocals(sf) {
  const locals = new Map();
  for (const stmt of sf.statements) {
    if (!ts.isImportDeclaration(stmt) || !ts.isStringLiteral(stmt.moduleSpecifier)) continue;
    const from = stmt.moduleSpecifier.text;
    const clause = stmt.importClause;
    if (!clause) continue;
    if (from === '@mui/icons-material' && clause.namedBindings && ts.isNamedImports(clause.namedBindings)) {
      for (const el of clause.namedBindings.elements) {
        const imported = (el.propertyName ?? el.name).text;
        if (ADD_ICON_NAMES.has(imported)) locals.set(el.name.text, imported);
      }
    }
    const deep = /^@mui\/icons-material\/([A-Za-z]+)$/.exec(from);
    if (deep && ADD_ICON_NAMES.has(deep[1]) && clause.name) locals.set(clause.name.text, deep[1]);
  }
  return locals;
}

function tagOf(node) {
  if (ts.isJsxElement(node)) return node.openingElement.tagName.getText();
  if (ts.isJsxSelfClosingElement(node) || ts.isJsxOpeningElement(node)) return node.tagName.getText();
  return null;
}

/** Tag names of the JSX elements around `node` (nearest first), including the one whose attribute holds it. */
function jsxAncestors(node) {
  const tags = [];
  for (let p = node.parent; p; p = p.parent) {
    if (ts.isJsxElement(p) || ts.isJsxSelfClosingElement(p)) tags.push(tagOf(p));
  }
  return tags;
}

function attrsOf(node) {
  const opening = ts.isJsxElement(node) ? node.openingElement : node;
  return opening.attributes.properties.filter(ts.isJsxAttribute);
}

function attrString(attr) {
  const init = attr.initializer;
  if (!init) return null;
  if (ts.isStringLiteral(init)) return init.text;
  if (ts.isJsxExpression(init) && init.expression) {
    const e = init.expression;
    if (ts.isStringLiteral(e) || ts.isNoSubstitutionTemplateLiteral(e)) return e.text;
    if (ts.isTemplateExpression(e)) return e.head.text;
  }
  return null;
}

/**
 * The leading visible text of an element: its first text child or string expression
 * child, looking into nested elements (`<Button><span>Add item</span></Button>`).
 * An element without text (an icon) is passed over; a dynamic expression ends the search.
 * `undefined` = nothing found yet in this subtree, `null` = stop.
 */
function leadingTextOf(node) {
  for (const child of node.children) {
    if (ts.isJsxText(child)) {
      const text = child.text.replace(/\s+/g, ' ').trim();
      if (text) return text;
      continue;
    }
    if (ts.isJsxExpression(child)) {
      const e = child.expression;
      if (!e) continue; // a JSX comment
      if (ts.isStringLiteral(e) || ts.isNoSubstitutionTemplateLiteral(e)) return e.text.trim();
      if (ts.isTemplateExpression(e)) return e.head.text.trim();
      return null;
    }
    if (ts.isJsxElement(child) || ts.isJsxFragment(child)) {
      const inner = leadingTextOf(child);
      if (inner !== undefined) return inner;
      continue;
    }
    if (ts.isJsxSelfClosingElement(child)) continue;
    return null;
  }
  return undefined;
}

function leadingText(node) {
  if (!ts.isJsxElement(node)) return null;
  return leadingTextOf(node) ?? null;
}

/**
 * Scan one source text. Returns findings `{ line, kind: 'icon'|'text', name }` where
 * `name` is the icon's imported name or the offending text (cut to 60 characters).
 */
export function scanAddAffordances(source, fileName = 'file.tsx') {
  const sf = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const icons = addIconLocals(sf);
  const findings = [];
  const lineOf = (node) => sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
  const silentByContext = (tags) => tags.some(t => MENU_CONTEXT_TAGS.test(t) || t === ADD_BUILDING_BLOCK);
  const visit = (node) => {
    const tag = tagOf(node);
    if (tag && (ts.isJsxElement(node) || ts.isJsxSelfClosingElement(node))) {
      const ancestors = jsxAncestors(node);
      if (icons.has(tag) && !silentByContext(ancestors)) {
        findings.push({ line: lineOf(node), kind: 'icon', name: icons.get(tag) });
      } else if (tag !== ADD_BUILDING_BLOCK && !MENU_TAGS.test(tag) && !silentByContext(ancestors)) {
        const attrs = attrsOf(node);
        const buttonish = BUTTONISH_TAGS.test(tag) || attrs.some(a => a.name.getText() === 'onClick');
        if (buttonish) {
          const texts = [leadingText(node),
            ...attrs.filter(a => ['label', 'title'].includes(a.name.getText())).map(attrString)];
          const hit = texts.find(t => t && ADD_TEXT.test(t));
          if (hit) findings.push({ line: lineOf(node), kind: 'text', name: hit.slice(0, 60) });
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return findings;
}

function walk(dir, out) {
  for (const entry of readdirSync(dir)) {
    if (entry === 'node_modules' || entry.startsWith('.')) continue;
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) walk(full, out);
    else if (entry.endsWith('.tsx')) out.push(full);
  }
  return out;
}

/**
 * Scan every `.tsx` under `srcDir`. Paths in the result are relative to `root`, with `/`.
 * `skip` lists relative paths that are never scanned (the building block itself, dev pages).
 */
export function scanTree(root, srcDir, { skip = [] } = {}) {
  const findings = [];
  for (const full of walk(join(root, srcDir), [])) {
    const file = relative(root, full).split(sep).join('/');
    if (skip.some(prefix => file === prefix || file.startsWith(prefix.endsWith('/') ? prefix : `${prefix}/`))) continue;
    for (const f of scanAddAffordances(readFileSync(full, 'utf8'), file)) findings.push({ file, ...f });
  }
  return findings;
}

/**
 * Compare findings with an exception list `[{ file, kind, name, count, reason }]`.
 * Returns `{ unexplained, stale, missingReason }`: hits beyond the allowed count, entries
 * that allow more than is found (the list only shrinks: lower or remove them), and
 * entries without a reason.
 */
export function compareWithExceptions(findings, exceptions) {
  const key = (f) => `${f.file}\u0000${f.kind}\u0000${f.name}`;
  const found = new Map();
  for (const f of findings) {
    const k = key(f);
    const entry = found.get(k) ?? { file: f.file, kind: f.kind, name: f.name, lines: [] };
    entry.lines.push(f.line);
    found.set(k, entry);
  }
  const allowed = new Map(exceptions.map(e => [key(e), e]));
  const unexplained = [];
  for (const [k, hit] of found) {
    const allow = allowed.get(k)?.count ?? 0;
    if (hit.lines.length > allow) unexplained.push({ ...hit, allowed: allow });
  }
  const stale = exceptions.filter(e => (found.get(key(e))?.lines.length ?? 0) < e.count);
  const missingReason = exceptions.filter(e => typeof e.reason !== 'string' || e.reason.trim().length < 10);
  return { unexplained, stale, missingReason };
}

/**
 * The shrink-only rule on the KEYS of an exception list (plan-2701 P2 review fix 5): every
 * entry must be in the baseline frozen in the guard's source and allow no more than its frozen
 * count. A total ceiling alone let one exception be swapped for another of the same count.
 * `baseline` maps `"file|kind|name"` to the frozen count; returns the violations (empty = ok).
 */
export function checkExceptionBaseline(exceptions, baseline) {
  const violations = [];
  for (const e of exceptions) {
    const key = `${e.file}|${e.kind}|${e.name}`;
    const frozen = Object.prototype.hasOwnProperty.call(baseline, key) ? baseline[key] : undefined;
    if (frozen === undefined) violations.push({ key, problem: 'not in the frozen baseline (a new exception needs a plan)' });
    else if (e.count > frozen) violations.push({ key, problem: `count ${e.count} above the frozen ${frozen}` });
  }
  return violations;
}
