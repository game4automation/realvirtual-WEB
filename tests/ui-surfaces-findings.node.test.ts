// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { noticeDrift, numberNoticeKeys, scanNoticeSource, scanNoticeTree, type NoticeInventory } from './helpers/notice-surface-scan';

// Reviewed backlog only. Remove entries with the corresponding migration.
const LEGACY_CEILING = 12;

describe('notice surfaces (UI surfaces N1-N4)', () => {
  it('classifies each Core caller and accounts for every storage kind', () => {
    const inventory: NoticeInventory = JSON.parse(readFileSync('tests/fixtures/notice-surfaces.json', 'utf8'));
    const union = readFileSync('src/core/hmi/scene/rv-scene-live-sync.ts', 'utf8')
      .split('export type SceneSyncNotice =')[1].split('export function sceneSyncNoticeId')[0];
    const kinds = [...union.matchAll(/\bkind\s*:\s*['"]([^'"]+)['"]/g)].map(m => m[1]);
    expect(noticeDrift(numberNoticeKeys(scanNoticeTree('.')), inventory, LEGACY_CEILING, [...kinds, 'persist'])).toEqual([]);
    for (const component of [...inventory.standaloneN2!, ...inventory.exceptions!]) {
      expect(Object.keys(inventory.callers).some(k => k.includes(component))).toBe(true);
    }
  }, 30_000);

  const scan = (code: string) => scanNoticeSource('Panel.tsx', code, new Set(['askDecision']));
  const source = 'function Save() { showInstruction({ text: t("save.failed") }); }';
  const [key] = scan(source);
  const known: NoticeInventory = { callers: { [key]: 'legacy' }, legacy: [key] };
  it('survives line moves but detects replacement at equal count', () => {
    expect(scan('\n\n' + source)).toEqual([key]);
    for (const changed of [source.replace('Save', 'Load'), source.replace('save.failed', 'load.failed')]) {
      const drift = noticeDrift(scan(changed), known, 1);
      expect(drift.join()).toContain('Unknown caller');
      expect(drift.join()).toContain('Stale caller');
    }
  });
  it('detects an extra caller on each surface', () => {
    for (const route of [
      'showInfoOverlay("message")', '<Alert>message</Alert>', '<Snackbar message="failed" />',
      '<Popover />', '<Popper />', '({slot:"messages", component: Card})', '({slot:"hint", component: Hint})',
      '<Box style={{position:"fixed"}} role="alert">failed</Box>', 'askDecision("keep")',
    ]) {
      expect(noticeDrift(scan(source + '\n' + route), known, 1), route).toEqual([expect.stringContaining('Unknown caller')]);
    }
  });
  it('detects an extra producer of existing Snackbar and Alert content', () => {
    for (const view of ['<Snackbar message={pushError} />', '<Alert>{pushError}</Alert>']) {
      const panel = "const [pushError, setPushError] = useState(null); setPushError('first'); ";
      const keys = scan(panel + view);
      const callers = Object.fromEntries(keys.map(k => [k, 'feedback' as const]));
      const changed = scan(panel + "setPushError('extra'); " + view);
      expect(noticeDrift(changed, { callers, legacy: [] }, 0)).toEqual([
        expect.stringContaining("Unknown caller Panel.tsx | module | setPushError | 'extra'"),
      ]);
    }
  });
  it('rejects missing classes, unlisted kinds, growth and stale entries', () => {
    const invalid = { ...known, callers: { [key]: '' } } as unknown as NoticeInventory;
    expect(noticeDrift([key], invalid, 1).join()).toContain('Missing class');
    expect(noticeDrift([key], known, 1, ['future'])).toEqual(['Unknown banner future']);
    const [banner] = scan('<div style={{ position: "fixed" }} role="status">Finding</div>');
    expect(noticeDrift([banner], { callers: { [banner]: 'n2' }, legacy: [] }, 0, [])).toEqual(['Unknown banner ' + banner]);
    expect(noticeDrift([key], known, 0)).toEqual(['Legacy ceiling exceeded']);
    expect(noticeDrift([], known, 1).join()).toContain('Stale caller');
    expect(noticeDrift([], { callers: {}, legacy: [] }, 1)).toEqual([]);
  });
});
