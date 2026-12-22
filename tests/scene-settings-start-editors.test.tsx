// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { useState } from 'react';
import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import '../src/core/hmi/rv-struct-list-field-descriptors';
import '../src/core/hmi/rv-scene-settings-authoring-registrations';
import { fieldRendererRegistry } from '../src/core/hmi/rv-field-renderer-registry';
import { getStructItemFields } from '../src/core/engine/rv-component-registry';
import { defaultStructEntry } from '../src/core/hmi/rv-struct-list-field-renderer';
import { sceneSettingsStartFixture } from './helpers/scene-settings-start-fixture';

afterEach(cleanup);

const cases = [
  ['StartPanels', 'X', 11, 22], ['StartOverlays', 'Category', 'tooltips', 'status'],
  ['StartGroups', 'Group', 'A', 'B'], ['StartAutoFilters', 'ComponentType', 'Drive', 'Sensor'],
] as const;

describe('SceneSettings shared start struct editors (plan-2563)', () => {
  it.each(cases)('%s adds, reorders and removes using the patch command', async (field, key, a, b) => {
    const f = await sceneSettingsStartFixture();
    const Renderer = fieldRendererRegistry.getRenderer('SceneSettings', field)!;
    expect(Renderer).toBeTypeOf('function');
    expect(fieldRendererRegistry.getRenderer('WebStartLayout', field.slice(5))).toBeTypeOf('function');
    const base = defaultStructEntry(getStructItemFields('SceneSettings', field)!);
    const rows = [{ ...base, [key]: a }, { ...base, [key]: b }];
    await f.patch({ [field]: rows });
    function Harness() {
      const [value, setValue] = useState<unknown>(rows);
      return <Renderer componentType="SceneSettings" fieldName={field} value={value}
        nodePath={f.viewer.registry!.getPathForNode(f.viewer.currentModelRoot!)!} viewer={f.viewer} signalStore={null}
        onEdit={async next => {
          const result = await f.patch({ [field]: next });
          if (result.ok) setValue(next);
          return result;
        }} />;
    }
    render(<Harness />);
    fireEvent.click(await screen.findByTestId('struct-down-0'));
    await waitFor(() => expect(f.settings()?.[field]).toEqual([rows[1], rows[0]]));
    expect(f.store.document.opCount).toBe(2);
    fireEvent.click(screen.getByTestId('struct-remove-0'));
    await waitFor(() => expect(f.settings()?.[field]).toEqual([rows[0]]));
    fireEvent.click(screen.getByTestId('struct-remove-0'));
    await waitFor(() => expect(f.settings()?.[field]).toEqual([]));
    expect(await screen.findByText('empty')).toBeTruthy();
    fireEvent.click(screen.getByTestId('struct-add'));
    await waitFor(() => expect(f.settings()?.[field]).toEqual([base]));
    expect(f.store.document.opCount).toBe(5);
    await f.store.document.undo();
    expect(f.settings()?.[field]).toEqual([]);
  });
});
