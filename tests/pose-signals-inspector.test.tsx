// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { RVViewer } from '../src/core/rv-viewer';
import { ReferencePickerRow } from '../src/core/hmi/ReferencePickerRow';
import { FieldRow } from '../src/core/hmi/rv-field-row';
import { ComponentSection } from '../src/core/hmi/rv-component-section';
import { ruleCheckFor } from '../src/core/hmi/rv-inspector-rules';
import { ensureUiMeta } from '../src/core/engine/rv-ui-meta';
import { RVPoseSignals } from '../src/core/engine/rv-pose-signals';
import { applySchema } from '../src/core/engine/rv-component-registry';
import { poseFixture, poseRef } from './helpers/pose-signals-fixture';
import { setActiveAssetContext } from '../src/core/editor/active-asset-store';
import { loadFieldGroups } from '../src/core/hmi/rv-component-section';
import { setAssetReference } from '../src/core/engine/rv-asset-reference';
import { setFieldReferenceContext } from '../src/core/engine/rv-reference-context';

afterEach(() => { cleanup(); setActiveAssetContext(null); });

it.each([
  ['missing', {}],
  ['undefined', { Frame: undefined }],
  ['null', { Frame: null }],
  ['World', { Frame: 'World' }],
] as const)('Frame uses the materialised schema default in the standard enum editor for %s', (_label, extras) => {
  const loaded: Record<string, unknown> = {};
  const before = { ...extras };
  // The loader materialises absent/null defaults; the shared editor deliberately
  // preserves out-of-enum current values (inspector-editors 4, field-enum-from-schema.test.tsx).
  applySchema(loaded, RVPoseSignals.schema, extras);
  expect(RVPoseSignals.schema.Frame.default).toBe('World');
  expect(loaded.Frame).toBe('World');
  expect(extras).toEqual(before);
  const onEdit = vi.fn();
  render(<FieldRow fieldName="Frame" value={loaded.Frame} descriptor={RVPoseSignals.schema.Frame}
    status="consumed" isOverridden={false} onEdit={onEdit} onReset={() => {}} viewer={null} signalStore={null} />);
  expect(screen.queryByRole('textbox')).toBeNull();
  expect(screen.getByRole('combobox').textContent).toBe('World');
  expect(onEdit).not.toHaveBeenCalled();
  fireEvent.mouseDown(screen.getByRole('combobox'));
  expect(screen.getAllByRole('option').map(n => n.textContent)).toEqual(['World', 'Parent', 'Node']);
  fireEvent.click(screen.getByRole('option', { name: 'Node' })); expect(onEdit).toHaveBeenCalledWith('Node');
});

it('the standard node picker refuses Source identity before committing, exposes an error, and respects readonly', async () => {
  await ensureUiMeta(); const f = poseFixture();
  const viewer = { registry: f.registry, currentModelRoot: f.root } as unknown as RVViewer;
  const data = { Frame: 'Node', Source: poseRef('#source'), Reference: null };
  const onEdit = vi.fn();
  const check = ruleCheckFor('PoseSignals', 'Reference', data, { viewer, nodePath: 'Cell/owner' });
  const props = { fieldName: 'Reference', value: null, target: { kind: 'node' as const }, viewer, nodePath: 'Cell/owner', onEdit, validate: check.refusal };
  const rendered = render(<ReferencePickerRow {...props} />);
  fireEvent.click(screen.getByRole('button', { name: 'Reference: choose node' }));
  fireEvent.click(await screen.findByRole('option', { name: 'source' }));
  expect(onEdit).not.toHaveBeenCalled(); expect((await screen.findByRole('alert')).textContent).toContain('Reference must differ');
  fireEvent.click(screen.getByRole('button', { name: 'Reference: choose node' }));
  fireEvent.click(await screen.findByRole('option', { name: 'frame' }));
  await waitFor(() => expect(onEdit).toHaveBeenCalledTimes(1)); expect(screen.queryByRole('alert')).toBeNull();
  rendered.rerender(<ReferencePickerRow {...props} disabled />);
  const picker = screen.getByRole('button', { name: 'Reference: choose node' });
  expect((picker as HTMLButtonElement).disabled).toBe(true);
  fireEvent.click(picker); fireEvent.keyDown(picker, { key: 'ArrowDown' });
  expect(screen.queryByRole('listbox')).toBeNull(); expect(onEdit).toHaveBeenCalledTimes(1);
  f.component.dispose();
});

it.each(['World', 'Parent', 'Node'])('a stored Reference stays visible for Frame=%s; showing the component authors nothing', async Frame => {
  await ensureUiMeta(); await loadFieldGroups(); const f = poseFixture(); const onFieldEdit = vi.fn();
  setActiveAssetContext({ viewer: {} as RVViewer, doc: {} as never });
  const data = { Frame, Source: poseRef('#source'), Reference: poseRef('#frame'),
    X: null, Y: null, Z: null, A: null, B: null, C: null, Active: true, Valid: null };
  const props = { nodePath: 'Cell/owner', componentType: 'PoseSignals', data, overriddenFields: new Set<string>(), consumedOnly: true,
    onFieldEdit, onFieldReset() {}, onResetComponent() {}, viewer: null, signalStore: null };
  const rendered = render(<ComponentSection {...props} />);
  expect(await screen.findByRole('button', { name: 'Reference: choose node' })).toBeTruthy();
  expect(screen.getByRole('combobox', { name: 'Frame' })).toBeTruthy();
  expect(screen.getByRole('checkbox', { name: 'Active' })).toBeTruthy();
  expect(Array.from(rendered.container.querySelectorAll('[data-testid^="rv-field-group-"]'))
    .map(heading => heading.textContent)).toEqual(['Frame', 'Position', 'Orientation', 'Status']);
  expect(Array.from(rendered.container.querySelectorAll<HTMLElement>('[data-field]'))
    .map(row => row.dataset.field)).toEqual(['Frame', 'X', 'Y', 'Z', 'A', 'B', 'C', 'Active', 'Valid']);
  const frameRow = rendered.container.querySelector('[data-field="Frame"]')!;
  const sourcePicker = screen.getByRole('button', { name: 'Source: choose node' });
  const referencePicker = screen.getByRole('button', { name: 'Reference: choose node' });
  expect(frameRow.compareDocumentPosition(sourcePicker) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(sourcePicker.compareDocumentPosition(referencePicker) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  rendered.rerender(<ComponentSection {...props} data={{ ...data, Frame: 'Node' }} />);
  expect(await screen.findByRole('button', { name: 'Reference: choose node' })).toBeTruthy();
  expect(onFieldEdit).not.toHaveBeenCalled(); expect(data.Frame).toBe(Frame);
  expect(data.Reference).toEqual(poseRef('#frame'));
  f.component.dispose();
});

it.each(['World', 'Parent'])('an empty Reference follows Frame=%s and becomes visible for Node without authoring a value', async Frame => {
  await ensureUiMeta(); await loadFieldGroups(); const f = poseFixture(), onFieldEdit = vi.fn();
  setActiveAssetContext({ viewer: {} as RVViewer, doc: {} as never });
  const data = { Frame, Source: poseRef('#source'), Reference: null };
  const props = { nodePath: 'Cell/owner', componentType: 'PoseSignals', data, overriddenFields: new Set<string>(), consumedOnly: true,
    onFieldEdit, onFieldReset() {}, onResetComponent() {}, viewer: null, signalStore: null };
  const rendered = render(<ComponentSection {...props} />);
  await waitFor(() => expect(screen.getByRole('combobox', { name: 'Frame' })).toBeTruthy());
  expect(screen.queryByRole('button', { name: 'Reference: choose node' })).toBeNull();
  rendered.rerender(<ComponentSection {...props} data={{ ...data, Frame: 'Node' }} />);
  expect(await screen.findByRole('button', { name: 'Reference: choose node' })).toBeTruthy();
  expect(onFieldEdit).not.toHaveBeenCalled(); expect(data.Reference).toBeNull();
  f.component.dispose();
});

it.each([
  ['Robot', 'Frame', 'node'],
  ['Cartesian', 'Kinematics', 'RobotIK or AssetSocket'],
  ['Cartesian', 'WorkObject', 'node'],
])('MotionGroup Kind=%s retains its stored %s reference outside the active condition', async (Kind, field, target) => {
  await ensureUiMeta(); await loadFieldGroups(); const onFieldEdit = vi.fn();
  setActiveAssetContext({ viewer: {} as RVViewer, doc: {} as never });
  const reference = poseRef('#unresolved-target', field === 'Kinematics' ? 'RobotIK' : '');
  const data = { Kind, [field]: reference }, before = structuredClone(data);
  render(<ComponentSection nodePath="Cell/motion" componentType="MotionGroup" data={data}
    overriddenFields={new Set<string>()} consumedOnly onFieldEdit={onFieldEdit}
    onFieldReset={() => {}} onResetComponent={() => {}} viewer={null} signalStore={null} />);
  expect(await screen.findByRole('button', { name: `${field}: choose ${target}` })).toBeTruthy();
  expect(data).toEqual(before); expect(onFieldEdit).not.toHaveBeenCalled();
});

it('validates a picker input against an inherited Source in its storing document, across a placement boundary', async () => {
  await ensureUiMeta(); const f = poseFixture();
  const placement = f.node('placement'); setAssetReference(placement, { assetId: 'asset' });
  f.registry.registerSubtreeIds(placement);
  const owner = f.node('nested-owner', placement); f.registry.registerOccurrence(placement, 'placement');
  f.registry.registerNode('Cell/placement/nested-owner', owner);
  setFieldReferenceContext(owner, 'PoseSignals', 'Source', { occurrence: '' });
  const viewer = { registry: f.registry, currentModelRoot: f.root } as unknown as RVViewer;
  const data = { Frame: 'Node', Source: poseRef('#source'), Reference: null };
  const check = ruleCheckFor('PoseSignals', 'Reference', data, { viewer, nodePath: 'Cell/placement/nested-owner' });
  const before = JSON.stringify(owner.userData);
  expect(check.refusal({ type: 'ComponentReference', componentType: '', path: 'parent/source' })).toBe('Reference must differ from Source.');
  expect(JSON.stringify(owner.userData)).toBe(before); // validation never writes ids or a field
  f.component.dispose();
});
