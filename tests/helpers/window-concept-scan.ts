// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2578 — source scan behind the window-concept guard (contract
 * `contract-ui-surfaces.md`, section "Windows", rules W1, W4, W6, W11, W12).
 *
 * Pure functions over source TEXT, no TypeScript program: the guard runs in the
 * node suite and must stay cheap. The heuristics are pinned by the permanent
 * fixtures `tests/fixtures/window-concept/bad.tsx` and `good.tsx`; the legacy
 * state is the inventory `tests/fixtures/window-concept-inventory.json`
 * (per file, kind and count — it only shrinks). The Private sibling runs the
 * same functions over its own `src/` with its own inventory
 * (`window-concept.private.node.test.ts`).
 *
 * Kinds:
 *  - `dialogs`             `<Dialog` outside `RvDialog.tsx` (W1/W4)
 *  - `modals`              `<Modal` outside `RvDialog.tsx` (W1)
 *  - `fixedPaperWithClose` every `position: 'fixed'` in a file that imports a
 *                          Close icon — a hand-built window (W1); counted one by
 *                          one, so a second window in a listed file is red
 *  - `hoverOpeners`        `onMouseEnter` / `onPointerEnter` / `onMouseOver` whose
 *                          handler — or the local function it names, one level
 *                          deep — opens, expands, shows or anchors something (W6)
 *  - `xLabels`             (W12) an icon-only control rendering the Close icon
 *                          whose name (`aria-label`, else the string title of the
 *                          Tooltip wrapping it) is missing, unreadable or not
 *                          exactly "Close", or whose wrapping Tooltip's string
 *                          title is not "Close"; plus any close-ish `aria-label`
 *                          ("Close…", "Dismiss…") other than "Close" on any
 *                          control. "Dismiss…" is allowed in banner files only.
 *  - `missingPanelId`      a `<FloatingPanel` without an explicit `panelId=` prop of
 *                          its own — no spread counts, not even an object literal (W11)
 *  - `handBuiltModal`      (W1/W4, plan-2578 fix 10) an element marked `aria-modal`
 *                          true (bare, `"true"` or `{true}`) outside the shells: a
 *                          modal dialog built by hand instead of `RvDialog` — no X,
 *                          no window-stack entry. `aria-modal="false"` is no finding
 *  - `popoverDialog`       (W1/W2, plan-2578 fix 10) a `<Popover` whose opening tag
 *                          declares `role` "dialog": an anchored popover posing as a
 *                          window (the USD and CAD Live menus had no X); a window is
 *                          a FloatingPanel / LeftPanel, a menu or popover is not a
 *                          dialog. Thomas 2026-12-01: "the USD window has no X"
 *
 * Comments are blanked before scanning (line numbers kept), so a `<Dialog` in a
 * doc comment is not a finding.
 *
 * W4 forced dialogs: every `forcedReason=` prop (an RvDialog without an X in a
 * state) must be listed in the inventory's `forcedDialogs` per file and reason
 * ({@link forcedDialogDrift}); a listed state the code lost is stale.
 */

import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

export type WindowConceptKind =
  | 'dialogs'
  | 'modals'
  | 'fixedPaperWithClose'
  | 'hoverOpeners'
  | 'xLabels'
  | 'missingPanelId'
  | 'handBuiltModal'
  | 'popoverDialog';

export const WINDOW_CONCEPT_KINDS: readonly WindowConceptKind[] = [
  'dialogs', 'modals', 'fixedPaperWithClose', 'hoverOpeners', 'xLabels', 'missingPanelId',
  'handBuiltModal', 'popoverDialog',
];

/** `aria-modal` that is true: bare, `"true"` / `'true'`, or `{true}` (W1/W4). */
const ARIA_MODAL_TRUE_RE = /\baria-modal(?:\s*=\s*(?:"true"|'true'|\{\s*true\s*\}))?(?=[\s/>])/g;
/** A `role` "dialog" as a prop or an object key inside an opening tag. */
const ROLE_DIALOG_RE = /\brole\s*[:=]\s*\{?\s*['"]dialog['"]/;

export interface WindowConceptFinding {
  /** Repo-relative path with forward slashes, e.g. `src/core/hmi/X.tsx`. */
  file: string;
  kind: WindowConceptKind;
  line: number;
  text: string;
}

export interface WindowConceptInventoryEntry {
  file: string;
  kind: WindowConceptKind;
  count: number;
}

/** A file exempt from one kind, by name, with the contract's reason. */
export interface WindowConceptException {
  file: string;
  kind: WindowConceptKind;
  reason: string;
}

/**
 * W8: how a remaining Escape consumer (a `'Escape'` literal outside the window
 * stack) relates to the stack. Windows, popovers and overlays are not here —
 * they push a `window-stack` entry and carry no `'Escape'` literal of their own.
 *  - `local`   a field, widget or open menu consumes the key itself (`preventDefault`);
 *  - `gesture` cancels its own drag, pick or run while that is in flight and consumes the key;
 *  - `scene`   a scene tool / mode that acts only when `isEscapeClaimed(e)` is false;
 *  - `meta`    not a handler (a shortcut label in a command descriptor).
 * The evidence is checked per literal, in the handler that holds it
 * ({@link escapeEvidenceProblems}), never file-wide.
 */
export type EscapeConsumerClass = 'local' | 'gesture' | 'scene' | 'meta';

export interface EscapeConsumerEntry {
  file: string;
  /** `'Escape'` literals in the file's code (comments blanked). */
  count: number;
  class: EscapeConsumerClass;
  note: string;
}

export interface WindowConceptInventory {
  exceptions: WindowConceptException[];
  /** W4: dialogs that force an answer — file + state + reason. Filled by plan (P3). */
  forcedDialogs: Array<{ file: string; state: string; reason: 'terms' | 'running-operation' | 'blocking-gate' }>;
  entries: WindowConceptInventoryEntry[];
  /** W8: every remaining Escape consumer, classified; per file and count, shrinks only. */
  escapeConsumers: EscapeConsumerEntry[];
}

export interface PanelIdLiteral {
  id: string;
  file: string;
  line: number;
}

/** The window shells themselves — never findings of the kinds they implement. */
const SHELL_FILES = new Set(['FloatingPanel.tsx', 'LeftPanel.tsx', 'AnchoredPopover.tsx', 'RvDialog.tsx']);

/** Handler text that opens, expands, shows or anchors something. Closing is not. */
const OPENER_RE = /\b(?:open|expand|show)[A-Za-z0-9_]*\s*\(|\bset[A-Za-z0-9_]*(?:Open|Opened|Expanded|Anchor|AnchorEl|Visible|Shown)\s*\(\s*(?!false\b|null\b|undefined\b|-1\b|\(\s*\)\s*=>\s*(?:false|null)\b)/;

/** `tooltipStore.show(…)` and the like — a tooltip, which hover may show. */
const TOOLTIP_CALL_RE = /\b[A-Za-z0-9_]*[Tt]ooltip[A-Za-z0-9_]*\s*\.\s*(?:show|open)[A-Za-z0-9_]*\s*\(/g;

/** A close-ish accessible name. */
const CLOSE_LABEL_RE = /aria-label\s*=\s*(?:\{\s*)?(['"`])((?:close|dismiss)[^'"`]*)\1/gi;

/**
 * Blank comments, keep everything else (strings, JSX, line breaks) in place.
 * A small scanner: `//` and `/* *\/` outside string and template literals.
 */
export function stripComments(text: string): string {
  const out = text.split('');
  let i = 0;
  const n = text.length;
  while (i < n) {
    const c = text[i];
    const d = text[i + 1];
    if (c === '/' && d === '/') {
      while (i < n && text[i] !== '\n') { out[i] = ' '; i++; }
      continue;
    }
    if (c === '/' && d === '*') {
      while (i < n && !(text[i] === '*' && text[i + 1] === '/')) {
        if (text[i] !== '\n') out[i] = ' ';
        i++;
      }
      if (i < n) { out[i] = ' '; out[i + 1] = ' '; i += 2; }
      continue;
    }
    if (c === '\'' || c === '"' || c === '`') {
      i++;
      while (i < n && text[i] !== c) {
        if (text[i] === '\\') i++;
        else if (c !== '`' && text[i] === '\n') break;
        i++;
      }
      i++;
      continue;
    }
    i++;
  }
  return out.join('');
}

/** 1-based line of an offset. */
function lineAt(text: string, offset: number): number {
  let line = 1;
  for (let i = 0; i < offset && i < text.length; i++) if (text[i] === '\n') line++;
  return line;
}

/** The text of the `{ … }` expression that starts at `open` (index of `{`), braces balanced. */
function braceExpression(text: string, open: number): string {
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    const c = text[i];
    if (c === '\'' || c === '"' || c === '`') {
      const q = c;
      i++;
      while (i < text.length && text[i] !== q) { if (text[i] === '\\') i++; i++; }
      continue;
    }
    if (c === '{') depth++;
    else if (c === '}') {
      depth--;
      if (depth === 0) return text.slice(open + 1, i);
    }
  }
  return text.slice(open + 1);
}

/** End offset (exclusive) of the JSX opening tag that starts at `start` (`<Name …>`). */
function openingTagEnd(text: string, start: number): number {
  let depth = 0;
  for (let i = start + 1; i < text.length; i++) {
    const c = text[i];
    if (c === '\'' || c === '"' || c === '`') {
      const q = c;
      i++;
      while (i < text.length && text[i] !== q) { if (text[i] === '\\') i++; i++; }
      continue;
    }
    if (c === '{') depth++;
    else if (c === '}') depth--;
    else if (c === '>' && depth === 0) return i + 1;
  }
  return text.length;
}

/**
 * The body of a local function named `name`, one level deep: `const name = (…) => …`,
 * `const name = useCallback(…)`, `function name(…) { … }`. Empty when not found.
 */
export function localFunctionBody(text: string, name: string): string {
  const esc = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const decl = new RegExp(`(?:\\bconst|\\blet)\\s+${esc}\\s*(?::[^=]+)?=|\\bfunction\\s+${esc}\\s*\\(`).exec(text);
  if (!decl) return '';
  const from = decl.index + decl[0].length;
  // The body is the first balanced `{…}` after the declaration, or — for a
  // concise arrow — the rest of the statement.
  const brace = text.indexOf('{', from);
  const semi = text.indexOf(';', from);
  if (brace >= 0 && (semi < 0 || brace < semi)) return braceExpression(text, brace);
  return text.slice(from, semi >= 0 ? semi : undefined);
}

/** Hover handlers that open something, with the local handler resolved one level. */
function hoverOpeners(code: string): Array<{ offset: number; text: string }> {
  const found: Array<{ offset: number; text: string }> = [];
  const re = /\bon(?:MouseEnter|PointerEnter|MouseOver)\s*=\s*\{/g;
  for (let m; (m = re.exec(code)) !== null;) {
    const expr = braceExpression(code, m.index + m[0].length - 1);
    let body = expr;
    // A bare reference (`onEnter`, `handlers.onEnter`, `this.onEnter`) is
    // resolved to the local function of that name.
    const ref = /^\s*(?:this\.)?([A-Za-z_$][\w$]*)(?:\.([A-Za-z_$][\w$]*))?\s*$/.exec(expr);
    if (ref) body += '\n' + localFunctionBody(code, ref[2] ?? ref[1]);
    // An arrow that only calls a local function (`() => onEnter()`) is resolved too.
    for (const call of expr.matchAll(/\b([A-Za-z_$][\w$]*)\s*\(/g)) {
      if (!/^(?:set|open|expand|show)/.test(call[1])) body += '\n' + localFunctionBody(code, call[1]);
    }
    // Hover tooltips are allowed (W6): a tooltip store's show/open is not an opener.
    const probe = (ref ? `${ref[2] ?? ref[1]}()\n${body}` : body).replace(TOOLTIP_CALL_RE, '');
    if (OPENER_RE.test(probe)) {
      found.push({ offset: m.index, text: code.slice(m.index, m.index + 120).split('\n')[0].trim() });
    }
  }
  return found;
}

/**
 * Local JSX names of the Close icon in one file: a default import from
 * `@mui/icons-material/Close` (and its Rounded / Outlined / Sharp / TwoTone
 * variants), or a named import `Close…` (optionally `as X`) from `@mui/icons-material`.
 */
export function closeIconNames(code: string): string[] {
  const names = new Set<string>();
  for (const m of code.matchAll(/import\s+([A-Za-z_$][\w$]*)\s+from\s*['"]@mui\/icons-material\/Close(?:Rounded|Outlined|Sharp|TwoTone)?['"]/g)) {
    names.add(m[1]);
  }
  for (const m of code.matchAll(/import\s*\{([^}]*)\}\s*from\s*['"]@mui\/icons-material['"]/g)) {
    for (const spec of m[1].split(',')) {
      const s = /^\s*(?:type\s+)?(Close(?:Rounded|Outlined|Sharp|TwoTone)?)(?:\s+as\s+([A-Za-z_$][\w$]*))?\s*$/.exec(spec);
      if (s) names.add(s[2] ?? s[1]);
    }
  }
  return [...names];
}

/** True for a file whose Close icon import exists. */
function importsCloseIcon(code: string): boolean {
  return closeIconNames(code).length > 0;
}

/** Icon-only controls an X is built from. Text controls (`Button`, `MenuItem`) carry their own visible name. */
const ICON_CONTROL_RE = /<(IconButton|button|Fab|ToggleButton|ButtonBase)\b/g;

/** A JSX attribute's value in an opening tag: literal string, `{expression}`, or absent. */
type AttrValue = { kind: 'literal'; value: string; offset: number } | { kind: 'expr'; value: string; offset: number } | null;

/** The value of attribute `name` in the opening-tag text `tag` (offsets relative to `tag`). */
function attrValue(tag: string, name: string): AttrValue {
  const esc = name.replace(/[-]/g, '\\-');
  const m = new RegExp(`(?:^|\\s)${esc}\\s*=\\s*`).exec(tag);
  if (!m) return null;
  const at = m.index + m[0].length;
  const offset = m.index + m[0].indexOf(name);
  const q = tag[at];
  if (q === '"' || q === '\'') {
    const end = tag.indexOf(q, at + 1);
    return { kind: 'literal', value: tag.slice(at + 1, end < 0 ? undefined : end), offset };
  }
  if (q === '{') {
    const expr = braceExpression(tag, at).trim();
    // `{'Close'}`, `{"Close"}` and a template without substitutions are literals too.
    const lit = /^(['"`])([^'"`$]*)\1$/.exec(expr);
    return lit ? { kind: 'literal', value: lit[2], offset } : { kind: 'expr', value: expr, offset };
  }
  return null;
}

/**
 * W12 at the control: every icon-only control that renders the Close icon is an
 * X. Its accessible name must be exactly "Close" ("Dismiss…" on banners and
 * notices, through the file's `xLabels` exception). The name is the control's
 * `aria-label`, or — when it has none — the string `title` of a `<Tooltip>`
 * that wraps it directly (MUI copies a string title into `aria-label`). A
 * missing name, a name that cannot be read statically, and a wrapping
 * Tooltip's string title other than the name are findings.
 *
 * An icon that is not inside an icon-only control (a `startIcon` of a text
 * `Button`, a Chip's `deleteIcon`, a decorative icon) is not an X.
 */
function closeControlLabels(code: string): Array<{ offset: number; text: string }> {
  const names = closeIconNames(code);
  if (!names.length) return [];
  const out: Array<{ offset: number; text: string }> = [];
  const seen = new Set<number>();
  const iconRe = new RegExp(`<(?:${names.map((n) => n.replace(/[$]/g, '\\$')).join('|')})\\b`, 'g');
  const controls = [...code.matchAll(ICON_CONTROL_RE)].map((m) => ({ start: m.index ?? 0, name: m[1] }));
  for (const icon of code.matchAll(iconRe)) {
    const at = icon.index ?? 0;
    // The nearest control opened before the icon and not closed in between.
    let control: { start: number; end: number; name: string } | null = null;
    for (let i = controls.length - 1; i >= 0; i--) {
      const c = controls[i];
      if (c.start >= at) continue;
      const end = openingTagEnd(code, c.start);
      if (end > at) break; // the icon sits INSIDE the opening tag (`startIcon={…}`): not an X
      if (code[end - 2] === '/') continue; // self-closing control
      if (code.slice(end, at).includes(`</${c.name}`)) break; // closed before the icon
      control = { start: c.start, end, name: c.name };
      break;
    }
    if (!control || seen.has(control.start)) continue;
    seen.add(control.start);
    const tag = code.slice(control.start, control.end);
    // A Tooltip that wraps the control directly: `<Tooltip …>` then only whitespace (or `{`).
    const before = code.slice(0, control.start);
    const tipStart = before.lastIndexOf('<Tooltip');
    let tip: AttrValue = null;
    let tipOffset = -1;
    if (tipStart >= 0) {
      const tipEnd = openingTagEnd(code, tipStart);
      if (tipEnd <= control.start && /^[\s{(]*$/.test(code.slice(tipEnd, control.start))) {
        tip = attrValue(code.slice(tipStart, tipEnd), 'title');
        tipOffset = tipStart;
      }
    }
    const label = attrValue(tag, 'aria-label');
    if (label?.kind === 'expr') {
      out.push({ offset: control.start + label.offset, text: `aria-label={${label.value.slice(0, 60)}}` });
    } else if (label?.kind === 'literal') {
      if (label.value !== 'Close') out.push({ offset: control.start + label.offset, text: `aria-label="${label.value}"` });
    } else if (tip?.kind !== 'literal') {
      out.push({ offset: control.start, text: `<${control.name}> with a Close icon and no aria-label` });
    }
    // The Tooltip's wording follows the X (W12), whatever carries the name.
    if (tip?.kind === 'literal' && tip.value !== 'Close') {
      out.push({ offset: tipOffset, text: `Tooltip title="${tip.value}"` });
    }
  }
  return out;
}

/**
 * Offsets of hand-built fixed windows in a file that renders a Close icon: every
 * `position: 'fixed'` counts on its own (W1), so a second hand-built window in a
 * file the inventory already lists is one more finding, not the same one.
 */
function fixedPositions(code: string): number[] {
  return [...code.matchAll(/position\s*:\s*['"]fixed['"]/g)].map((m) => m.index ?? 0);
}

/**
 * Whether a `<FloatingPanel` opening tag supplies `panelId` (W11): ONLY an
 * explicit `panelId=` prop of the tag itself counts. No spread counts — neither
 * `{...props}` nor an object literal (`{...{ panelId: 'x' }}`, Codex re-check
 * N2): a literal spread does not resolve which top-level prop it sets
 * (`{...{ options: { panelId: 'x' } }}` would pass), and an id written there is
 * not a `panelId=` literal, so {@link panelIdLiterals} would miss a duplicate.
 * Every attribute value (`{…}`, `"…"`) is blanked first, so a `panelId=` inside
 * an expression or a string is not a prop of the tag.
 */
function tagHasPanelId(tag: string): boolean {
  let top = '';
  for (let i = 0; i < tag.length; i++) {
    const c = tag[i];
    if (c === '{') {
      const inner = braceExpression(tag, i);
      top += ' '.repeat(inner.length + 2);
      i += inner.length + 1;
    } else if (c === '"' || c === '\'') {
      const close = tag.indexOf(c, i + 1);
      const end = close < 0 ? tag.length - 1 : close;
      top += ' '.repeat(end - i + 1);
      i = end;
    } else {
      top += c;
    }
  }
  return /\spanelId\s*=/.test(top);
}

/** All findings of one source file. `rel` is the repo-relative path. */
export function scanSource(rel: string, text: string): WindowConceptFinding[] {
  const code = stripComments(text);
  const base = rel.split('/').pop() ?? rel;
  const shell = SHELL_FILES.has(base);
  const out: WindowConceptFinding[] = [];
  const add = (kind: WindowConceptKind, offset: number, snippet: string) =>
    out.push({ file: rel, kind, line: lineAt(code, offset), text: snippet });

  if (base !== 'RvDialog.tsx') {
    for (const m of code.matchAll(/<Dialog\b/g)) add('dialogs', m.index ?? 0, '<Dialog');
    for (const m of code.matchAll(/<Modal\b/g)) add('modals', m.index ?? 0, '<Modal');
  }
  if (!shell) {
    for (const h of hoverOpeners(code)) add('hoverOpeners', h.offset, h.text);
    if (importsCloseIcon(code)) {
      for (const at of fixedPositions(code)) add('fixedPaperWithClose', at, "position: 'fixed' + Close icon");
    }
  }
  // W12, two ways that meet at the label: every control with a Close icon, and
  // every close-ish label on any control (an X drawn as text or another icon).
  // A label both ways report counts once.
  const labelled = new Set<number>();
  if (!shell) {
    for (const c of closeControlLabels(code)) {
      labelled.add(c.offset);
      add('xLabels', c.offset, c.text);
    }
  }
  for (const m of text.matchAll(CLOSE_LABEL_RE)) {
    const label = m[2];
    if (label === 'Close' || labelled.has(m.index ?? 0)) continue;
    // Comments are not code: only count labels that survived the blanking.
    if (code.slice(m.index ?? 0, (m.index ?? 0) + 10) !== text.slice(m.index ?? 0, (m.index ?? 0) + 10)) continue;
    add('xLabels', m.index ?? 0, `aria-label="${label}"`);
  }
  for (const m of code.matchAll(/<FloatingPanel\b/g)) {
    const start = m.index ?? 0;
    const tag = code.slice(start, openingTagEnd(code, start));
    if (!tagHasPanelId(tag)) add('missingPanelId', start, '<FloatingPanel without panelId');
  }
  // plan-2578 fix 10: window-like surfaces without an X (W1/W4).
  if (!shell) {
    for (const m of code.matchAll(ARIA_MODAL_TRUE_RE)) add('handBuiltModal', m.index ?? 0, 'aria-modal (hand-built modal)');
    for (const m of code.matchAll(/<Popover\b/g)) {
      const start = m.index ?? 0;
      if (ROLE_DIALOG_RE.test(code.slice(start, openingTagEnd(code, start)))) add('popoverDialog', start, "<Popover role 'dialog'");
    }
  }
  return out;
}

/**
 * `panelId="x"` / `panelId={'x'}` props of one file — the places a window DEFINES its
 * id. Object keys (`{ panelId: 'x' }` in a command's arguments, a schema's
 * `panelId: 'string'`) refer to an id and are not definitions.
 *
 * A prop that names a constant of the SAME file is resolved (plan-2578 fix 11,
 * Codex N12 — about a dozen windows write their id once as a constant for the
 * opener and the panel): `panelId={NAME}` with `const NAME = 'x'`, and
 * `panelId={OBJ.panelId}` with `const OBJ = { panelId: 'x', … }`. Anything else
 * (a prop, an import, a computed id) is not a definition this file makes and is
 * left out, as before.
 */
export function panelIdLiterals(rel: string, text: string): PanelIdLiteral[] {
  const code = stripComments(text);
  const out: PanelIdLiteral[] = [];
  const re = /\bpanelId\s*=\s*(?:\{\s*)?(?:(['"])([^'"]+)\1|([A-Za-z_$][\w$]*)(\s*\.\s*panelId)?\s*\})/g;
  for (const m of code.matchAll(re)) {
    const id = m[2] ?? (m[3] ? panelIdConstant(code, m[3], !!m[4]) : undefined);
    if (id !== undefined) out.push({ id, file: rel, line: lineAt(code, m.index ?? 0) });
  }
  return out;
}

/** The string a same-file `const` gives a panelId: the constant itself, or its object's `panelId` key. */
function panelIdConstant(code: string, name: string, member: boolean): string | undefined {
  const esc = name.replace(/\$/g, '\\$');
  const re = member
    ? new RegExp(`\\bconst\\s+${esc}\\b[^=]*=\\s*\\{[^}]*?\\bpanelId\\s*:\\s*(['"])([^'"]+)\\1`)
    : new RegExp(`\\bconst\\s+${esc}\\b\\s*(?::[^=]+)?=\\s*(['"])([^'"]+)\\1`);
  return re.exec(code)?.[2];
}

/** Ids that appear in more than one place — a geometry key may never be shared (W11). */
export function duplicatePanelIds(literals: readonly PanelIdLiteral[]): Record<string, string[]> {
  const by = new Map<string, string[]>();
  for (const l of literals) {
    const list = by.get(l.id) ?? [];
    list.push(`${l.file}:${l.line}`);
    by.set(l.id, list);
  }
  return Object.fromEntries([...by].filter(([, v]) => v.length > 1));
}

/** Every `.ts`/`.tsx` below `dir` (no `.d.ts`), as repo-relative forward-slash paths from `root`. */
export function listSourceFiles(root: string, dir = 'src'): string[] {
  const out: string[] = [];
  const walk = (abs: string) => {
    for (const name of readdirSync(abs)) {
      if (name === 'node_modules') continue;
      const p = join(abs, name);
      if (statSync(p).isDirectory()) walk(p);
      else if (/\.tsx?$/.test(name) && !/\.d\.ts$/.test(name)) out.push(relative(root, p).replace(/\\/g, '/'));
    }
  };
  walk(join(root, dir));
  return out.sort();
}

/**
 * Drop the findings a named exception covers. An `xLabels` exception marks a
 * banner or notice file (W12): only its "Dismiss…" labels are allowed, any other
 * non-"Close" label there still counts. Every other kind is exempt per file.
 */
export function applyExceptions(
  findings: readonly WindowConceptFinding[],
  exceptions: readonly WindowConceptException[],
): WindowConceptFinding[] {
  const skip = new Set(exceptions.map((e) => `${e.file}\u0000${e.kind}`));
  return findings.filter((f) => {
    if (!skip.has(`${f.file}\u0000${f.kind}`)) return true;
    return f.kind === 'xLabels' && !/^(?:aria-label|Tooltip title)="Dismiss/.test(f.text);
  });
}

/** Scan a whole tree; `exceptions` are applied (see {@link applyExceptions}). */
export function scanTree(
  root: string,
  exceptions: readonly WindowConceptException[] = [],
  dir = 'src',
): { findings: WindowConceptFinding[]; panelIds: PanelIdLiteral[] } {
  const findings: WindowConceptFinding[] = [];
  const panelIds: PanelIdLiteral[] = [];
  for (const rel of listSourceFiles(root, dir)) {
    const text = readFileSync(join(root, rel), 'utf8');
    findings.push(...scanSource(rel, text));
    panelIds.push(...panelIdLiterals(rel, text));
  }
  return { findings: applyExceptions(findings, exceptions), panelIds };
}

/** Exceptions that name a file the tree no longer has, or a kind the file no longer trips. */
export function staleExceptions(
  root: string,
  exceptions: readonly WindowConceptException[],
): WindowConceptException[] {
  return exceptions.filter((e) => {
    let text: string;
    try { text = readFileSync(join(root, e.file), 'utf8'); } catch { return true; }
    return !scanSource(e.file, text).some((f) => f.kind === e.kind);
  });
}

/** Findings folded to the inventory shape, sorted by file then kind. */
export function countByFileKind(findings: readonly WindowConceptFinding[]): WindowConceptInventoryEntry[] {
  const by = new Map<string, WindowConceptInventoryEntry>();
  for (const f of findings) {
    const key = `${f.file}\u0000${f.kind}`;
    const e = by.get(key) ?? { file: f.file, kind: f.kind, count: 0 };
    e.count++;
    by.set(key, e);
  }
  return [...by.values()].sort((a, b) => a.file.localeCompare(b.file) || a.kind.localeCompare(b.kind));
}

/**
 * Compare the measured state with the inventory.
 * `grown`: a (file, kind) with more findings than listed — a NEW violation, also
 * in a file that is already listed. `stale`: fewer than listed — the entry must
 * be lowered or removed (the inventory only shrinks).
 */
export function inventoryDrift(
  entries: readonly WindowConceptInventoryEntry[],
  findings: readonly WindowConceptFinding[],
): {
  grown: Array<{ file: string; kind: WindowConceptKind; listed: number; actual: number; lines: number[] }>;
  stale: Array<{ file: string; kind: WindowConceptKind; listed: number; actual: number }>;
} {
  const actual = countByFileKind(findings);
  const listed = new Map(entries.map((e) => [`${e.file}\u0000${e.kind}`, e.count]));
  const measured = new Map(actual.map((e) => [`${e.file}\u0000${e.kind}`, e.count]));
  const grown = actual
    .filter((e) => e.count > (listed.get(`${e.file}\u0000${e.kind}`) ?? 0))
    .map((e) => ({
      file: e.file, kind: e.kind, listed: listed.get(`${e.file}\u0000${e.kind}`) ?? 0, actual: e.count,
      lines: findings.filter((f) => f.file === e.file && f.kind === e.kind).map((f) => f.line),
    }));
  const stale = entries
    .filter((e) => (measured.get(`${e.file}\u0000${e.kind}`) ?? 0) < e.count)
    .map((e) => ({ file: e.file, kind: e.kind, listed: e.count, actual: measured.get(`${e.file}\u0000${e.kind}`) ?? 0 }));
  return { grown, stale };
}

// ─── W4: forced dialogs ───────────────────────────────────────────────

export const FORCED_REASONS = ['terms', 'running-operation', 'blocking-gate'] as const;

export interface ForcedReasonUsage {
  file: string;
  line: number;
  /** The reason literals the `forcedReason` expression names; `[]` when none is readable. */
  reasons: string[];
}

/**
 * Every `forcedReason=` prop of one file (comments blanked) with the reason
 * literals its expression names (`"terms"`, `{busy ? 'running-operation' : undefined}`).
 * `RvDialog.tsx` declares the prop and is not a use.
 */
export function forcedReasonUsages(rel: string, text: string): ForcedReasonUsage[] {
  if (rel.endsWith('/RvDialog.tsx')) return [];
  const code = stripComments(text);
  const out: ForcedReasonUsage[] = [];
  for (const m of code.matchAll(/\bforcedReason\s*=(?!=)\s*/g)) {
    const at = (m.index ?? 0) + m[0].length;
    const q = code[at];
    let expr = '';
    if (q === '"' || q === '\'') expr = code.slice(at, code.indexOf(q, at + 1) + 1);
    else if (q === '{') expr = braceExpression(code, at);
    const reasons = [...expr.matchAll(/(['"`])([a-z-]+)\1/g)].map((r) => r[2]);
    out.push({ file: rel, line: lineAt(code, m.index ?? 0), reasons });
  }
  return out;
}

/** {@link forcedReasonUsages} over a tree. */
export function scanForcedReasons(root: string, dir = 'src'): ForcedReasonUsage[] {
  return listSourceFiles(root, dir).flatMap((rel) => forcedReasonUsages(rel, readFileSync(join(root, rel), 'utf8')));
}

/**
 * W4: every forced state in the code is listed in the fixture's `forcedDialogs`
 * (file + state + reason), and every listed state still exists. Compared per
 * file and reason by count: one more `forcedReason` in a listed file is
 * `unlisted`, a listed state the code no longer has is `stale`. A use whose
 * reason is not a readable literal from {@link FORCED_REASONS} is `unreadable` —
 * the list must stay checkable from the source.
 */
export function forcedDialogDrift(
  entries: ReadonlyArray<{ file: string; state: string; reason: string }>,
  usages: readonly ForcedReasonUsage[],
): {
  unlisted: Array<{ file: string; reason: string; listed: number; actual: number }>;
  stale: Array<{ file: string; reason: string; listed: number; actual: number }>;
  unreadable: Array<{ file: string; line: number }>;
} {
  const key = (file: string, reason: string) => `${file}\u0000${reason}`;
  const split = (k: string) => { const [file, reason] = k.split('\u0000'); return { file, reason }; };
  const listed = new Map<string, number>();
  for (const e of entries) listed.set(key(e.file, e.reason), (listed.get(key(e.file, e.reason)) ?? 0) + 1);
  const actual = new Map<string, number>();
  const unreadable: Array<{ file: string; line: number }> = [];
  for (const u of usages) {
    const known = u.reasons.filter((r) => (FORCED_REASONS as readonly string[]).includes(r));
    if (!known.length || known.length !== u.reasons.length) unreadable.push({ file: u.file, line: u.line });
    for (const r of new Set(known)) actual.set(key(u.file, r), (actual.get(key(u.file, r)) ?? 0) + 1);
  }
  const unlisted = [...actual].filter(([k, n]) => n > (listed.get(k) ?? 0))
    .map(([k, n]) => ({ ...split(k), listed: listed.get(k) ?? 0, actual: n }));
  const stale = [...listed].filter(([k, n]) => n > (actual.get(k) ?? 0))
    .map(([k, n]) => ({ ...split(k), listed: n, actual: actual.get(k) ?? 0 }));
  return { unlisted, stale, unreadable };
}

// ─── W8: Escape consumers ─────────────────────────────────────────────

export const ESCAPE_CONSUMER_CLASSES: readonly EscapeConsumerClass[] = ['local', 'gesture', 'scene', 'meta'];

/** `'Escape'` / `"Escape"` literals in the code of one file (comments blanked), with line numbers. */
export function escapeLiterals(text: string): number[] {
  const code = stripComments(text);
  return [...code.matchAll(/['"]Escape['"]/g)].map((m) => lineAt(code, m.index ?? 0));
}

/** Every file of the tree with Escape literals: `{ file → lines }`. The stack itself is not a consumer. */
export function scanEscapeConsumers(root: string, dir = 'src'): Record<string, number[]> {
  const out: Record<string, number[]> = {};
  for (const rel of listSourceFiles(root, dir)) {
    if (rel.endsWith('/window-stack.ts')) continue;
    const lines = escapeLiterals(readFileSync(join(root, rel), 'utf8'));
    if (lines.length) out[rel] = lines;
  }
  return out;
}

/**
 * Compare the measured Escape consumers with the classified list. `unclassified`:
 * a file with more literals than classified (a NEW consumer, also in a listed file)
 * — red until it is classified by plan. `stale`: fewer than listed — lower or remove.
 */
export function escapeConsumerDrift(
  entries: readonly EscapeConsumerEntry[],
  measured: Readonly<Record<string, number[]>>,
): {
  unclassified: Array<{ file: string; listed: number; actual: number; lines: number[] }>;
  stale: Array<{ file: string; listed: number; actual: number }>;
} {
  const listed = new Map(entries.map((e) => [e.file, e.count]));
  const unclassified = Object.entries(measured)
    .filter(([file, lines]) => lines.length > (listed.get(file) ?? 0))
    .map(([file, lines]) => ({ file, listed: listed.get(file) ?? 0, actual: lines.length, lines }));
  const stale = entries
    .filter((e) => (measured[e.file]?.length ?? 0) < e.count)
    .map((e) => ({ file: e.file, listed: e.count, actual: measured[e.file]?.length ?? 0 }));
  return { unclassified, stale };
}

/** Offset of the `{` that opens the innermost block around `at` (comments blanked), -1 at top level. */
function enclosingBrace(code: string, at: number): number {
  let depth = 0;
  for (let i = at - 1; i >= 0; i--) {
    const c = code[i];
    if (c === '}') depth++;
    else if (c === '{') {
      if (depth === 0) return i;
      depth--;
    }
  }
  return -1;
}

/** Control-flow keywords whose `(…) {` is a block, not a function. */
const BLOCK_KEYWORDS = new Set(['if', 'for', 'while', 'switch', 'catch', 'with', 'else', 'do', 'try', 'finally']);

/**
 * Whether the `{` at `open` starts a handler scope: a function body (arrow,
 * `function`, method) or a JSX attribute expression (`onKeyDown={…}`).
 */
function opensHandlerScope(code: string, open: number): boolean {
  const before = code.slice(Math.max(0, open - 400), open).replace(/\s+$/, '');
  if (/=>$/.test(before)) return true;                     // (e) => {
  if (/[\w$-]+=$/.test(before)) return true;               // onKeyDown={…}
  if (!before.endsWith(')') && !/\)\s*:\s*[^(){};=]+$/.test(before)) return false;
  // `name(…) {` or `name(…): T {` — the name decides: a keyword is a block.
  let depth = 0;
  let i = before.lastIndexOf(')');
  for (; i >= 0; i--) {
    if (before[i] === ')') depth++;
    else if (before[i] === '(') { depth--; if (depth === 0) break; }
  }
  if (i < 0) return false;
  const name = /([A-Za-z_$][\w$]*)\s*$/.exec(before.slice(0, i));
  return !!name && !BLOCK_KEYWORDS.has(name[1]);
}

/** Statement starts after a line break that end a concise arrow body without `;` (ASI). */
const STATEMENT_START_RE = /^\s*(?:const|let|var|function|class|return|if|for|while|switch|try|do|export|import)\b/;

/**
 * The concise body (no braces) of the arrow function the literal at `at` sits
 * in — `const onKey = e => e.key === 'Escape' && close()` — or `null` when the
 * nearest enclosing construct is a `{…}` block or a statement boundary comes
 * first (Codex re-check N3: without braces the brace walk would fall back to
 * the component body and borrow a sibling handler's evidence).
 *
 * Walks back from the literal at its own nesting level: groups passed over
 * (`(…)`, `[…]`, `{…}`) are skipped, a `(` / `[` that encloses the literal is
 * stepped out of, a `{` that encloses it or a `;` ends the search, and the
 * first `=>` found at that level is the arrow whose body holds the literal.
 * The body then runs forward from the `=>` to the first `;` or `,` at its
 * level, a closer that leaves it, or a line break before a new statement.
 */
function conciseArrowBodyOf(code: string, at: number): string | null {
  let depth = 0;
  let arrow = -1;
  for (let i = at - 1; i >= 0; i--) {
    const c = code[i];
    if (c === '\'' || c === '"' || c === '`') {
      // Skip a string literal backwards: its brackets and semicolons are text.
      i--;
      while (i >= 0 && !(code[i] === c && code[i - 1] !== '\\')) i--;
      continue;
    }
    if (c === ')' || c === ']' || c === '}') { depth++; continue; }
    if (c === '(' || c === '[') { if (depth > 0) depth--; continue; }
    if (c === '{') { if (depth > 0) { depth--; continue; } return null; }
    if (depth > 0) continue;
    if (c === ';') return null;
    if (c === '>' && code[i - 1] === '=') { arrow = i + 1; break; }
  }
  if (arrow < 0) return null;
  return code.slice(arrow, conciseBodyEnd(code, arrow, at));
}

/**
 * End (exclusive) of a concise arrow body that starts at `arrow` (just after
 * its `=>`): the first `;` or `,` at its level, a closer that leaves it, or a
 * line break before a new statement once past `after`.
 */
function conciseBodyEnd(code: string, arrow: number, after: number): number {
  let depth = 0;
  for (let i = arrow; i < code.length; i++) {
    const c = code[i];
    if (c === '\'' || c === '"' || c === '`') {
      const q = c;
      i++;
      while (i < code.length && code[i] !== q) { if (code[i] === '\\') i++; i++; }
      continue;
    }
    if (c === '(' || c === '[' || c === '{') { depth++; continue; }
    if (c === ')' || c === ']' || c === '}') {
      if (depth === 0) return i;
      depth--;
      continue;
    }
    if (depth > 0) continue;
    if (c === ';' || c === ',') return i;
    if (c === '\n' && i > after && STATEMENT_START_RE.test(code.slice(i, i + 40))) return i;
  }
  return code.length;
}

/**
 * The handler scope with every NESTED function blanked (Codex P3-5): an arrow
 * (braced or concise), a `function` expression or a method inside the handler.
 * Such a callback runs at another time, if at all, so its `preventDefault()`
 * is not evidence for the Escape the handler takes:
 * `if (e.key === 'Escape') close(); const other = () => e.preventDefault();`
 * proves nothing. The scope never contains its own opener (a concise body
 * starts after its `=>`, a braced one inside its `{`), and it is the innermost
 * function around the literal, so no blanked function holds the literal.
 * Control-flow blocks (`if (…) { … }`) are not functions and stay.
 */
function withoutNestedFunctions(scope: string): string {
  const out = scope.split('');
  const blank = (from: number, to: number) => {
    for (let k = from; k < Math.min(to, out.length); k++) if (out[k] !== '\n') out[k] = ' ';
  };
  for (let i = 0; i < scope.length; i++) {
    const c = scope[i];
    if (c === '\'' || c === '"' || c === '`') {
      const q = c;
      i++;
      while (i < scope.length && scope[i] !== q) { if (scope[i] === '\\') i++; i++; }
      continue;
    }
    if (c === '=' && scope[i + 1] === '>') {
      let j = i + 2;
      while (j < scope.length && /\s/.test(scope[j])) j++;
      const end = scope[j] === '{'
        ? j + braceExpression(scope, j).length + 2
        : conciseBodyEnd(scope, i + 2, i + 2);
      blank(i + 2, end);
      i = end - 1;
      continue;
    }
    if (c === '{' && opensNestedFunction(scope, i)) {
      const end = i + braceExpression(scope, i).length + 2;
      blank(i, end);
      i = end - 1;
    }
  }
  return out.join('');
}

/** A `{` that opens a function or method body (`function f(…) {`, `m(…) {`), not a JSX attribute or a block. */
function opensNestedFunction(code: string, open: number): boolean {
  const before = code.slice(Math.max(0, open - 400), open).replace(/\s+$/, '');
  if (/[\w$-]+=$/.test(before)) return false; // a JSX attribute / assigned object literal, not a function
  return opensHandlerScope(code, open);
}

/**
 * The handler a literal sits in: the innermost enclosing function — a concise
 * arrow body ({@link conciseArrowBodyOf}), a function body or a JSX attribute
 * expression — as text. `null` when the literal is at module level (a shared
 * constant): no handler, so no evidence can belong to it.
 */
function handlerScopeOf(code: string, at: number): string | null {
  const concise = conciseArrowBodyOf(code, at);
  if (concise !== null) return concise;
  for (let open = enclosingBrace(code, at); open >= 0; open = enclosingBrace(code, open)) {
    if (opensHandlerScope(code, open)) return braceExpression(code, open);
  }
  return null;
}

/** A `meta` literal is a value in a descriptor (`shortcut: 'Escape'`, `['Escape', …]`), never compared. */
function isDescriptorValue(code: string, at: number, length: number): boolean {
  const before = code.slice(Math.max(0, at - 40), at);
  const after = code.slice(at + length, at + length + 8);
  if (/(?:[!=]==?|\bcase)\s*$/.test(before) || /^\s*[!=]==?/.test(after)) return false;
  return /(?:[:[,]|\?\?|\|\|)\s*$/.test(before);
}

/**
 * Evidence problems of ONE file for its class, literal by literal (Codex P2-7):
 * the evidence must sit in the handler that holds the `'Escape'` literal, not
 * anywhere in the file. `local` — that handler calls `preventDefault()`;
 * `gesture` — it consumes the key (`preventDefault` / `stopPropagation` /
 * `stopImmediatePropagation`); `scene` — it asks `isEscapeClaimed(…)`; `meta` —
 * the literal is a descriptor value (a shortcut label), never a comparison. A
 * literal outside any handler (a module-level constant) is a problem for every
 * class but `meta`.
 */
export function escapeEvidenceProblems(file: string, text: string, cls: EscapeConsumerClass): string[] {
  const code = stripComments(text);
  const problems: string[] = [];
  for (const m of code.matchAll(/['"]Escape['"]/g)) {
    const at = m.index ?? 0;
    const where = `${file}:${lineAt(code, at)}`;
    if (cls === 'meta') {
      if (!isDescriptorValue(code, at, m[0].length)) problems.push(`${where}: "meta" literal is not a descriptor value`);
      continue;
    }
    const handler = handlerScopeOf(code, at);
    if (handler === null) { problems.push(`${where}: "${cls}" literal outside any handler`); continue; }
    // Only the handler's own statements count, never a callback nested in it (Codex P3-5).
    const scope = withoutNestedFunctions(handler);
    const ok = cls === 'local' ? /\.preventDefault\(\)/.test(scope)
      : cls === 'gesture' ? /\.(?:preventDefault|stopPropagation|stopImmediatePropagation)\(\)/.test(scope)
        : /\bisEscapeClaimed\(/.test(scope);
    if (!ok) problems.push(`${where}: class "${cls}" without its evidence in the handler`);
  }
  return problems;
}

/** {@link escapeEvidenceProblems} for every classified file of a tree. */
export function escapeClassProblems(root: string, entries: readonly EscapeConsumerEntry[]): string[] {
  const problems: string[] = [];
  for (const e of entries) {
    let text: string;
    try { text = readFileSync(join(root, e.file), 'utf8'); } catch { problems.push(`${e.file}: missing`); continue; }
    problems.push(...escapeEvidenceProblems(e.file, text, e.class));
  }
  return problems;
}
