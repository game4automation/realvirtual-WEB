// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { afterEach, describe, expect, it } from 'vitest';
import { setViewLockPolicy } from '../../src/core/rv-view-lock-policy';
import { activateVariant, createVariant, diffVariants, listVariants } from '../../src/plugins/variants/variant-commands';
import { variantLockFixture } from '../helpers/variant-lock-fixture';

let fixture: ReturnType<typeof variantLockFixture> | undefined;
afterEach(() => { fixture?.dispose(); fixture = undefined; setViewLockPolicy({})(); });

describe('variant command argument policy with a real Variants block', () => {
  it('refuses management/query commands for every origin while allowing released ids and base', async () => {
    setViewLockPolicy({ allowedVariantIds: ['base', 'released'], variantCommandError: 'student-mode' });
    const f = fixture = variantLockFixture();
    expect(f.plugin.documentHasVariants).toBe(true);
    expect(f.plugin.enabled).toBe(false);
    expect(f.plugin.runtimeLoaded).toBe(false);
    const refused: [string, object][] = [
      ['variant.list', {}], ['variant.diff', {}], ['variant.create', { name: 'New' }],
      ['variant.rename', { id: 'released', name: 'Renamed' }], ['variant.duplicate', { id: 'released', name: 'Copy' }],
      ['variant.delete', { id: 'released' }], ['variant.set', { id: 'released', address: '#src', component: 'Source', field: 'Interval', value: 42 }],
      ['variant.save', {}], ['variant.activate', { id: 'teacher' }],
      ['variant.activate', {}], ['variant.activate', { id: 'Base' }],
      ['variant.delete', { id: 'base' }],
      ['variant.activate', { id: 'Released' }], // display label never substitutes for the id
    ];
    for (const origin of ['ui', 'shortcut', 'mcp'] as const) {
      for (const [id, args] of refused) {
        expect(await f.commands.execute(id, args, { origin })).toMatchObject({ ok: false, reason: 'student-mode' });
      }
      expect(await f.commands.execute('variant.activate', { id: 'released' }, { origin })).toMatchObject({ ok: true });
      expect(f.source.userData.realvirtual.Source.Interval).toBe(4);
      expect(await f.commands.execute('variant.activate', { id: 'base' }, { origin })).toMatchObject({ ok: true });
      expect(f.source.userData.realvirtual.Source.Interval).toBe(10);
      expect(await f.commands.execute('variant.activate', { id: 'released' }, { origin })).toMatchObject({ ok: true });
    }
    expect(f.source.userData.realvirtual.Source.Interval).toBe(4);
    const rt = await f.plugin.commandRuntime();
    expect(rt.store.sceneVariant).toBe('released');
    expect(rt.store.block.variants.map(row => row.id)).toEqual(['released', 'teacher']);
    await expect(f.plugin.setEnabled(true)).rejects.toThrow('student-mode');
  });

  it('allows direct return to base while keeping teacher variants and management locked', async () => {
    setViewLockPolicy({ allowedVariantIds: ['base', 'released'], variantCommandError: 'student-mode' });
    const f = fixture = variantLockFixture();
    expect(await activateVariant(f.viewer, { id: 'released' })).toMatchObject({ ok: true });
    expect(f.source.userData.realvirtual.Source.Interval).toBe(4);
    expect(await activateVariant(f.viewer, { id: 'base' })).toMatchObject({ ok: true });
    expect(f.source.userData.realvirtual.Source.Interval).toBe(10);
    expect((await f.plugin.commandRuntime()).store.sceneVariant).toBeNull();
    await expect(activateVariant(f.viewer, { id: 'teacher' })).rejects.toThrow('student-mode');
    await expect(listVariants(f.viewer)).rejects.toThrow('student-mode');
  });

  it('guards direct UI functions too, without loading a runtime for refusals', async () => {
    setViewLockPolicy({ allowedVariantIds: [], variantCommandError: 'student-mode' });
    const f = fixture = variantLockFixture();
    await expect(listVariants(f.viewer)).rejects.toThrow('student-mode');
    await expect(diffVariants(f.viewer)).rejects.toThrow('student-mode');
    await expect(createVariant(f.viewer, { name: 'New' })).rejects.toThrow('student-mode');
    await expect(activateVariant(f.viewer, { id: 'teacher' })).rejects.toThrow('student-mode');
    expect(f.plugin.runtimeLoaded).toBe(false);
    expect(f.source.userData.realvirtual.Source.Interval).toBe(10);
  });
});
