// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>
import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { StructListRenderer, defaultStructEntry, startLayoutCandidates } from '../src/core/hmi/rv-struct-list-field-renderer';
import { getStructItemFields } from '../src/core/engine/rv-component-registry';
import { identityIdOf } from '../src/core/engine/rv-decode-identity';
import { GroupRegistry } from '../src/core/engine/rv-group-registry';
import { OVERLAY_CATEGORIES } from '../src/core/overlay-visibility-store';
import { startLayoutFixture } from './helpers/start-layout-fixture';

afterEach(cleanup);

describe('struct reference subfields', () => {
  it('the shared picker commits an object address and the real document stores no path', async () => {
    const { viewer, doc, owner, target } = await startLayoutFixture();
    const writes: unknown[] = [];
    try {
      const row = defaultStructEntry(getStructItemFields('WebStartLayout', 'Panels')!);
      render(<StructListRenderer value={[row]} fieldName="Panels" componentType="WebStartLayout"
        nodePath="Cell/Layout" viewer={viewer} signalStore={null}
        onEdit={value => { writes.push(value); }} />);
      fireEvent.click(screen.getByRole('button', { name: /Target/ }));
      await screen.findByRole('listbox');
      fireEvent.click(within(screen.getByRole('listbox')).getByRole('option', { name: /^(?:Use )?Target$/ }));
      expect(writes).toHaveLength(1);
      const ref = { type: 'ComponentReference', componentType: '', address: `#${identityIdOf(target)}` };
      expect(writes[0]).toEqual([{ ...row, Target: ref }]);
      await doc.setFieldAwaited('Cell/Layout', 'WebStartLayout', 'Panels', writes[0], []);
      expect(owner.userData.realvirtual.WebStartLayout.Panels[0].Target).toEqual(ref);
      expect(JSON.stringify(owner.userData.realvirtual.WebStartLayout.Panels)).not.toContain('path');
    } finally { doc.dispose(); }
  });

  it('keeps flat struct defaults and edits on the supplied row callback', () => {
    const fields = getStructItemFields('CollisionShapeSet', 'Shapes')!;
    const row = defaultStructEntry(fields);
    const writes: unknown[] = [];
    render(<StructListRenderer value={[row]} fieldName="Shapes" componentType="CollisionShapeSet"
      nodePath="Cell/Shapes" viewer={null} signalStore={null} onEdit={value => writes.push(value)} />);
    fireEvent.click(screen.getByTestId('struct-duplicate-0'));
    expect(writes[0]).toEqual([row, row]);
    fireEvent.click(screen.getByTestId('struct-remove-0'));
    expect(writes[1]).toEqual([]);
    fireEvent.click(screen.getByTestId('struct-add'));
    expect(writes[2]).toEqual([row, defaultStructEntry(fields)]);
  });

  it('gets group choices from GroupRegistry and preserves canonical overlay enum values', async () => {
    const { viewer, doc, target } = await startLayoutFixture();
    try {
      viewer.groups = new GroupRegistry();
      viewer.groups.register('Visible group', target);
      expect(startLayoutCandidates('Group', { viewer, componentType: 'WebStartLayout', fieldName: 'Groups' })).toEqual(['Visible group']);
      expect(startLayoutCandidates('Kind', { viewer, componentType: 'WebStartLayout', fieldName: 'Panels' })).toEqual(expect.arrayContaining(['problems', 'stats-hub', 'des-event-queue']));
      const fields = getStructItemFields('WebStartLayout', 'Overlays')!;
      expect(fields.Category.type).toBe('enum');
      // One entry per OVERLAY_CATEGORIES id; plan-2361 added 'mu-data-labels' (14), so a start layout can show MU data labels.
      // Compare the full catalog so Selection outline and motionTargets stay available too.
      expect(Object.keys(fields.Category.enumMap!)).toEqual(OVERLAY_CATEGORIES.map(c => c.id));
      expect(fields.Category.enumMap).toHaveProperty('mu-data-labels');
      expect(fields.Category.enumMap).toHaveProperty('selection-outline');
    } finally { doc.dispose(); }
  });
});
