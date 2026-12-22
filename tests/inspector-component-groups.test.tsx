// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
// plan-2665 P3. Public-only: no Private imports, including the synthetic facet below.
import { afterEach, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import { Object3D } from 'three';
import '../src/core/engine/rv-ik-target';
import '../src/core/hmi/rv-ik-path-field-renderer';
import { PropertyInspector } from '../src/core/hmi/rv-property-inspector';
import { ComponentSection, loadFieldGroups, type ComponentSectionProps } from '../src/core/hmi/rv-component-section';
import { RvExtrasEditorPlugin } from '../src/core/hmi/rv-extras-editor';
import { registerComponentSchema } from '../src/core/engine/rv-component-registry';
import { RVViewerProvider } from '../src/hooks/use-viewer';
import { FeatureLoader } from '../src/core/rv-feature-loader';
import { persistCollapsed } from '../src/core/hmi/collapse';
import { startLayoutFixture } from './helpers/start-layout-fixture';
import { modeManagerDouble } from './fixtures/mode-manager-double';
import { forceCompactViewport } from './helpers/compact-viewport';
import { warmInspectorRuleModules } from './helpers/inspector-rule-setup';
import { ensureUiMeta } from '../src/core/engine/rv-ui-meta';
import { ensureDescriptions } from '../src/core/engine/rv-component-schema-info';
import { setActiveAssetContext } from '../src/core/editor/active-asset-store';
import { setActiveEditTarget } from '../src/core/hmi/rv-edit-target';
import { releaseAllAxes } from '../src/core/engine/rv-axis-ownership';

vi.mock('../src/hooks/use-hover', () => ({ useHoveredObject: () => null }));

await Promise.all([warmInspectorRuleModules(), loadFieldGroups(), ensureUiMeta(), ensureDescriptions()]);
const offs: Array<() => void> = [];
afterEach(() => {
  cleanup(); offs.splice(0).reverse().forEach(off => off());
  setActiveAssetContext(null); setActiveEditTarget(null); releaseAllAxes(); localStorage.clear(); vi.restoreAllMocks(); vi.unstubAllGlobals();
});

// The plan names the APIs, but leaves their signatures open. This test pins the
// proposed object arguments; it asserts absence BEFORE loading an unimplemented module.
interface GroupRegistry {
  registerInspectorComponentGroup(spec: { owner: string; id: string; anchor: string; label: string; order?: number }): () => void;
  registerInspectorComponentGroupMember(spec: { owner: string; groupId: string; componentType: string; label: string; order?: number }): () => void;
}
async function groups(): Promise<GroupRegistry> {
  const modules = import.meta.glob('../src/core/hmi/rv-inspector-component-group-registry.ts');
  const load = modules['../src/core/hmi/rv-inspector-component-group-registry.ts'];
  expect(load, 'P3 generic component grouping seam is missing').toBeTypeOf('function');
  const api = await load() as GroupRegistry;
  expect(api.registerInspectorComponentGroup).toBeTypeOf('function');
  expect(api.registerInspectorComponentGroupMember).toBeTypeOf('function');
  return api;
}

async function host(data: Record<string, Record<string, unknown>>, runtime = false) {
  offs.push(forceCompactViewport(false));
  const f = await startLayoutFixture(); offs.push(() => f.doc.dispose());
  const editor = new RvExtrasEditorPlugin(); Object.assign(editor, { _viewer: f.viewer });
  Object.assign(f.viewer, { getPlugin: (id: string) => id === 'rv-extras-editor' ? editor : undefined,
    bakeRegistry: { revision: 0 }, modes: modeManagerDouble({ activeMode: 'editor' }), features: new FeatureLoader(f.viewer) });
  setActiveAssetContext({ viewer: f.viewer, doc: f.doc });
  localStorage.setItem('rv-inspector-consumed-only', 'false');
  localStorage.setItem('rv-inspector-detached', 'false');
  const node = runtime ? new Object3D() : f.target; node.name = runtime ? 'Runtime point' : node.name;
  node.userData.realvirtual = data;
  for (const type of Object.keys(data)) persistCollapsed('rv-inspector-section-collapsed', `${runtime ? '' : 'Cell/Target'}:${type}`, false);
  if (runtime) editor.selectObject(node, true); else editor.selectNode('Cell/Target', true);
  const view = render(<RVViewerProvider value={f.viewer}><PropertyInspector viewer={f.viewer} /></RVViewerProvider>);
  return { ...f, editor, node, view };
}

const headers = (name: RegExp) => screen.queryAllByRole('button', { name, expanded: true })
  .concat(screen.queryAllByRole('button', { name, expanded: false }));

it.each([false, true])('Community: IKTarget alone has one Robot point card, all point fields and no PLC teaser (runtime=%s)', async runtime => {
  const f = await host({ IKTarget: { AxisPos: [1, 2, 3, 4, 5, 6], InterpolationToTarget: 'Linear', SpeedToTarget: .5,
    LinearSpeedToTarget: 400, LinearAcceleration: 800, EnableBlending: true, BlendRadius: 12,
    WaitForSeconds: 2, PickAndPlace: true } }, runtime);
  expect(await screen.findByRole('button', { name: /^Robot point$/i })).toBeTruthy();
  expect(headers(/^Robot point$/i)).toHaveLength(1);
  expect(headers(/^IKTarget$/i)).toHaveLength(0);
  expect(screen.queryByText(/^PLC name$/i)).toBeNull();
  expect(screen.queryByText(/upgrade|commercial|unlock|Name for PLC/i)).toBeNull();
  for (const field of ['AxisPos', 'InterpolationToTarget', 'SpeedToTarget', 'LinearSpeedToTarget',
    'LinearAcceleration', 'EnableBlending', 'BlendRadius', 'WaitForSeconds', 'PickAndPlace']) {
    if (!runtime) expect(f.view.container.querySelector(`[data-field="${field}"]`), field).not.toBeNull();
  }
  if (runtime) {
    expect(screen.getByText('Linear')).toBeTruthy();
    expect(f.view.container.querySelector('input,textarea,select')).toBeNull();
  }
});

it.each([false, true])('generic grouping composes BOTH lists and live member dispose restores the ordinary card (runtime=%s)', async runtime => {
  const api = await groups();
  registerComponentSchema('GroupAnchorFixture', { AnchorValue: { type: 'number' } });
  registerComponentSchema('GroupMemberFixture', { MemberValue: { type: 'number' } });
  registerComponentSchema('GroupOtherFixture', { OtherValue: { type: 'number' } });
  const f = await host({ GroupAnchorFixture: { AnchorValue: 1 }, GroupMemberFixture: { MemberValue: 2 }, GroupOtherFixture: { OtherValue: 3 } }, runtime);
  expect(headers(/^GroupMemberFixture$/)).toHaveLength(1);
  let removeGroup!: () => void, removeMember!: () => void;
  act(() => {
    removeGroup = api.registerInspectorComponentGroup({ owner: 'group-test', id: 'group-test', anchor: 'GroupAnchorFixture', label: 'Grouped fixture' });
    removeMember = api.registerInspectorComponentGroupMember({ owner: 'group-test', groupId: 'group-test', componentType: 'GroupMemberFixture', label: 'Fixture facet', order: 10 });
  });
  offs.push(() => { removeMember(); removeGroup(); });
  await waitFor(() => expect(headers(/^Grouped fixture$/)).toHaveLength(1));
  expect(headers(/^GroupMemberFixture$/)).toHaveLength(0);
  expect(screen.getByText('Fixture facet')).toBeTruthy();
  expect(headers(/^GroupOtherFixture$/)).toHaveLength(1);
  if (runtime) expect(screen.getByText('2')).toBeTruthy();
  else expect(f.view.container.querySelectorAll('[data-field="MemberValue"]')).toHaveLength(1);
  act(removeMember);
  await waitFor(() => expect(headers(/^GroupMemberFixture$/)).toHaveLength(1));
  expect(screen.queryByText('Fixture facet')).toBeNull();
  act(removeGroup);
  await waitFor(() => expect(headers(/^GroupAnchorFixture$/)).toHaveLength(1));
});

it.each([false, true])('IKTarget plus registered synthetic MotionTarget facet yields ONE outer card; standalone remains visible (runtime=%s)', async runtime => {
  const api = await groups();
  registerComponentSchema('MotionTarget', { Variable: { type: 'string' } });
  const remove = api.registerInspectorComponentGroupMember({ owner: 'group-test', groupId: 'robot-point', componentType: 'MotionTarget', label: 'PLC name', order: 10 });
  offs.push(remove);
  const f = await host({ IKTarget: { AxisPos: [] }, MotionTarget: { Variable: 'P_Home' }, Zone: { DetectMode: 'Continuous' } }, runtime);
  expect(await screen.findByRole('button', { name: /^Robot point$/i })).toBeTruthy();
  expect(headers(/^Robot point$/i)).toHaveLength(1);
  expect(headers(/^MotionTarget$/i)).toHaveLength(0);
  expect(screen.getByText('PLC name')).toBeTruthy();
  expect(headers(/^Zone$/i)).toHaveLength(1);
  // Selecting a node without the anchor must never consume the registered member.
  const standalone = new Object3D(); standalone.name = 'Standalone';
  standalone.userData.realvirtual = { MotionTarget: { Variable: 'P_Standalone' } };
  act(() => f.editor.selectObject(standalone, true));
  await waitFor(() => expect(headers(/^MotionTarget$/i)).toHaveLength(1));
  expect(headers(/^Robot point$/i)).toHaveLength(0);
  expect(screen.queryByText('PLC name')).toBeNull();
});

it('embedded ComponentSection preserves rows while omitting its own outer card/header', async () => {
  registerComponentSchema('EmbeddedFixture', { Value: { type: 'number' } });
  const props: ComponentSectionProps & { embedded: boolean } = { embedded: true, nodePath: 'Cell/Embedded',
    componentType: 'EmbeddedFixture', data: { Value: 7 }, overriddenFields: new Set(), consumedOnly: false,
    readOnlyLive: true, onFieldEdit: vi.fn(), onFieldReset: vi.fn(), onResetComponent: vi.fn(), viewer: null, signalStore: null };
  render(<section aria-label="Outer point"><ComponentSection {...props} /></section>);
  const outer = screen.getByRole('region', { name: 'Outer point' });
  expect(within(outer).queryByRole('button', { name: 'EmbeddedFixture' }), 'embedded member must not draw a second card').toBeNull();
  expect(within(outer).getByText('7')).toBeTruthy();
});

it('generic members follow declared order and removing the anchor registration restores every normal card', async () => {
  const api = await groups();
  for (const type of ['OrderedAnchorFixture', 'FirstMemberFixture', 'SecondMemberFixture']) {
    registerComponentSchema(type, { Value: { type: 'number' } });
  }
  const f = await host({ OrderedAnchorFixture: { Value: 1 }, FirstMemberFixture: { Value: 2 }, SecondMemberFixture: { Value: 3 } });
  let removeAnchor!: () => void;
  act(() => {
    // Register the later member first: insertion order must not replace the declared order.
    offs.push(api.registerInspectorComponentGroupMember({ owner: 'group-test', groupId: 'ordered-group', componentType: 'SecondMemberFixture', label: 'Second facet', order: 20 }));
    offs.push(api.registerInspectorComponentGroupMember({ owner: 'group-test', groupId: 'ordered-group', componentType: 'FirstMemberFixture', label: 'First facet', order: 10 }));
    removeAnchor = api.registerInspectorComponentGroup({ owner: 'group-test', id: 'ordered-group', anchor: 'OrderedAnchorFixture', label: 'Ordered group' });
  });
  offs.push(removeAnchor);
  await waitFor(() => expect(headers(/^Ordered group$/)).toHaveLength(1));
  const first = screen.getByText('First facet'), second = screen.getByText('Second facet');
  expect(first.compareDocumentPosition(second) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  act(removeAnchor);
  for (const type of ['OrderedAnchorFixture', 'FirstMemberFixture', 'SecondMemberFixture']) {
    await waitFor(() => expect(headers(new RegExp(`^${type}$`))).toHaveLength(1));
  }
  expect(f.view.container.textContent).not.toContain('Ordered group');
});
