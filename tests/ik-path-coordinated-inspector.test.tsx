// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { Object3D } from 'three';
import { ComponentSection, loadFieldGroups } from '../src/core/hmi/rv-component-section';
import { COORDINATED_MOTION_FIELDS, ensureCoordinatedMotionInspector } from '../src/core/hmi/rv-ikpath-coordinated-inspector';
import { fieldRendererRegistry } from '../src/core/hmi/rv-field-renderer-registry';
import { registerWorkObjectHomeEditors } from '../src/core/hmi/rv-robot-field-editors';
import { getActiveEditTarget, setActiveEditTarget } from '../src/core/hmi/rv-edit-target';
import { getViewLockPolicy, setViewLockPolicy } from '../src/core/rv-view-lock-policy';
import { getSchemaDefaults, loadSchemaFromSpec, registerComponentSchema } from '../src/core/engine/rv-component-registry';
import { NodeRegistry } from '../src/core/engine/rv-node-registry';
import type { RVViewer } from '../src/core/rv-viewer';
import odt from '../schema/v1/rv-odt.json';

const legacyTitle = 'Legacy coordinated motion \u2013 use ST';
let previousTarget: ReturnType<typeof getActiveEditTarget>;
let previousPolicy: ReturnType<typeof getViewLockPolicy>;
beforeAll(async () => {
  registerComponentSchema('IKPath', loadSchemaFromSpec('IKPath'));
  registerWorkObjectHomeEditors();
  await loadFieldGroups();
});
beforeEach(() => {
  localStorage.clear();
  vi.stubGlobal('__RV_RELEASED_GATES__', []);
  previousTarget = getActiveEditTarget(); previousPolicy = getViewLockPolicy();
  setActiveEditTarget({ available: true, persistsTo: 'asset', setField() {}, unsetField() {},
    async withTransaction(_label, fn) { await fn(); } });
  setViewLockPolicy({});
});
afterEach(() => {
  cleanup(); setActiveEditTarget(previousTarget); setViewLockPolicy(previousPolicy);
  localStorage.clear(); vi.unstubAllGlobals(); vi.restoreAllMocks();
});

function section(data: Record<string, unknown>, componentType = 'IKPath', viewer: RVViewer | null = null) {
  const onFieldEdit = vi.fn(), onFieldReset = vi.fn(), onResetComponent = vi.fn();
  const view = render(<ComponentSection componentType={componentType} data={data} nodePath="Cell/Path"
    viewer={viewer} signalStore={null} consumedOnly overriddenFields={new Set(['TrackJumpLimit'])}
    onFieldEdit={onFieldEdit} onFieldReset={onFieldReset} onResetComponent={onResetComponent} />);
  return { ...view, onFieldEdit, onFieldReset, onResetComponent };
}
const fieldRow = (view: ReturnType<typeof section>, field: string) =>
  view.container.querySelector<HTMLElement>(`[data-field="${field}"]`);

it.each(['absent', 'defaults'])('hides an unconfigured group on mount and after a section refresh: %s', async mode => {
  const data = mode === 'defaults' ? getSchemaDefaults('IKPath') : {};
  const view = section(data);
  await act(async () => { await loadFieldGroups(); });
  expect(screen.queryByRole('button', { name: 'Coordinated motion' })).toBeNull();
  expect(screen.queryByRole('button', { name: legacyTitle })).toBeNull();
  for (const field of COORDINATED_MOTION_FIELDS) expect(fieldRow(view, field)).toBeNull();
  expect(view.onFieldEdit).not.toHaveBeenCalled();
});

it.each(['IKPath', 'IKPath_2'])('retains explicit schema defaults and empty slots without a legacy section (%s)', componentType => {
  const data = Object.fromEntries(COORDINATED_MOTION_FIELDS.map(field => [field, getSchemaDefaults('IKPath')[field]]));
  const original = structuredClone(data);
  const view = section(data, componentType);
  expect(screen.queryByRole('button', { name: legacyTitle })).toBeNull();
  for (const field of COORDINATED_MOTION_FIELDS) expect(fieldRow(view, field)).toBeNull();
  expect(data).toEqual(original);
});

it.each([
  ['SignalHold', { type: 'ComponentReference', path: 'Cell/Hold', componentType: 'PLCOutputBool' }],
  ['WorkObjectX', { type: 'ComponentReference', address: '#missing-x', componentType: 'PLCOutputFloat' }],
  ['TrackJumpLimit', 75],
  ['TrackJumpLimit', 'invalid stored value'],
  ['WorkObjectHomePos', { z: 0, x: 12, y: 0 }],
  ['CarriageFollowMode', 'Ratio'],
] as const)('shows configured %s in a closed read-only legacy group and never rewrites it', (field, value) => {
  const data = { [field]: value }, original = structuredClone(data);
  const view = section(data);
  const toggle = screen.getByRole('button', { name: legacyTitle });
  expect(toggle.getAttribute('aria-expanded')).toBe('false');
  expect(fieldRow(view, field)?.hidden).toBe(true);
  fireEvent.click(toggle);
  expect(toggle.getAttribute('aria-expanded')).toBe('true');
  expect(fieldRow(view, field)?.hidden).toBe(false);
  for (const fieldName of COORDINATED_MOTION_FIELDS) {
    const row = fieldRow(view, fieldName);
    if (!row) continue;
    expect(within(row).queryByRole('textbox')).toBeNull();
    expect(within(row).queryByRole('combobox')).toBeNull();
    expect(within(row).queryByRole('checkbox')).toBeNull();
    expect(within(row).queryByRole('button', { name: /unbind|signal for|reset/i })).toBeNull();
  }
  expect(fieldRow(view, field)?.textContent).toContain(field === 'WorkObjectX' ? '#missing-x'
    : field === 'SignalHold' ? 'Hold' : field === 'WorkObjectHomePos' ? '12' : String(value));
  expect(screen.queryByRole('button', { name: 'Use current pose' })).toBeNull();
  const reset = screen.getByRole('button', { name: /Reset .* overrides? for IKPath/ });
  expect(reset.getAttribute('aria-disabled')).toBe('true');
  fireEvent.click(reset); fireEvent.keyDown(reset, { key: 'Enter' });
  fireEvent.click(toggle); expect(toggle.getAttribute('aria-expanded')).toBe('false');
  expect(data).toEqual(original);
  expect(view.onFieldEdit).not.toHaveBeenCalled(); expect(view.onFieldReset).not.toHaveBeenCalled();
  expect(view.onResetComponent).not.toHaveBeenCalled();
});

it('ignores object key order when comparing stored vector defaults', () => {
  section({ WorkObjectHomePos: { z: 0, y: 0, x: 0 } });
  expect(screen.queryByRole('button', { name: legacyTitle })).toBeNull();
});

it('keeps carriage values inspectable without an external-axis link in legacy mode', () => {
  const view = section({ CarriageFollowMode: 'Off', CarriageFollowRatio: 0.3 });
  fireEvent.click(screen.getByRole('button', { name: legacyTitle }));
  expect(fieldRow(view, 'CarriageFollowRatio')?.textContent).toContain('0.3');
  expect(fieldRow(view, 'CarriageFollowRatio')?.hidden).toBe(false);
});

it('restores the existing editors and capture action when the gate is released', async () => {
  vi.stubGlobal('__RV_RELEASED_GATES__', ['robot.coordinatedMotionUi']);
  const registry = new NodeRegistry(); registry.registerNode('Cell/Path', new Object3D());
  const view = section({ TrackJumpLimit: 75, WorkObjectHomePos: { x: 1, y: 0, z: 0 } },
    'IKPath', { registry, on: () => () => {} } as unknown as RVViewer);
  expect(screen.getByRole('button', { name: 'Coordinated motion' }).getAttribute('aria-expanded')).toBe('true');
  expect(screen.queryByRole('button', { name: legacyTitle })).toBeNull();
  const input = await screen.findByRole('textbox', { name: 'TrackJumpLimit' }) as HTMLInputElement;
  expect(input.disabled).toBe(false);
  fireEvent.change(input, { target: { value: '80' } }); fireEvent.keyDown(input, { key: 'Enter' });
  expect(view.onFieldEdit).toHaveBeenCalledWith('TrackJumpLimit', 80);
  expect(await screen.findByRole('button', { name: 'Use current pose' })).toBeTruthy();
  expect(await screen.findByRole('textbox', { name: 'WorkObjectHomePos x' })).toBeTruthy();
});

it('covers every schema field of the coordinated group, without changing its schema or bindings', () => {
  expect([...COORDINATED_MOTION_FIELDS].sort()).toEqual(Object.entries(odt.$defs.IKPath.properties)
    .filter(([, descriptor]) => 'group' in descriptor && descriptor.group === 'Coordinated motion')
    .map(([field]) => field).sort());
  ensureCoordinatedMotionInspector();
  const data = {};
  const policy = fieldRendererRegistry.groupPresentationFor('IKPath', data, new Set(['WorkObjectX']));
  // A binding resolved from SignalLinks or placement mappings counts even with an empty raw slot.
  expect(policy?.visible).toBe(true); expect(policy?.readOnly).toBe(true); expect(data).toEqual({});
});
