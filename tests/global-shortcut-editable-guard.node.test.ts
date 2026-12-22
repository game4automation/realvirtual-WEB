// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createGlobalShortcutScanner } from './helpers/global-shortcut-guard';
import { PRIVATE_SRC, REPO_ROOT } from './helpers/static-import-graph';

// Exceptions are per callback, never per file. Gesture rollbacks and modal gates
// must see Escape even when the editor/input still owns focus. Other exceptions
// observe activity or modifiers only and do not dispatch app shortcuts.
const ALLOWLIST: Record<string, string> = {
  'web:core/engine/rv-hand-move-gesture.ts#key': 'Escape rolls back an active captured hand-move drag.',
  'web:core/engine/rv-transform-gizmo.ts#_onCancelEvent': 'Dynamic cancel-event list: Escape rolls back a captured gizmo drag.',
  'web:core/engine/rv-robot-point-markers.ts#onPressEvent': 'Dynamic pointer/blur list contains no keyboard events.',
  'web:core/hmi/DragNumberField.tsx#cancel': 'Escape/Enter ends the active numeric scrub while its input retains focus.',
  'web:core/hmi/rv-validated-number-editor.tsx#escape': 'Escape cancels an active numeric scrub while its input retains focus.',
  'web:core/hmi/node-link-drag-store.ts#onWindowKeyDown': 'Escape cancels the active node-link drag from its focused field.',
  'web:core/hmi/signal-drag-store.ts#onWindowKeyDown': 'Escape cancels the active signal drag from its focused field.',
  'web:core/hmi/usage-gate.ts#intercept': 'Modal interaction gate owns all keys, including Tab and Escape, while locked.',
  'web:hooks/use-camera-startpos.ts#onChange': 'Dynamic event name is a camera-start-position change notification, not keyboard input.',
  'web:plugins/drive-axis-gizmo-plugin.ts#handler': 'Computed listener dispatch: Escape rolls back an active captured drive drag.',
  'web:plugins/kiosk-idle-detector.ts#_boundActivity': 'Passive activity observer: typing must reset the idle timer too.',
  'web:plugins/kiosk-plugin.tsx#_exitKeydownHandler': 'Any user interaction exits an automatic kiosk tour, including typing.',
  'web:plugins/sound-system-plugin.ts#onGesture': 'Browser audio unlock needs the first trusted gesture, including typing.',
  'web:plugins/layout-planner/index.ts#_onWindowKeyDownBound': 'Tracks the Alt modifier for an active pointer gesture; dispatches no shortcut.',
  'web:plugins/layout-planner/bbox-snap.ts#_onKeyDown': 'Tracks Alt suppression of snap feedback during an active pointer gesture.',
  'web:plugins/layout-planner/box-select-controller.ts#_onKey': 'Escape cancels an active captured marquee gesture.',
  'web:plugins/layout-planner/align/align-pick.ts#onKeyDown': 'Escape disarms the active alignment pick operation.',
  'private:plugins/asset-editor/zone-box-handles.ts#onKeyDown': 'Escape rolls back an active captured zone-handle drag.',
  'private:plugins/asset-editor/pivot-pick.ts#onKey': 'Escape disposes the active modal pivot pick operation.',
  'private:plugins/asset-editor/pivot-circle-pick.ts#onKey': 'Escape disposes the active modal circle pick operation.',
  'private:plugins/asset-editor/mechanism/mechanism-pick.ts#onKey': 'Escape disposes the active modal mechanism pick operation.',
  'private:plugins/asset-editor/mechanism/mechanism-axis-gizmo.ts#_onKeyDown': 'Escape rolls back an active captured mechanism-axis drag.',
};

function sourceFiles(root: string): string[] {
  if (!existsSync(root)) return [];
  return readdirSync(root, { withFileTypes: true }).flatMap(entry => {
    const file = join(root, entry.name);
    return entry.isDirectory() ? sourceFiles(file) : /\.(ts|tsx)$/.test(file) && !file.endsWith('.d.ts') ? [file] : [];
  });
}

describe('global shortcut editable-context source guard (LOP #741)', () => {
  it('requires every global shortcut callback in both source trees to reach the shared guard', () => {
    const scanner = createGlobalShortcutScanner();
    const problems: string[] = [];
    const used = new Set<string>();
    let count = 0;
    for (const [repo, root] of [['web', resolve(REPO_ROOT, 'src')], ['private', PRIVATE_SRC]]) {
      for (const file of sourceFiles(root)) {
        if (!readFileSync(file, 'utf8').includes('addEventListener')) continue;
        const prefix = `${repo}:${relative(root, file).replace(/\\/g, '/')}`;
        for (const handler of scanner.scan(file, callback => !!ALLOWLIST[`${prefix}#${callback}`])) {
          count++;
          const id = `${prefix}#${handler.callback}`;
          if (ALLOWLIST[id]) used.add(id);
          else if (!handler.guarded) problems.push(`${id}:${handler.line} does not reach isEditableEvent/isEditableTarget`);
        }
      }
    }
    expect(count).toBeGreaterThan(30); // An empty/broken walk must not pass.
    expect(problems).toEqual([]);
    const applicable = Object.keys(ALLOWLIST).filter(id => !id.startsWith('private:') || existsSync(PRIVATE_SRC));
    expect(applicable.filter(id => !used.has(id)), 'remove stale exceptions').toEqual([]);
  }, 30_000);

  it('rejects new local tag checks even when another handler in that file uses the shared helper', () => {
    const file = resolve(REPO_ROOT, 'src/shortcut-guard-probe.ts');
    const source = `
      import { isEditableEvent } from './core/rv-editable-target';
      function installSafe() {
        const onKeyDown = (e: KeyboardEvent) => { if (isEditableEvent(e)) return; run(); };
        document.addEventListener('keydown', onKeyDown);
      }
      function installUnsafe() {
        const onKeyDown = (e: KeyboardEvent) => { if (e.target.tagName === 'INPUT') return; run(); };
        window.addEventListener('keydown', onKeyDown);
      }
    `;
    const scanner = createGlobalShortcutScanner(path => path === file ? source : readFileSync(path, 'utf8'));
    expect(scanner.scan(file).map(handler => handler.guarded)).toEqual([true, false]);
  });

  it('follows delegated handlers and predicates, but ignores an unused nested guard', () => {
    const file = resolve(REPO_ROOT, 'src/shortcut-guard-probe.ts');
    const source = `
      import { isEditableEvent } from './core/rv-editable-target';
      class Shortcuts {
        private handle(e: KeyboardEvent) { if (isEditableEvent(e)) return; run(); }
        private listener = (e: KeyboardEvent) => this.handle(e);
        install() { document.addEventListener('keydown', this.listener); }
      }
      document.addEventListener('keydown', (e: KeyboardEvent) => {
        const unused = () => isEditableEvent(e);
        run();
      });
      // document.addEventListener('keydown', ignoredComment);
    `;
    const scanner = createGlobalShortcutScanner(path => path === file ? source : readFileSync(path, 'utf8'));
    expect(scanner.scan(file).map(handler => handler.guarded)).toEqual([true, false]);
  });
});
