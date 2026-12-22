// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2578 §9.1 — the window-concept guard (contract `contract-ui-surfaces.md`,
 * section "Windows": W1 one shell per window class, W4 dialogs with an X,
 * W6 nothing opens on hover, W11 a fixed `panelId`, W12 the word "Close").
 *
 * A source scan of `src/` (helper `tests/helpers/window-concept-scan.ts`) against
 * the inventory `tests/fixtures/window-concept-inventory.json`:
 *
 *  - every finding must be covered by an inventory entry of the same file and
 *    kind, with the same COUNT — one more violation in an already listed file is
 *    red, exactly like a violation in a new file;
 *  - an entry the tree no longer matches is red too ("stale"): lower or remove
 *    it, the inventory only shrinks;
 *  - named exceptions (the contract's list: full-screen overlays, the mobile
 *    sheet, the PDF child modal, banners and notices, the submenu of an open
 *    menu) must still match something, or they go;
 *  - `panelId` props are unique;
 *  - the permanent fixtures pin the heuristics (bad.tsx trips every kind with an
 *    exact count, good.tsx trips none).
 *
 * The Private sibling runs the same helper over its own tree with its own
 * inventory (`window-concept.private.node.test.ts` there).
 */

import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ESCAPE_CONSUMER_CLASSES, FORCED_REASONS, WINDOW_CONCEPT_KINDS, applyExceptions, countByFileKind, duplicatePanelIds,
  escapeClassProblems, escapeConsumerDrift, escapeEvidenceProblems, escapeLiterals, forcedDialogDrift,
  forcedReasonUsages, inventoryDrift, listSourceFiles, panelIdLiterals, scanEscapeConsumers, scanForcedReasons,
  scanSource, scanTree, staleExceptions, type WindowConceptInventory, type WindowConceptFinding,
} from './helpers/window-concept-scan';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const INVENTORY = JSON.parse(
  readFileSync(resolve(ROOT, 'tests/fixtures/window-concept-inventory.json'), 'utf8'),
) as WindowConceptInventory;

const { findings, panelIds } = scanTree(ROOT, INVENTORY.exceptions);
const drift = inventoryDrift(INVENTORY.entries, findings);
const escapes = scanEscapeConsumers(ROOT);
const escapeDrift = escapeConsumerDrift(INVENTORY.escapeConsumers, escapes);
const forcedUses = scanForcedReasons(ROOT);
/** `<RvDialog` uses in `src/` (comments are not blanked: a cheap liveness count only). */
const rvDialogUses = listSourceFiles(ROOT)
  .reduce((n, rel) => n + (readFileSync(resolve(ROOT, rel), 'utf8').match(/<RvDialog\b/g)?.length ?? 0), 0);

function fixture(name: 'bad.tsx' | 'good.tsx') {
  const rel = `tests/fixtures/window-concept/${name}`;
  const text = readFileSync(resolve(ROOT, rel), 'utf8');
  return { rel, text, findings: scanSource(rel, text) };
}

const byKind = (fs: readonly WindowConceptFinding[]) =>
  Object.fromEntries(countByFileKind(fs).map((e) => [e.kind, e.count]));

const grownOf = (kind: string) => drift.grown.filter((g) => g.kind === kind);

describe('window concept guard (plan-2578, ui-surfaces W1-W12)', () => {
  it('the scan is not silently empty', () => {
    // Since plan-2578 phase 3 the dialogs are RvDialogs (dozens) and the legacy
    // `<Dialog` count is zero, so the walk's liveness is read from the RvDialog
    // uses, the forced states and the panelIds instead; zero would mean it broke.
    expect(rvDialogUses).toBeGreaterThan(50);
    expect(forcedUses.length).toBeGreaterThan(5);
    expect(panelIds.length).toBeGreaterThan(10);
  });

  it('no <Dialog>/<Modal> outside RvDialog beyond the shrinking inventory (W1/W4)', () => {
    expect([...grownOf('dialogs'), ...grownOf('modals')]).toEqual([]);
  });

  it('after plan-2578 phase 3 no <Dialog>/<Modal> is left but the named exceptions (W1)', () => {
    expect(INVENTORY.entries.filter((e) => e.kind === 'dialogs' || e.kind === 'modals')).toEqual([]);
    // Only the Welcome overlay and the PDF child modal stay MUI Modals, by name.
    expect(INVENTORY.exceptions.filter((x) => x.kind === 'dialogs' || x.kind === 'modals').map((x) => x.file).sort())
      .toEqual(['src/core/hmi/WelcomeModal.tsx', 'src/core/hmi/pdf-viewer-store.tsx']);
    expect(findings.filter((f) => f.kind === 'dialogs' || f.kind === 'modals')).toEqual([]);
  });

  it('every forced dialog state is listed in forcedDialogs (file, state, reason), none is stale (W4)', () => {
    expect(forcedDialogDrift(INVENTORY.forcedDialogs, forcedUses)).toEqual({ unlisted: [], stale: [], unreadable: [] });
    for (const f of INVENTORY.forcedDialogs) {
      expect(FORCED_REASONS).toContain(f.reason);
      expect(f.state.length, f.file).toBeGreaterThan(5);
    }
  });

  it('the forced-dialog scan: listed per file and reason by count, unreadable reasons are red (W4)', () => {
    const rel = 'src/x/F.tsx';
    const uses = forcedReasonUsages(rel, [
      "const a = <RvDialog open forcedReason=\"terms\" />;",
      "const b = <RvDialog open onClose={c} forcedReason={busy ? 'running-operation' : undefined} />;",
      '// const c = <RvDialog open forcedReason="blocking-gate" />;',
      'const d = <RvDialog open onClose={c} forcedReason={reason} />;',
      'const e = forcedReason === undefined;',
    ].join('\n'));
    expect(uses.map((u) => [u.line, u.reasons])).toEqual([[1, ['terms']], [2, ['running-operation']], [4, []]]);
    const entry = (state: string, reason: string) => ({ file: rel, state, reason });
    expect(forcedDialogDrift([entry('terms gate', 'terms'), entry('busy run', 'running-operation')], uses))
      .toEqual({ unlisted: [], stale: [], unreadable: [{ file: rel, line: 4 }] });
    // One more forced state in a listed file is unlisted; a listed state the code lost is stale.
    expect(forcedDialogDrift([entry('terms gate', 'terms')], uses.slice(0, 2)).unlisted)
      .toEqual([{ file: rel, reason: 'running-operation', listed: 0, actual: 1 }]);
    expect(forcedDialogDrift([entry('terms gate', 'terms'), entry('gate', 'blocking-gate')], uses.slice(0, 1)).stale)
      .toEqual([{ file: rel, reason: 'blocking-gate', listed: 1, actual: 0 }]);
    // RvDialog itself declares the prop; it is not a use.
    expect(forcedReasonUsages('src/core/hmi/RvDialog.tsx', 'const x = <Dialog forcedReason="terms" />;')).toEqual([]);
  });

  it('no hover opener outside the named exceptions (hover menu, submenu, prefetch) (W6)', () => {
    expect(grownOf('hoverOpeners')).toEqual([]);
    // After plan-2578 phase 1 the inventory holds no hover opener at all.
    expect(INVENTORY.entries.filter((e) => e.kind === 'hoverOpeners')).toEqual([]);
  });

  it('no fixed-position paper with a close icon outside the shells and banners (W1)', () => {
    expect(grownOf('fixedPaperWithClose')).toEqual([]);
  });

  it('every window X is labelled "Close"; "Dismiss" only on banners (W12)', () => {
    expect(grownOf('xLabels')).toEqual([]);
  });

  it('no hand-built modal and no Popover posing as a dialog: a window-like surface without an X is red (W1/W4, plan-2578 fix 10)', () => {
    expect(grownOf('handBuiltModal')).toEqual([]);
    expect(grownOf('popoverDialog')).toEqual([]);
    // Thomas 2026-12-01 ("the USD window has no X"): the sweep left none behind — only named exceptions.
    expect(INVENTORY.entries.filter((e) => e.kind === 'handBuiltModal' || e.kind === 'popoverDialog')).toEqual([]);
  });

  it('every <FloatingPanel> carries a panelId (W11)', () => {
    expect(grownOf('missingPanelId')).toEqual([]);
  });

  it('panelId literals are unique (W11)', () => {
    expect(duplicatePanelIds(panelIds)).toEqual({});
  });

  it('a panelId given as a same-file constant is a definition too, so a duplicate through it is red (W11, plan-2578 fix 11)', () => {
    const rel = 'src/x/W.tsx';
    const text = [
      "const A_ID = 'a-id';",
      "export const B_WINDOW = { panelId: 'b-id', title: 'B' };",
      'export const W = () => <><FloatingPanel panelId={A_ID} /><FloatingPanel panelId={B_WINDOW.panelId} />'
        + '<FloatingPanel panelId={props.panelId} /><FloatingPanel panelId={imported} /></>;',
    ].join('\n');
    // A prop or an import is not a definition this file makes: left out.
    expect(panelIdLiterals(rel, text).map((p) => [p.id, p.line])).toEqual([['a-id', 3], ['b-id', 3]]);
    expect(Object.keys(duplicatePanelIds([...panelIdLiterals(rel, text), { id: 'b-id', file: 'src/y/Y.tsx', line: 1 }])))
      .toEqual(['b-id']);
    // The tree's same-file constants are seen; the DES clock id now lives in its shared opener module.
    expect(panelIds.find((p) => p.id === 'demo-drive-monitor')?.file).toBe('src/plugins/demo/DriveChartOverlay.tsx');
  });

  it('inventory entries are not stale (a clean file must leave the list)', () => {
    expect(drift.stale).toEqual([]);
  });

  it('every named exception still matches something', () => {
    expect(staleExceptions(ROOT, INVENTORY.exceptions)).toEqual([]);
  });

  it('the inventory is well-formed: known kinds, positive counts, one entry per file and kind', () => {
    const keys = INVENTORY.entries.map((e) => `${e.file}|${e.kind}`);
    expect(new Set(keys).size).toBe(keys.length);
    for (const e of INVENTORY.entries) {
      expect(WINDOW_CONCEPT_KINDS).toContain(e.kind);
      expect(e.count).toBeGreaterThan(0);
    }
    for (const x of INVENTORY.exceptions) {
      expect(WINDOW_CONCEPT_KINDS).toContain(x.kind);
      expect(x.reason.length).toBeGreaterThan(5);
    }
  });

  it('bad.tsx fixture trips every check with the exact count, good.tsx trips none', () => {
    const bad = fixture('bad.tsx');
    expect(byKind(bad.findings)).toEqual({
      dialogs: 2, modals: 1, hoverOpeners: 4, fixedPaperWithClose: 2, xLabels: 6, missingPanelId: 5,
      handBuiltModal: 2, popoverDialog: 1,
    });
    // The SoundSegment shape: `onMouseEnter={onEnter}` resolved one level deep.
    expect(bad.findings.some((f) => f.kind === 'hoverOpeners' && f.text.includes('{onEnter}'))).toBe(true);
    expect(Object.keys(duplicatePanelIds(panelIdLiterals(bad.rel, bad.text)))).toEqual(['dup-id']);

    const good = fixture('good.tsx');
    expect(good.findings).toEqual([]);
    expect(duplicatePanelIds(panelIdLiterals(good.rel, good.text))).toEqual({});
  });

  it('one more violation in an already listed file is red; one fewer is stale', () => {
    const bad = fixture('bad.tsx');
    const listed = countByFileKind(bad.findings);
    expect(inventoryDrift(listed, bad.findings)).toEqual({ grown: [], stale: [] });
    // An extra <Dialog in a file the inventory already names.
    const extra = scanSource(bad.rel, `${bad.text}\nexport const More = () => <Dialog open>x</Dialog>;\n`);
    const grown = inventoryDrift(listed, extra).grown;
    expect(grown.map((g) => [g.kind, g.listed, g.actual])).toEqual([['dialogs', 2, 3]]);
    // A fixed dialog: the entry must be lowered.
    const fewer = bad.findings.filter((f, i, all) => !(f.kind === 'dialogs' && all.findIndex((x) => x.kind === 'dialogs') === i));
    expect(inventoryDrift(listed, fewer).stale.map((s) => [s.kind, s.listed, s.actual])).toEqual([['dialogs', 2, 1]]);
  });

  it('hand-built fixed windows count one by one: a further one in a listed file is red (W1)', () => {
    const bad = fixture('bad.tsx');
    const listed = countByFileKind(bad.findings);
    // bad.tsx already holds two; a third in the same, already listed file grows the entry.
    const third = scanSource(bad.rel,
      `${bad.text}\nexport const Third = () => <div style={{ position: 'fixed' }}><CloseIcon /></div>;\n`);
    expect(inventoryDrift(listed, third).grown.map((g) => [g.kind, g.listed, g.actual]))
      .toEqual([['fixedPaperWithClose', 2, 3]]);
  });

  it('an X is found through its Close icon: missing, arbitrary, unreadable labels and Tooltip wording (W12)', () => {
    const bad = fixture('bad.tsx');
    expect(bad.findings.filter((f) => f.kind === 'xLabels').map((f) => f.text).sort()).toEqual([
      '<IconButton> with a Close icon and no aria-label',
      'Tooltip title="Close panel"',
      'aria-label="Close window"',
      'aria-label="Dismiss"',
      'aria-label="Shut"',
      'aria-label={label}',
    ]);
    // A named import with an alias is the same icon; a text button's startIcon is no X.
    const rel = 'src/x/Named.tsx';
    const named = [
      "import { Close as X } from '@mui/icons-material';",
      'const a = <IconButton aria-label="Close" onClick={f}><X /></IconButton>;',
      'const b = <IconButton aria-label="Close dialog" onClick={f}><X fontSize="small" /></IconButton>;',
      'const c = <Button startIcon={<X />} onClick={f}>Cancel</Button>;',
      'const d = <Tooltip title="Close"><IconButton onClick={f}><X /></IconButton></Tooltip>;',
    ].join('\n');
    expect(scanSource(rel, named).map((f) => [f.kind, f.text])).toEqual([['xLabels', 'aria-label="Close dialog"']]);
  });

  it('a spread hides no missing panelId; only an explicit panelId= prop counts (W11, Codex re-check N2)', () => {
    const rel = 'src/x/Spread.tsx';
    expect(scanSource(rel, '<FloatingPanel {...props} />').map((f) => f.kind)).toEqual(['missingPanelId']);
    expect(scanSource(rel, '<FloatingPanel {...props} title="x" />').map((f) => f.kind)).toEqual(['missingPanelId']);
    expect(scanSource(rel, '<FloatingPanel {...props} panelId="p" />')).toEqual([]);
    expect(scanSource(rel, '<FloatingPanel\n  title="x"\n  panelId={id}\n/>')).toEqual([]);
    // No object-literal spread counts: a nested `panelId` is no top-level prop, and a
    // spread id is no `panelId=` literal, so a duplicate would escape the uniqueness check.
    expect(scanSource(rel, "<FloatingPanel {...{ options: { panelId: 'x' } }} />").map((f) => f.kind)).toEqual(['missingPanelId']);
    expect(scanSource(rel, "<FloatingPanel {...{ title: 'x', panelId: 'p' }} />").map((f) => f.kind)).toEqual(['missingPanelId']);
    const dupSpread = "<FloatingPanel {...{ panelId: 'same' }} />\n<FloatingPanel {...{ panelId: 'same' }} />";
    expect(scanSource(rel, dupSpread).map((f) => f.kind)).toEqual(['missingPanelId', 'missingPanelId']);
    // `panelId=` inside an expression or a string is not a prop of the tag.
    expect(scanSource(rel, '<FloatingPanel title={(panelId = 1, "x")} />').map((f) => f.kind)).toEqual(['missingPanelId']);
    expect(scanSource(rel, '<FloatingPanel title=" panelId=x" />').map((f) => f.kind)).toEqual(['missingPanelId']);
  });

  it('a banner exception allows "Dismiss…" but never another non-"Close" label', () => {
    const rel = 'src/x/SomeBanner.tsx';
    const text = '<button aria-label="Dismiss warning" /><button aria-label="Close banner" />';
    const found = scanSource(rel, text);
    expect(found.map((f) => f.text)).toEqual(['aria-label="Dismiss warning"', 'aria-label="Close banner"']);
    const kept = applyExceptions(found, [{ file: rel, kind: 'xLabels', reason: 'W12: banner — Dismiss' }]);
    expect(kept.map((f) => f.text)).toEqual(['aria-label="Close banner"']);
  });

  it('every Escape consumer is classified; a new one is red until a plan classifies it (W8)', () => {
    expect(Object.keys(escapes).length).toBeGreaterThan(20); // the walk did not break
    expect(escapeDrift.unclassified).toEqual([]);
  });

  it('classified Escape consumers are not stale (the list only shrinks)', () => {
    expect(escapeDrift.stale).toEqual([]);
  });

  it('each Escape class carries its evidence: local/gesture consume the key, scene asks isEscapeClaimed', () => {
    expect(escapeClassProblems(ROOT, INVENTORY.escapeConsumers)).toEqual([]);
    const files = INVENTORY.escapeConsumers.map((e) => e.file);
    expect(new Set(files).size).toBe(files.length);
    for (const e of INVENTORY.escapeConsumers) {
      expect(ESCAPE_CONSUMER_CLASSES).toContain(e.class);
      expect(e.count).toBeGreaterThan(0);
      expect(e.note.length).toBeGreaterThan(5);
    }
    // The windows that moved onto the stack in plan-2578 phase 2 have no Escape literal left.
    for (const f of ['src/core/hmi/FloatingPanel.tsx', 'src/core/hmi/AnchoredPopover.tsx', 'src/core/hmi/SetPositionDialog.tsx',
      'src/core/hmi/SensorHistoryPanel.tsx', 'src/core/hmi/ConnectNoDataNotice.tsx', 'src/core/hmi/SoundSegment.tsx', 'src/core/hmi/SoundSegmentControls.tsx',
      // Codex P2-2 / P2-5: the hover menu and the snap picker are stack entries now.
      'src/core/hmi/HoverMenuLayer.tsx', 'src/plugins/snap-point/snap-point-controller.ts']) {
      expect(escapes[f], f).toBeUndefined();
    }
  });

  it('Escape evidence belongs to the handler that holds the literal, not to the file (W8, Codex P2-7)', () => {
    const f = 'src/x/A.tsx';
    const p = (cls: 'local' | 'gesture' | 'scene' | 'meta', text: string) => escapeEvidenceProblems(f, text, cls);
    // Positive: the evidence sits in the handler — function, arrow, JSX attribute, concise arrow, method.
    expect(p('local', "function onKey(e: KeyboardEvent) { if (e.key === 'Escape') { e.preventDefault(); close(); } }")).toEqual([]);
    expect(p('local', "const v = <input onKeyDown={(e) => { if (e.key === 'Escape') e.preventDefault(); }} />;")).toEqual([]);
    expect(p('local', "const v = <input onKeyDown={(e) => e.key === 'Escape' && e.preventDefault()} />;")).toEqual([]);
    expect(p('scene', "window.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !isEscapeClaimed(e)) leave(); });")).toEqual([]);
    expect(p('gesture', "class C {\n  onKey(e: KeyboardEvent): void {\n    if (e.key === 'Escape') { e.stopPropagation(); }\n  }\n}")).toEqual([]);
    expect(p('meta', "export const D = { id: 'selection.clear', shortcut: 'Escape', keys: ['Escape'] };")).toEqual([]);

    // Negative: unrelated evidence elsewhere in the file does not count.
    expect(p('local', "function other(e: KeyboardEvent) { e.preventDefault(); }\nfunction onKey(e: KeyboardEvent) { if (e.key === 'Escape') close(); }"))
      .toEqual(['src/x/A.tsx:2: class "local" without its evidence in the handler']);
    expect(p('scene', "function guard(e: KeyboardEvent) { return isEscapeClaimed(e); }\nwindow.addEventListener('keydown', (e) => { if (e.key === 'Escape') leave(); });"))
      .toEqual(['src/x/A.tsx:2: class "scene" without its evidence in the handler']);
    expect(p('gesture', "class C {\n  a(e: KeyboardEvent): void { e.stopPropagation(); }\n  onKey(e: KeyboardEvent): void {\n    switch (e.key) { case 'Escape': this.cancel(); break; }\n  }\n}"))
      .toEqual(['src/x/A.tsx:4: class "gesture" without its evidence in the handler']);
    // Negative: a shared Escape constant at module level belongs to no handler.
    expect(p('local', "const ESC = 'Escape';\nfunction onKey(e: KeyboardEvent) { if (e.key === ESC) { e.preventDefault(); } }"))
      .toEqual(['src/x/A.tsx:1: "local" literal outside any handler']);
    // Negative: a handler added to a `meta` file is not a descriptor value.
    expect(p('meta', "export const D = { shortcut: 'Escape' };\nconst onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') x(); };"))
      .toEqual(['src/x/A.tsx:2: "meta" literal is not a descriptor value']);
  });

  it('a concise arrow handler is its own scope: it never borrows a sibling handler\'s evidence (W8, Codex re-check N3)', () => {
    const f = 'src/x/A.tsx';
    const p = (cls: 'local' | 'gesture' | 'scene', text: string) => escapeEvidenceProblems(f, text, cls);
    // Negative fixture: two sibling handlers in one component, only the OTHER one prevents.
    const siblings = [
      'export function Panel({ close, save }: { close: () => void; save: () => void }) {',
      '  const onSave = (e: KeyboardEvent) => { e.preventDefault(); save(); };',
      "  const onKey = (e: KeyboardEvent) => e.key === 'Escape' && close();",
      '  return <div onKeyDown={onKey} onSubmit={onSave} />;',
      '}',
    ].join('\n');
    expect(p('local', siblings)).toEqual(['src/x/A.tsx:3: class "local" without its evidence in the handler']);
    // The same without parentheses, and without a semicolon (the next statement is not its body).
    const bare = [
      'export function Panel({ close }: { close: () => void }) {',
      "  const onKey = e => e.key === 'Escape' && close()",
      '  const onOther = (e: KeyboardEvent) => { e.preventDefault(); }',
      '  return <div onKeyDown={onKey} onKeyUp={onOther} />;',
      '}',
    ].join('\n');
    expect(p('local', bare)).toEqual(['src/x/A.tsx:2: class "local" without its evidence in the handler']);
    // Gesture and scene classes alike: a sibling's stopPropagation / isEscapeClaimed is not evidence.
    const gesture = [
      'function C() {',
      '  const a = (e: KeyboardEvent) => { e.stopPropagation(); };',
      "  const b = (e: KeyboardEvent) => (e.key === 'Escape' ? cancel() : null);",
      '}',
    ].join('\n');
    expect(p('gesture', gesture)).toEqual(['src/x/A.tsx:3: class "gesture" without its evidence in the handler']);
    const scene = [
      'function C() {',
      '  const guard = (e: KeyboardEvent) => isEscapeClaimed(e);',
      "  const onKey = (e: KeyboardEvent) => e.key === 'Escape' && leave();",
      '}',
    ].join('\n');
    expect(p('scene', scene)).toEqual(['src/x/A.tsx:3: class "scene" without its evidence in the handler']);
    // Positive: evidence inside the concise body itself still counts.
    expect(p('local', "function C() {\n  const onKey = (e: KeyboardEvent) => e.key === 'Escape' && e.preventDefault();\n  const x = () => save();\n}")).toEqual([]);
    expect(p('scene', "function C() {\n  const onKey = (e: KeyboardEvent) => e.key === 'Escape' && !isEscapeClaimed(e) && leave();\n}")).toEqual([]);
  });

  it('a callback nested inside the handler is not its evidence (W8, Codex P3-5)', () => {
    const f = 'src/x/A.tsx';
    const p = (cls: 'local' | 'gesture' | 'scene', text: string) => escapeEvidenceProblems(f, text, cls);
    const miss = (cls: string, line = 1) => [`src/x/A.tsx:${line}: class "${cls}" without its evidence in the handler`];
    // Negative: the evidence sits in a nested concise arrow, braced arrow, function expression or method.
    expect(p('local', "function onKey(e: KeyboardEvent) { if (e.key === 'Escape') close(); const other = () => e.preventDefault(); }"))
      .toEqual(miss('local'));
    expect(p('local', "const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') close(); later(() => { e.preventDefault(); }); };"))
      .toEqual(miss('local'));
    expect(p('gesture', "function onKey(e: KeyboardEvent) { if (e.key === 'Escape') cancel(); setTimeout(function () { e.stopPropagation(); }); }"))
      .toEqual(miss('gesture'));
    expect(p('scene', "window.addEventListener('keydown', (e) => {\n  if (e.key === 'Escape') leave();\n  const o = { guard(ev: KeyboardEvent) { return isEscapeClaimed(ev); } };\n});"))
      .toEqual(miss('scene', 2));
    // Positive: the handler's own statements still count — around or inside a control-flow block,
    // and next to a nested callback.
    expect(p('local', "function onKey(e: KeyboardEvent) { const done = () => close(); if (e.key === 'Escape') { e.preventDefault(); done(); } }"))
      .toEqual([]);
    expect(p('local', "const onKey = (e: KeyboardEvent) => { items.forEach((x) => x.reset()); if (e.key === 'Escape') e.preventDefault(); };"))
      .toEqual([]);
    expect(p('scene', "window.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !isEscapeClaimed(e)) list.map((x) => x.leave()); });"))
      .toEqual([]);
  });

  it('the Escape scan: comments do not count, one more literal in a listed file is unclassified', () => {
    expect(escapeLiterals("// if (e.key === 'Escape') close();\nconst k = 'Escape';\n/* \"Escape\" */")).toEqual([2]);
    const listed = [{ file: 'src/x/A.tsx', count: 1, class: 'local' as const, note: 'a field' }];
    expect(escapeConsumerDrift(listed, { 'src/x/A.tsx': [3] })).toEqual({ unclassified: [], stale: [] });
    expect(escapeConsumerDrift(listed, { 'src/x/A.tsx': [3, 9] }).unclassified.map((u) => [u.file, u.listed, u.actual]))
      .toEqual([['src/x/A.tsx', 1, 2]]);
    expect(escapeConsumerDrift(listed, { 'src/x/B.tsx': [4] }).unclassified.map((u) => u.file)).toEqual(['src/x/B.tsx']);
    expect(escapeConsumerDrift(listed, {}).stale).toEqual([{ file: 'src/x/A.tsx', listed: 1, actual: 0 }]);
  });

  it('a tooltip shown on hover is not an opener; closing on hover is not either', () => {
    const text = [
      'const a = <div onMouseEnter={() => tooltipStore.show({ id: "t" })} />;',
      'const b = <div onMouseEnter={() => setOpen(false)} />;',
      'const c = <div onMouseEnter={() => setAnchorEl(null)} />;',
    ].join('\n');
    expect(scanSource('src/x/T.tsx', text)).toEqual([]);
  });
});
