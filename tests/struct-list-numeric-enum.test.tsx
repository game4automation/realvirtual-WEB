// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2688 P1: numeric struct enums retain their declared storage type.
 * Uses the real item descriptors, shared editors and document undo/redo.
 * Contracts: inspector-editors 1/2/4/5/7/11, component-model 3.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { Group, Object3D } from 'three';
import structure from '../schema/v1/rv-odt.structure.json';
import {
  getStructItemFields, loadSchemaFromSpec, registerComponentSchema,
} from '../src/core/engine/rv-component-registry';
import { setNodeId } from '../src/core/engine/rv-node-id';
import { objectToGlb } from '../src/core/import/rv-import-object';
import { exportAssetGlb } from '../src/core/editor/rv-asset-glb-export';
import { StructListRenderer } from '../src/core/hmi/rv-struct-list-field-renderer';
import { openEditorDocumentBytes, type EditorDocumentHarness } from './helpers/editor-document-harness';

const TYPES = { integer: 'StructIntegerEnum2688', number: 'StructNumberEnum2688' };
const OWNER_ID = 'numeric-enum-owner';
type Entry = { Sign: number; Min: number; Mode: string };
const initialEntries = (): Entry[] => [{ Sign: 1, Min: -25, Mode: '1' }];
const defs = structure.$defs as unknown as Record<string, unknown>;

beforeAll(() => {
  for (const [numericType, type] of Object.entries(TYPES)) {
    defs[type] = { properties: {
      Field: { type: 'array', default: [], items: { type: 'object', properties: {
        Sign: { type: numericType, enum: [1, -1], default: 1 },
        Min: { type: 'number', unit: 'mm', default: -25 },
        // Numeric-looking string choices must keep string storage.
        Mode: { type: 'string', enum: ['1', '-1'], default: '1' },
      } } },
    } };
    registerComponentSchema(type, loadSchemaFromSpec(type));
  }
});

afterAll(() => { for (const type of Object.values(TYPES)) delete defs[type]; });

let editor: EditorDocumentHarness | null = null;
afterEach(() => {
  cleanup();
  editor?.dispose();
  editor = null;
});

function entriesOf(h: EditorDocumentHarness, type: string): Entry[] {
  return h.nodeById(OWNER_ID).userData.realvirtual[type].Field as Entry[];
}

async function openFixture(type: string): Promise<EditorDocumentHarness> {
  const root = new Group(); root.name = 'Cell';
  setNodeId(root, 'numeric-enum-cell');
  const owner = new Object3D(); owner.name = 'ListOwner';
  setNodeId(owner, OWNER_ID);
  owner.userData.realvirtual[type] = { Field: initialEntries() };
  root.add(owner);
  editor = await openEditorDocumentBytes('numeric-enum.glb', await objectToGlb(root), { mode: 'deferred' });
  return editor;
}

describe('plan-2688 P1: numeric enums in struct lists', () => {
  it.each(['integer', 'number'] as const)('stores a %s enum as a number through undo, redo and save/reopen', async numericType => {
    const type = TYPES[numericType];
    const h = await openFixture(type);
    const owner = h.nodeById(OWNER_ID);
    const commits: unknown[] = [];
    let settled = Promise.resolve();
    const props = () => ({
      value: entriesOf(h, type), fieldName: 'Field', componentType: type,
      nodePath: h.pathOf(owner), viewer: h.viewer, signalStore: h.viewer.signalStore,
      onEdit: (value: unknown) => {
        commits.push(structuredClone(value));
        settled = h.doc.setFieldAwaited(
          h.pathOf(owner), type, 'Field', value, structuredClone(entriesOf(h, type)),
        ).then(() => h.doc.whenIdle());
      },
    });
    const view = render(<StructListRenderer {...props()} />);
    const before = h.doc.getSnapshot().opCount;
    expect(commits).toHaveLength(0);
    fireEvent.mouseDown(screen.getByRole('combobox', { name: 'Field[0].Sign' }));
    fireEvent.click(await screen.findByRole('option', { name: '-1' }));
    await settled;

    const changed = [{ ...initialEntries()[0], Sign: -1 }];
    expect(commits).toEqual([changed]);
    expect(entriesOf(h, type)).toEqual(changed);
    expect(typeof entriesOf(h, type)[0].Sign).toBe('number');
    expect(h.doc.getSnapshot().opCount).toBe(before + 1);

    await h.doc.undo();
    view.rerender(<StructListRenderer {...props()} />);
    expect(entriesOf(h, type)).toEqual(initialEntries());
    expect(typeof entriesOf(h, type)[0].Sign).toBe('number');
    expect(h.doc.getSnapshot().opCount).toBe(before);
    expect(screen.getByRole('combobox', { name: 'Field[0].Sign' }).textContent).toBe('1');

    await h.doc.redo();
    view.rerender(<StructListRenderer {...props()} />);
    expect(entriesOf(h, type)).toEqual(changed);
    expect(typeof entriesOf(h, type)[0].Sign).toBe('number');
    expect(h.doc.getSnapshot().opCount).toBe(before + 1);
    expect(screen.getByRole('combobox', { name: 'Field[0].Sign' }).textContent).toBe('-1');
    expect(commits).toHaveLength(1);

    const saved = await exportAssetGlb(h.root, h.root.name);
    cleanup();
    h.dispose(); editor = null;
    const reopened = await openEditorDocumentBytes('numeric-enum-saved.glb', saved, { mode: 'deferred' });
    editor = reopened;
    expect(entriesOf(reopened, type)).toEqual(changed);
    expect(typeof entriesOf(reopened, type)[0].Sign).toBe('number');
  });

  it('passes the schema unit to the Min editor without committing an unchanged value', () => {
    const type = TYPES.integer;
    expect(getStructItemFields(type, 'Field')?.Min).toMatchObject({ type: 'number', unit: 'mm' });
    const onEdit = vi.fn();
    render(<StructListRenderer value={initialEntries()} fieldName="Field" componentType={type}
      nodePath="Cell/ListOwner" viewer={null} signalStore={null} onEdit={onEdit} />);
    const input = screen.getByRole('textbox', { name: 'Field[0].Min' });
    const row = input.closest('.rv-inspector-row');
    expect(row).not.toBeNull();
    expect(within(row as HTMLElement).getByText('mm')).toBeTruthy();
    fireEvent.focus(input);
    fireEvent.blur(input);
    expect(onEdit).not.toHaveBeenCalled();
  });

  it('keeps numeric-looking string enums as strings', async () => {
    const onEdit = vi.fn();
    render(<StructListRenderer value={initialEntries()} fieldName="Field" componentType={TYPES.integer}
      nodePath="Cell/ListOwner" viewer={null} signalStore={null} onEdit={onEdit} />);
    fireEvent.mouseDown(screen.getByRole('combobox', { name: 'Field[0].Mode' }));
    fireEvent.click(await screen.findByRole('option', { name: '-1' }));
    expect(onEdit).toHaveBeenCalledExactlyOnceWith([{ ...initialEntries()[0], Mode: '-1' }]);
  });
});
