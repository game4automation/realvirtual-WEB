// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { Object3D, Quaternion, Scene } from 'three';
import { bootRealLoaderViewer } from './helpers/nested-placement-fixture';
import { getActiveEditTarget, setActiveEditTarget } from '../src/core/hmi/rv-edit-target';
import { FieldRow } from '../src/core/hmi/rv-field-row';
import { getFieldUnit } from '../src/core/hmi/rv-inspector-helpers';
import { makeEffectiveReader, visibleWhen } from '../src/core/hmi/rv-field-visibility';
import { ensureUiMeta } from '../src/core/engine/rv-ui-meta';
import type { ComponentContext } from '../src/core/engine/rv-component-registry';
import { applySchema, loadSchemaFromSpec, registerComponentSchema } from '../src/core/engine/rv-component-registry';
import { exportAssetGlb } from '../src/core/editor/rv-asset-glb-export';
import { disposeLoadedSubtree } from '../src/core/engine/rv-scene-loader';
import { loadBakedGLB } from './helpers/load-baked-glb';
import { bakeIntoGlb, makeRegistryBakeResolver } from '../src/core/hmi/scene/rv-scene-glb-bake';
import { materialise } from '../src/core/hmi/scene/rv-scene-edits';
import { fieldRendererRegistry } from '../src/core/hmi/rv-field-renderer-registry';
import { ensureExternalAxisInspector } from '../src/core/hmi/rv-external-axis-inspector-entry';
import { withFieldConstraints } from '../src/core/engine/rv-component-schema-fields';
import { describeComponentType } from '../src/core/engine/rv-component-schema-info';
import { ComponentSection } from '../src/core/hmi/rv-component-section';
import { makeInlineSlotFixture } from './_inline-slot-fixture';
import { RVIKPath } from '../src/core/engine/rv-ik-path';
import { resetExternalAxisLinks } from '../src/core/engine/rv-external-axis-registry';
import { buildRig, RAIL, SIX } from './helpers/external-axis-rig';
import type { RVViewer } from '../src/core/rv-viewer';

afterEach(() => { cleanup(); resetExternalAxisLinks(); vi.restoreAllMocks(); });

describe('V2 shared inspector metadata and editors', () => {
  // Thomas 05.12. (plan-2645 D15): coordinated motion is legacy in the normal UI and editable only in the
  // development stage. These tests cover the field editors, so they run with that gate released;
  // the hidden/legacy default is covered by ik-path-coordinated-inspector.test.tsx.
  beforeEach(() => { vi.stubGlobal('__RV_RELEASED_GATES__', ['robot.coordinatedMotionUi']); });
  afterEach(() => { vi.unstubAllGlobals(); });
  it('renders every new signal slot through the standard slot row on a fresh IKPath', async () => {
    await ensureUiMeta();
    const f = makeInlineSlotFixture();
    registerComponentSchema('IKPath', RVIKPath.schema);
    f.node.userData.realvirtual = { IKPath: {} };
    f.registry.register('IKPath', f.nodePath, new RVIKPath(f.node));
    try {
      render(<ComponentSection viewer={f.viewer} signalStore={f.store} nodePath={f.nodePath}
        componentType="IKPath" data={{}} overriddenFields={new Set()} consumedOnly
        onFieldEdit={() => {}} onFieldReset={() => {}} onResetComponent={() => {}} />);
      for (const slot of ['SignalHold', 'WorkObjectX', 'WorkObjectY', 'WorkObjectZ', 'WorkObjectA',
        'WorkObjectB', 'WorkObjectC', 'WorkObjectValid', 'TrackFault', 'InSync']) {
        expect(visibleWhen('IKPath', slot, {}), slot).toBe(true);
        // An uninitialised instance has no SlotIO contracts yet. The standard
        // unavailable slot row retains its schema label and never becomes a text input.
        const row = await screen.findByTestId(`slot-row-unavailable-${slot}`);
        expect(row.getAttribute('data-rv-slot-kind')).toBe('unavailable');
        expect(row.textContent).toContain(slot);
        expect(row.textContent).toContain('Unavailable');
        expect(within(row).queryByRole('textbox')).toBeNull();
      }
    } finally { cleanup(); f.mgr.dispose(); }
  });

  it('renders an initialised SignalHold as the standard bindable direct slot', async () => {
    await ensureUiMeta();
    registerComponentSchema('IKPath', RVIKPath.schema);
    const f = makeInlineSlotFixture();
    f.node.userData.realvirtual = { IKPath: {} };
    const instance = new RVIKPath(f.node);
    f.registry.register('IKPath', f.nodePath, instance);
    instance.init({ registry: f.registry, signalStore: f.store, scene: new Scene() } as ComponentContext);
    try {
      render(<ComponentSection viewer={f.viewer} signalStore={f.store} nodePath={f.nodePath}
        componentType="IKPath" data={{}} overriddenFields={new Set()} consumedOnly
        onFieldEdit={() => {}} onFieldReset={() => {}} onResetComponent={() => {}} />);
      const row = await screen.findByTestId('slot-row-.-direct-property-SignalHold');
      expect(row.textContent).toContain('not linked');
      expect(within(row).getByLabelText('signal for SignalHold')).toBeTruthy();
    } finally { cleanup(); instance.dispose(); f.mgr.dispose(); }
  });

  it('distinguishes stored values, explicit defaults and empty slots from schema defaults', async () => {
    await ensureUiMeta();
    expect(visibleWhen('IKPath', 'WorkObjectHomePos', {})).toBe(false);
    expect(visibleWhen('IKPath', 'WorkObjectHomePos', { WorkObjectX: null })).toBe(false);
    for (const field of ['WorkObjectHomePos', 'WorkObjectHomeRot', 'TrackJumpLimit',
      'TrackJumpLimitRot', 'InSyncTolerance', 'InSyncToleranceRot']) {
      expect(visibleWhen('IKPath', field, {}), field).toBe(false);
      for (const data of [{ WorkObjectX: { type: 'ComponentReference', address: '#pose-x', componentType: 'PLCOutputFloat' } },
        { WorkObjectHomeRot: { x: 0, y: 0, z: 0 } }, { TrackJumpLimit: 50 }]) {
        expect(visibleWhen('IKPath', field, data), field).toBe(true);
      }
    }
    for (const data of [{ WorkObjectX: { type: 'ComponentReference', address: '#pose-x', componentType: 'PLCOutputFloat' } },
      { WorkObjectHomeRot: { x: 0, y: 0, z: 0 } }, { TrackJumpLimit: 50 }, { InSync: { unresolvedPath: 'Gone' } }]) {
      expect(visibleWhen('IKPath', 'WorkObjectHomePos', data)).toBe(true);
      expect(visibleWhen('IKPath', 'WorkObjectA', data)).toBe(true);
    }
    const reader = makeEffectiveReader('IKPath', {});
    expect(reader('TrackJumpLimit')).toBe(50);
    expect(reader.hasStored?.('TrackJumpLimit')).toBe(false);
    expect(makeEffectiveReader('IKPath', { TrackJumpLimit: 50 }).hasStored?.('TrackJumpLimit')).toBe(true);
  });

  it.each([false, true])('shows carriage fields only with a linked ExternalAxis=%s', async rail => {
    await ensureUiMeta();
    ensureExternalAxisInspector();
    const h = buildRig(SIX(), RAIL, [{ axisPos: [0, 0, 0, 0, 0, 0], railMm: 0 }], rail);
    try {
      h.registry.registerNode('Robot/Path', h.path.node);
      const at = { nodePath: 'Robot/Path', viewer: { registry: h.registry } as RVViewer };
      expect(fieldRendererRegistry.isFieldVisible('IKPath', 'CarriageFollowMode', {}, at)).toBe(rail);
      for (const mode of ['Off', 'Ratio', 'External']) for (const field of ['CarriageFollowRatio', 'CarriageLag', 'CarriageReserve'])
        expect(fieldRendererRegistry.isFieldVisible('IKPath', field, { CarriageFollowMode: mode }, at)).toBe(rail && mode === 'Ratio');
    } finally { const robot = h.path.robot; h.path.dispose(); robot?.dispose(); }
  });

  it('reports code visibility only on the IKPath fields governed by the external-axis predicate', async () => {
    await ensureUiMeta(); ensureExternalAxisInspector();
    const fields = withFieldConstraints('IKPath', describeComponentType('IKPath', null)!.fields);
    expect(fields.filter(f => f.visibility === 'code').map(f => f.name).sort())
      .toEqual(['CarriageFollowMode', 'CarriageFollowRatio', 'CarriageLag', 'CarriageReserve']);
    for (const name of ['SignalHold', 'SignalStart', 'StartPath', 'WorkObjectX', 'WorkObjectHomePos']) {
      expect(fields.find(f => f.name === name), name).not.toHaveProperty('visibility');
    }
  });

  it('keeps the existing LoadStack.CartonSize mm vector inside a narrow field row', () => {
    const edit = vi.fn(), descriptor = loadSchemaFromSpec('LoadStack').CartonSize;
    const { container } = render(<div style={{ width: 240 }}><FieldRow fieldName="CartonSize"
      value={{ x: 400, y: 300, z: 250 }} descriptor={descriptor} status="consumed"
      isOverridden={false} viewer={null} signalStore={null} unit={getFieldUnit('LoadStack', 'CartonSize')}
      onEdit={edit} onReset={() => {}} /><FieldRow fieldName="CartonSizeWithoutSuffix"
      value={{ x: 400, y: 300, z: 250 }} descriptor={descriptor} status="consumed"
      isOverridden={false} viewer={null} signalStore={null} onEdit={edit} onReset={() => {}} /></div>);
    const [row, baseline] = container.querySelectorAll<HTMLElement>('.rv-inspector-row');
    expect(within(row).getAllByRole('textbox')).toHaveLength(3);
    expect(within(row).queryAllByText('mm')).toHaveLength(0);
    const bounds = row.getBoundingClientRect();
    expect(bounds.width).toBe(240);
    const valueBounds = row.querySelector('.rv-inspector-field')!.getBoundingClientRect();
    const baselineBounds = baseline.querySelector('.rv-inspector-field')!.getBoundingClientRect();
    expect(valueBounds.width).toBe(baselineBounds.width);
    expect(valueBounds.left).toBe(baselineBounds.left);
    for (const input of within(row).getAllByRole('textbox')) {
      const cell = input.closest('.MuiOutlinedInput-root')!.getBoundingClientRect();
      expect(cell.width).toBeGreaterThan(0);
      expect(input.getBoundingClientRect().width).toBeGreaterThan(0);
      expect(cell.left).toBeGreaterThanOrEqual(bounds.left);
      expect(cell.right).toBeLessThanOrEqual(bounds.right + 1);
    }
    expect(row.scrollWidth).toBeLessThanOrEqual(row.clientWidth + 1);
    expect(edit).not.toHaveBeenCalled();
  });

  it.each(['WorkObjectHomePos', 'WorkObjectHomeRot'] as const)('uses three shared numeric inputs with the schema unit for %s', async field => {
    await ensureUiMeta();
    const edit = vi.fn(), unit = getFieldUnit('IKPath', field)!;
    const root = new Object3D(); root.name = 'Cell';
    const path = new Object3D(); path.name = 'Path'; root.add(path);
    const data = { [field]: { x: 0, y: 0, z: 0 } };
    path.userData.realvirtual = { IKPath: data };
    const { h } = await bootRealLoaderViewer(), { viewer } = h;
    const previousEditTarget = getActiveEditTarget();
    const registration = vi.spyOn(fieldRendererRegistry, 'register');
    try {
      expect(viewer.features.isActive('robot-quick-program')).toBe(false);
      await viewer.loadModel('workobject-home.glb', { data: await exportAssetGlb(root), selfContained: true });
      expect(viewer.features.isActive('robot-quick-program')).toBe(true);
      expect(registration).toHaveBeenCalledWith(expect.objectContaining({ componentType: 'IKPath', fieldName: field, layout: 'value' }));
      const registry = viewer.registry!;
      expect(registry.getAll('RobotIK')).toHaveLength(0);
      expect(registry.getAll('IKTarget')).toHaveLength(0);
      const paths = registry.getAll<RVIKPath>('IKPath');
      expect(paths).toHaveLength(1);
      const node = paths[0].instance.node, nodePath = registry.getPathForNode(node)!;
      setActiveEditTarget({ available: true, setField() {}, unsetField() {}, async withTransaction(_label, fn) { await fn(); } });
      render(<ComponentSection viewer={viewer} signalStore={viewer.signalStore} nodePath={nodePath}
        componentType="IKPath" data={node.userData.realvirtual.IKPath} fields={[field]}
        isFieldVisible={name => name === field} overriddenFields={new Set()} consumedOnly
        onFieldEdit={(name, value) => edit(name, value)} onFieldReset={() => {}} onResetComponent={() => {}} />);
      const x = await screen.findByRole('textbox', { name: `${field} x` });
      const row = x.closest<HTMLElement>('.rv-inspector-row')!;
      expect(within(row).getAllByRole('textbox')).toHaveLength(3);
      for (const axis of ['x', 'y', 'z']) expect(within(row).getByRole('textbox', { name: `${field} ${axis}` })).toBeTruthy();
      expect(within(row).getAllByText(unit)).toHaveLength(1);
      expect(edit).not.toHaveBeenCalled();
      fireEvent.change(x, { target: { value: '12.123456789' } }); fireEvent.keyDown(x, { key: 'Enter' });
      expect(edit).toHaveBeenCalledExactlyOnceWith(field, { x: 12.123456789, y: 0, z: 0 });
    } finally { cleanup(); setActiveEditTarget(previousEditTarget); h.dispose(); }
  }, 180_000);

  it('keeps an invalid stored home angle visible and unchanged, and refuses another invalid edit', () => {
    const edit = vi.fn(), descriptor = loadSchemaFromSpec('IKPath').WorkObjectHomeRot;
    render(<FieldRow fieldName="WorkObjectHomeRot" value={{ x: 400, y: 0, z: 0 }} descriptor={descriptor}
      status="consumed" isOverridden={false} viewer={null} signalStore={null}
      unit={getFieldUnit('IKPath', 'WorkObjectHomeRot')} onEdit={edit} onReset={() => {}} />);
    const input = screen.getByRole('textbox', { name: 'WorkObjectHomeRot x' }) as HTMLInputElement;
    expect(input.value).toBe('400'); fireEvent.blur(input); expect(edit).not.toHaveBeenCalled();
    fireEvent.change(input, { target: { value: '361' } }); fireEvent.keyDown(input, { key: 'Enter' });
    expect(edit).not.toHaveBeenCalled();
    expect(screen.getByRole('alert').textContent).toContain('Range');
  });

  it('uses the bounded seconds editor for lag and a switch for reserve', () => {
    const edit = vi.fn(), schema = loadSchemaFromSpec('IKPath');
    render(<><FieldRow fieldName="CarriageLag" value={0} descriptor={schema.CarriageLag}
      status="consumed" isOverridden={false} viewer={null} signalStore={null}
      unit={getFieldUnit('IKPath', 'CarriageLag')} onEdit={edit} onReset={() => {}} />
      <FieldRow fieldName="CarriageReserve" value={false} descriptor={schema.CarriageReserve}
        status="consumed" isOverridden={false} viewer={null} signalStore={null} onEdit={edit} onReset={() => {}} /></>);
    expect(screen.getByText('s')).toBeTruthy();
    const input = screen.getByRole('textbox', { name: 'CarriageLag' });
    expect(input.getAttribute('min')).toBe('0');
    expect(input.getAttribute('max')).toBe('10');
    fireEvent.change(input, { target: { value: '11' } }); fireEvent.keyDown(input, { key: 'Enter' });
    // FieldRow commits only the value; ComponentSection supplies the field name.
    expect(edit).toHaveBeenCalledExactlyOnceWith(10);
    edit.mockClear();
    fireEvent.change(input, { target: { value: '0.3' } }); fireEvent.keyDown(input, { key: 'Enter' });
    expect(edit).toHaveBeenCalledWith(0.3);
    edit.mockClear();
    fireEvent.click(screen.getByRole('checkbox', { name: 'CarriageReserve' }));
    expect(edit).toHaveBeenCalledExactlyOnceWith(true);
  });
});

function jsonOfGlb(bytes: ArrayBuffer | Uint8Array): { nodes?: Array<{ extras?: { realvirtual?: Record<string, unknown> } }> } {
  const data = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength), length = view.getUint32(12, true);
  return JSON.parse(new TextDecoder().decode(data.subarray(20, 20 + length)));
}
function savedPath(bytes: ArrayBuffer | Uint8Array): Record<string, unknown> {
  const data = jsonOfGlb(bytes).nodes?.map(node => node.extras?.realvirtual?.IKPath).find(Boolean);
  expect(data).toBeDefined(); return data as Record<string, unknown>;
}

describe('WorkObject home GLB save/reload boundary', () => {
  it.each([90, -90, 89.999999, -89.999999, 31.123456789])('preserves exact authored Unity values and runtime orientation at X=%s', async x => {
    const root = new Object3D(); root.name = 'Cell';
    const path = new Object3D(); path.name = 'Path'; root.add(path);
    const data = { WorkObjectHomePos: { x: 123.123456789, y: -456.987654321, z: 789.123456789 },
      WorkObjectHomeRot: { x, y: -133.123456789, z: 72.987654321 } };
    path.userData.realvirtual = { IKPath: structuredClone(data) };
    const loaded: Record<string, unknown> = {};
    applySchema(loaded, loadSchemaFromSpec('IKPath'), data);
    const stored = savedPath(await exportAssetGlb(root));
    expect(stored.WorkObjectHomePos).toEqual(data.WorkObjectHomePos);
    expect(stored.WorkObjectHomeRot).toEqual(data.WorkObjectHomeRot);
    const reloaded: Record<string, unknown> = {};
    applySchema(reloaded, loadSchemaFromSpec('IKPath'), stored);
    const a = loaded.WorkObjectHomeRot as Quaternion, b = reloaded.WorkObjectHomeRot as Quaternion;
    expect(1 - Math.abs(a.dot(b))).toBeLessThan(1e-12);
    expect(path.userData.realvirtual.IKPath).toEqual(data);
  });

  it.each([90, -90, 89.999999, -89.999999, 31.123456789].flatMap(x =>
    (['fast', 'full'] as const).map(savePath => ({ x, savePath }))))('keeps the authored triplet byte-identical through document load/save at X=$x ($savePath)', async ({ x, savePath }) => {
    const root = new Object3D(); root.name = 'Cell';
    const path = new Object3D(); path.name = 'Path'; root.add(path);
    const authored = { x, y: -133.123456789, z: 72.987654321 };
    path.userData.realvirtual = { IKPath: { WorkObjectHomeRot: authored } };
    const source = await exportAssetGlb(root);
    const loaded = await loadBakedGLB('workobject.glb', new Scene(), {
      data: source, expectChunks: false, loadKinematicsSidecar: false,
    });
    try {
      const node = loaded.root.getObjectByName('Path')!;
      expect(node).toBeDefined();
      expect(node.userData.realvirtual.IKPath.WorkObjectHomeRot).toEqual(authored);
      expect(node.userData.realvirtual.IKPath.WorkObjectHomeRot.isQuaternion).not.toBe(true);
      const runtime: Record<string, unknown> = {};
      applySchema(runtime, loadSchemaFromSpec('IKPath'), node.userData.realvirtual.IKPath);
      expect((runtime.WorkObjectHomeRot as Quaternion).isQuaternion).toBe(true);
      // Normal saves use authored values. They must not rewrite equivalent angle
      // representations or throw away a degree of freedom at exact gimbal lock.
      const resolver = makeRegistryBakeResolver(loaded.registry, loaded.composition?.frames ?? []);
      const parentPath = loaded.registry.getPathForNode(node)!;
      const edits = materialise(savePath === 'fast' ? [] : [{ id: 'test:add', ts: 1, schemaV: 1,
        kind: 'addNode', nodePath: `${parentPath}/Marker`, spec: { parentPath, name: 'Marker',
          position: [0, 0, 0], quaternion: [0, 0, 0, 1], scale: [1, 1, 1], components: { IKTarget: {} } } }]);
      const saved = await bakeIntoGlb(source, edits, resolver, { expectedNames: loaded.registry.getGltfNodeNames() });
      expect(saved.path).toBe(savePath);
      expect(new TextEncoder().encode(JSON.stringify(savedPath(saved.glb).WorkObjectHomeRot)))
        .toEqual(new TextEncoder().encode(JSON.stringify(savedPath(source).WorkObjectHomeRot)));
      const reloaded: Record<string, unknown> = {};
      applySchema(reloaded, loadSchemaFromSpec('IKPath'), savedPath(saved.glb));
      expect(1 - Math.abs((runtime.WorkObjectHomeRot as Quaternion).dot(reloaded.WorkObjectHomeRot as Quaternion)))
        .toBeLessThan(1e-12);
      expect(node.userData.realvirtual.IKPath.WorkObjectHomeRot).toEqual(authored);
    } finally { disposeLoadedSubtree(loaded.registry, loaded.root); }
  });
});
