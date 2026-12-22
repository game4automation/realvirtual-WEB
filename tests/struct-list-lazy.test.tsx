// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import '../src/core/hmi/rv-struct-list-field-descriptors';
import { fieldRendererRegistry } from '../src/core/hmi/rv-field-renderer-registry';
import { registerComponentSchema, loadSchemaFromSpec } from '../src/core/engine/rv-component-registry';
import { LazyReferencePickerRow } from '../src/core/hmi/LazyReferencePickerRow';

afterEach(cleanup);

describe('on-demand inspector authoring UI', () => {
  it.each([['MUData', 'Fields'], ['CollisionShapeSet', 'Shapes'], ['WebStartLayout', 'Panels']])(
    'loads the registered %s.%s editor and preserves its commit callback', async (componentType, fieldName) => {
      registerComponentSchema(componentType, loadSchemaFromSpec(componentType));
      const Renderer = fieldRendererRegistry.getRenderer(componentType, fieldName)!;
      expect(Renderer).toBeTypeOf('function');
      const onEdit = vi.fn();
      render(<Renderer value={[]} componentType={componentType} fieldName={fieldName}
        nodePath="Cell/Owner" viewer={null} signalStore={null} onEdit={onEdit} />);
      fireEvent.click(await screen.findByTestId('struct-add', {}, { timeout: 10_000 }));
      expect(onEdit).toHaveBeenCalledTimes(1);
      expect(onEdit.mock.calls[0][0]).toHaveLength(1);
    },
  );

  it('loads the reference picker with its current reference and edit callback', async () => {
    const onEdit = vi.fn();
    render(<LazyReferencePickerRow fieldName="Source" nodePath="Cell/Owner" viewer={null}
      target={{ kind: 'signal', signalTypes: ['PLCInputBool'] }}
      value={{ type: 'ComponentReference', componentType: 'PLCInputBool', path: 'Cell/Input' }} onEdit={onEdit} />);
    const picker = await screen.findByRole('button', { name: 'Source: choose signal' });
    expect(picker).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Input' }).textContent).toContain('Input');
    fireEvent.click(screen.getByRole('button', { name: 'Unlink Input' }));
    expect(onEdit).toHaveBeenCalledWith(null);
  });
});
