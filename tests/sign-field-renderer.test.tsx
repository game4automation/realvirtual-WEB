// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2480 Phase 1 piece (e), second half: the Inspector rows of a `Sign` (FA-5, R1-12, R1-7).
 * Rows and order, the preview taken from the node's own material, the readable name, "Choose sign…"
 * running the registry command `editor.chooseSign`, the hint where the command is unavailable, and the
 * `SizeMm` row with unit and bounds read from the schema. The look is not asserted.
 */

import { useState } from 'react';
import { CanvasTexture, Group, Mesh, MeshStandardMaterial, PlaneGeometry, Texture } from 'three';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { userEvent } from '@vitest/browser/context';
import '../src/core/engine/rv-scene-loader';
import type { RVViewer } from '../src/core/rv-viewer';
import type { AssetDocument } from '../src/core/editor/rv-asset-document';
import { NodeRegistry } from '../src/core/engine/rv-node-registry';
import { getRegisteredSchema } from '../src/core/engine/rv-component-registry';
import { ensureUiMeta } from '../src/core/engine/rv-ui-meta';
import { registerSignComponent, SIGN_TYPE } from '../src/core/engine/rv-sign';
import { getGeometryRecipeWriter, registerGeometryRecipeWriter } from '../src/core/editor/rv-geometry-recipe';
import { ComponentSection } from '../src/core/hmi/rv-component-section';
import { setActiveEditTarget } from '../src/core/hmi/rv-edit-target';
import { commandRegistry, type CommandImpl } from '../src/core/hmi/rv-command-registry';
import { formatRangeHint } from '../src/core/hmi/rv-field-editors';
import { fieldRendererRegistry } from '../src/core/hmi/rv-field-renderer-registry';
import {
  CHOOSE_SIGN_COMMAND, SIGN_CATALOGUE_UNAVAILABLE_HINT, SIGN_PREVIEW_PX, SignFieldEditor, readableSignName, registerSignFieldRenderers,
} from '../src/core/hmi/rv-sign-field-renderer';

const previousWriter = getGeometryRecipeWriter('sign');
const NAME = 'danger-high-voltage';
const sizeSchema = () => getRegisteredSchema(SIGN_TYPE)!.SizeMm;
let unregister: (() => void) | null = null;

beforeEach(async () => {
  await ensureUiMeta();
  localStorage.clear();
  registerSignComponent();
  registerSignFieldRenderers();
  registerGeometryRecipeWriter('sign', async () => {});
});
afterEach(() => {
  cleanup(); setActiveEditTarget(null);
  unregister?.(); unregister = null;
  registerGeometryRecipeWriter('sign', previousWriter);
});

/** A web sign as the editor builds it: node `Machine/Sign` with a `_Shape` quad whose material map is a red square. */
function fixture(options: { writer?: boolean; data?: Record<string, unknown> } = {}) {
  const root = new Group(); root.name = 'Machine';
  const sign = new Group(); sign.name = 'Sign'; root.add(sign);
  const shape = new Group(); shape.name = '_Shape'; sign.add(shape);
  const art = document.createElement('canvas'); art.width = 16; art.height = 16;
  const artContext = art.getContext('2d')!; artContext.fillStyle = '#ff0000'; artContext.fillRect(0, 0, 16, 16);
  shape.add(new Mesh(new PlaneGeometry(1, 1), new MeshStandardMaterial({ map: new CanvasTexture(art) })));
  const registry = new NodeRegistry(); registry.registerNode('Machine', root);
  registry.registerNode('Machine/Sign', sign);
  const viewer = { registry, currentModelRoot: root, runtime: { state: 'detached' }, simTime: 0 } as unknown as RVViewer;
  const doc = { lockOwner: null } as AssetDocument;
  if (options.writer === false) registerGeometryRecipeWriter('sign', null);
  setActiveEditTarget({ available: true, persistsTo: 'asset', assetDocument: doc,
    setField() {}, unsetField() {}, withTransaction: async (_label, fn) => fn() });
  const commit = vi.fn();
  const initial = { SignIndex: 78, SignName: NAME, SizeMm: 500, ...options.data };
  function Inspector() {
    const [data, setData] = useState<Record<string, unknown>>(initial);
    return <ComponentSection nodePath="Machine/Sign" componentType={SIGN_TYPE} data={data} consumedOnly
      overriddenFields={new Set(Object.keys(data))} viewer={viewer} signalStore={null}
      onFieldEdit={(field, value) => { commit(field, value); setData({ ...data, [field]: value }); }}
      onFieldReset={() => {}} onResetComponent={() => {}} />;
  }
  return { ...render(<Inspector />), commit, viewer };
}

/** A fake implementation of `editor.chooseSign` for the registry; `refusal` makes it refuse. */
function registerChooseSign(refusal?: string) {
  const calls: unknown[] = [];
  const impl: CommandImpl<{ path: string }, unknown> = {
    enabled: () => refusal ? { reason: refusal } : true,
    run: (_ctx, args) => { calls.push(args); return { path: args.path }; },
  };
  unregister = commandRegistry.register({
    id: CHOOSE_SIGN_COMMAND, label: 'Choose sign', readOnly: false, scope: 'none', available: true,
    unavailableReason: 'The asset editor is not available in this edition', argsSchema: { path: 'string' },
    impl: async () => impl, eagerImpl: impl,
  });
  return calls;
}

describe('Sign inspector rows (plan-2480 FA-5)', () => {
  it('shows the sign row (preview, name, button) before the size row; SignIndex and the legacy Size have no row', () => {
    registerChooseSign();
    fixture();
    const name = screen.getByTestId('sign-name');
    const size = screen.getByRole('textbox', { name: 'SizeMm' });
    expect(name.compareDocumentPosition(size) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Choose sign…' })).toBeTruthy();
    expect(screen.queryByRole('textbox', { name: 'SignIndex' })).toBeNull();
    expect(screen.queryByRole('textbox', { name: 'Size' })).toBeNull();
    expect(screen.queryByText(/^Sign index$/i)).toBeNull();
    expect(fieldRendererRegistry.isFieldVisible(SIGN_TYPE, 'SignIndex', {})).toBe(false);
    // The index follows the name and is shown small next to it.
    expect(screen.getByTestId('sign-index').textContent).toBe('#78');
  });

  it('names the preview, draws the picture of the node\'s own material and shows the readable name', () => {
    registerChooseSign();
    fixture();
    const preview = screen.getByRole('img', { name: 'Preview of sign danger high voltage' }) as HTMLCanvasElement;
    expect(preview.width).toBe(SIGN_PREVIEW_PX);
    expect(preview.height).toBe(SIGN_PREVIEW_PX);
    const pixel = preview.getContext('2d')!.getImageData(SIGN_PREVIEW_PX / 2, SIGN_PREVIEW_PX / 2, 1, 1).data;
    expect([pixel[0], pixel[1], pixel[2], pixel[3]]).toEqual([255, 0, 0, 255]);
    const name = screen.getByTestId('sign-name');
    expect(name.textContent).toContain('danger high voltage');
    expect(name.getAttribute('title')).toBe(readableSignName(NAME));
    expect(name.getAttribute('data-sign-name')).toBe(NAME);
  });

  it('shows a neutral frame and "No sign chosen" for an empty sign', () => {
    registerChooseSign();
    fixture({ data: { SignName: '', SignIndex: 0 } });
    const preview = screen.getByRole('img', { name: 'No sign chosen' }) as HTMLCanvasElement;
    const pixel = preview.getContext('2d')!.getImageData(SIGN_PREVIEW_PX / 2, SIGN_PREVIEW_PX / 2, 1, 1).data;
    expect(pixel[3]).toBe(0);
    expect(screen.queryByTestId('sign-index')).toBeNull();
  });

  it('takes the size unit and bounds from the schema and clamps an out-of-range input the standard way', () => {
    registerChooseSign();
    const f = fixture();
    const schema = sizeSchema();
    expect(schema).toMatchObject({ unit: 'mm', min: 20, max: 2000 });
    expect(screen.getAllByText('mm').length).toBeGreaterThan(0);
    expect(screen.getByTestId('rv-number-range').textContent).toContain(formatRangeHint(schema.min, schema.max));
    const input = screen.getByRole('textbox', { name: 'SizeMm' });
    expect(input).toHaveProperty('value', '500');
    fireEvent.change(input, { target: { value: String(schema.max! + 1000) } });
    expect(f.commit).not.toHaveBeenCalled();
    fireEvent.blur(input);
    expect(f.commit).toHaveBeenLastCalledWith('SizeMm', schema.max);
    fireEvent.change(input, { target: { value: '1' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(f.commit).toHaveBeenLastCalledWith('SizeMm', schema.min);
    // A value inside the bounds commits as typed - on Enter, not while typing (a recipe commit rebuilds the quad).
    f.commit.mockClear();
    fireEvent.change(input, { target: { value: '250' } });
    expect(f.commit).not.toHaveBeenCalled();
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(f.commit).toHaveBeenLastCalledWith('SizeMm', 250);
  });

  it('follows a changed schema bound: nothing is hard-coded in the renderer', () => {
    registerChooseSign();
    const schema = sizeSchema();
    const saved = { min: schema.min, max: schema.max };
    try {
      schema.max = 900;
      const f = fixture();
      fireEvent.change(screen.getByRole('textbox', { name: 'SizeMm' }), { target: { value: '1500' } });
      fireEvent.blur(screen.getByRole('textbox', { name: 'SizeMm' }));
      expect(f.commit).toHaveBeenLastCalledWith('SizeMm', 900);
    } finally { Object.assign(schema, saved); }
  });

  it('runs editor.chooseSign once with the node path on a click and by keyboard (Enter, Space)', async () => {
    const calls = registerChooseSign();
    fixture();
    const button = screen.getByRole('button', { name: 'Choose sign…' });
    fireEvent.click(button);
    await waitFor(() => expect(calls).toEqual([{ path: 'Machine/Sign' }]));
    for (const key of ['{Enter}', ' ']) {
      calls.length = 0;
      button.focus();
      expect(document.activeElement).toBe(button);
      await userEvent.keyboard(key);
      await waitFor(() => expect(calls).toEqual([{ path: 'Machine/Sign' }]));
    }
  });

  it('takes the size typed key by key with real key events and commits once, on Enter (no live commit of 30)', async () => {
    registerChooseSign();
    const f = fixture();
    const input = screen.getByRole('textbox', { name: 'SizeMm' }) as HTMLInputElement;
    await userEvent.click(input);
    await userEvent.keyboard('{Control>}a{/Control}');
    for (const key of ['3', '0', '0']) { await userEvent.keyboard(key); await new Promise(resolve => setTimeout(resolve, 120)); }
    expect(input.value).toBe('300');
    expect(f.commit).not.toHaveBeenCalled();
    await userEvent.keyboard('{Enter}');
    expect(f.commit).toHaveBeenCalledExactlyOnceWith('SizeMm', 300);
  });

  it('limits a long sign name to two lines and keeps the full readable name in the title', () => {
    registerChooseSign();
    const long = 'prohibition-no-entry-for-pedestrians-with-heavy-luggage-and-bicycles-in-this-area';
    fixture({ data: { SignName: long, SignIndex: 5 } });
    const name = screen.getByTestId('sign-name');
    expect(name.getAttribute('title')).toBe(readableSignName(long));
    const style = getComputedStyle(name);
    expect(style.overflow).toBe('hidden');
    expect(style.getPropertyValue('-webkit-line-clamp')).toBe('2');
  });

  it('shows the refusal of the command beside the button and keeps the row', async () => {
    registerChooseSign('Stop the test run to change the shape');
    fixture();
    fireEvent.click(screen.getByRole('button', { name: 'Choose sign…' }));
    expect((await screen.findByTestId('sign-choose-refusal')).textContent).toBe('Stop the test run to change the shape');
    expect(screen.getByRole('alert')).toBeTruthy();
    expect(screen.getByTestId('sign-name')).toBeTruthy();
  });

  it('shows the hint instead of the button where the command is unavailable', () => {
    unregister = commandRegistry.register({
      id: CHOOSE_SIGN_COMMAND, label: 'Choose sign', readOnly: false, scope: 'editor', available: false,
      unavailableReason: 'The asset editor is not available in this edition', argsSchema: { path: 'string' },
      impl: async () => null,
    });
    render(<SignFieldEditor value={NAME} fieldName="SignName" componentType={SIGN_TYPE} nodePath="Machine/Sign"
      viewer={null} signalStore={null} data={{ SignIndex: 78 }} />);
    expect(screen.getByTestId('sign-catalogue-hint').textContent).toBe(SIGN_CATALOGUE_UNAVAILABLE_HINT);
    expect(screen.queryByRole('button', { name: 'Choose sign…' })).toBeNull();
    expect(screen.getByRole('img', { name: 'Preview of sign danger high voltage' })).toBeTruthy();
  });

  it('shows the hint too when the descriptor does not exist at all', () => {
    render(<SignFieldEditor value="" fieldName="SignName" componentType={SIGN_TYPE} nodePath="Machine/Sign"
      viewer={null} signalStore={null} data={{}} />);
    expect(screen.getByTestId('sign-catalogue-hint').textContent).toBe(SIGN_CATALOGUE_UNAVAILABLE_HINT);
  });

  it('open edition (no recipe writer): every row is read-only with the edition notice, nothing throws, no button', () => {
    registerChooseSign();
    fixture({ writer: false });
    expect(screen.queryByRole('button', { name: 'Choose sign…' })).toBeNull();
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(screen.queryByRole('spinbutton')).toBeNull();
    const reasons = screen.getAllByTestId('geometry-recipe-readonly-reason');
    expect(reasons.length).toBeGreaterThan(0);
    for (const reason of reasons) expect(reason.textContent).toMatch(/not available in this edition/);
  });
});

describe('Sign preview follows the picture (no timers)', () => {
  const pixelOf = (canvas: HTMLCanvasElement) => canvas.getContext('2d')!.getImageData(SIGN_PREVIEW_PX / 2, SIGN_PREVIEW_PX / 2, 1, 1).data[3];
  const redDataUrl = () => {
    const c = document.createElement('canvas'); c.width = 8; c.height = 8;
    const x = c.getContext('2d')!; x.fillStyle = '#ff0000'; x.fillRect(0, 0, 8, 8);
    return c.toDataURL('image/png');
  };
  function node(texture: Texture | null) {
    const root = new Group(); root.name = 'Machine';
    const sign = new Group(); sign.name = 'Sign'; root.add(sign);
    const mesh = new Mesh(new PlaneGeometry(1, 1), new MeshStandardMaterial({ map: texture }));
    sign.add(mesh);
    const registry = new NodeRegistry(); registry.registerNode('Machine', root); registry.registerNode('Machine/Sign', sign);
    return { mesh, viewer: { registry } as unknown as RVViewer };
  }
  const row = (viewer: RVViewer, value = NAME) => <SignFieldEditor value={value} fieldName="SignName" componentType={SIGN_TYPE}
    nodePath="Machine/Sign" viewer={viewer} signalStore={null} data={{}} />;

  it('draws the picture when the image has finished loading', async () => {
    const image = new Image();
    image.src = redDataUrl();
    const texture = new Texture(image);
    const { viewer } = node(texture);
    render(row(viewer));
    const canvas = screen.getByTestId('sign-preview') as HTMLCanvasElement;
    if (!image.complete) expect(pixelOf(canvas)).toBe(0);
    await waitFor(() => expect(pixelOf(canvas)).toBe(255));
  });

  it('draws the picture when it arrives on a texture that has no image yet (needsUpdate, no upload needed)', () => {
    const texture = new Texture();
    const { viewer } = node(texture);
    render(row(viewer));
    const canvas = screen.getByTestId('sign-preview') as HTMLCanvasElement;
    expect(pixelOf(canvas)).toBe(0);
    const art = document.createElement('canvas'); art.width = 8; art.height = 8;
    const x = art.getContext('2d')!; x.fillStyle = '#00ff00'; x.fillRect(0, 0, 8, 8);
    // What the loader does when the image arrives: set it, then mark the texture.
    texture.image = art; texture.needsUpdate = true;
    expect(pixelOf(canvas)).toBe(255);
  });

  it('draws again when the material map changes between two renders (another sign, undo, redo)', () => {
    const first = document.createElement('canvas'); first.width = 8; first.height = 8;
    first.getContext('2d')!.fillRect(0, 0, 8, 8);
    const { viewer, mesh } = node(new CanvasTexture(first));
    const view = render(row(viewer));
    const canvas = screen.getByTestId('sign-preview') as HTMLCanvasElement;
    const read = () => Array.from(canvas.getContext('2d')!.getImageData(SIGN_PREVIEW_PX / 2, SIGN_PREVIEW_PX / 2, 1, 1).data);
    expect(read()).toEqual([0, 0, 0, 255]);
    const second = document.createElement('canvas'); second.width = 8; second.height = 8;
    const x = second.getContext('2d')!; x.fillStyle = '#0000ff'; x.fillRect(0, 0, 8, 8);
    (mesh.material as MeshStandardMaterial).map = new CanvasTexture(second);
    view.rerender(row(viewer, 'danger-fire'));
    expect(read()).toEqual([0, 0, 255, 255]);
  });
});
