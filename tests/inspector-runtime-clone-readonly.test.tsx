// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { PropertyInspector, inspectorWritePath } from '../src/core/hmi/rv-property-inspector';
import { pairCloneWithTemplate, stripRuntimeCloneExtras } from '../src/core/engine/rv-runtime-clone';
import { registerComponentSchema } from '../src/core/engine/rv-component-registry';
import { registerPrimitiveComponent } from '../src/core/engine/rv-primitive';
import { ensureUiMeta } from '../src/core/engine/rv-ui-meta';
import { ensureDescriptions } from '../src/core/engine/rv-component-schema-info';
import { loadFieldGroups } from '../src/core/hmi/rv-component-section';
import { RvExtrasEditorPlugin } from '../src/core/hmi/rv-extras-editor';
import { RVViewerProvider } from '../src/hooks/use-viewer';
import { FeatureLoader } from '../src/core/rv-feature-loader';
import { setActiveAssetContext } from '../src/core/editor/active-asset-store';
import { setActiveEditTarget } from '../src/core/hmi/rv-edit-target';
import { persistCollapsed } from '../src/core/hmi/collapse';
import { commandRegistry } from '../src/core/hmi/rv-command-registry';
import { registerInspectorSection } from '../src/core/hmi/rv-inspector-section-registry';
import { registerInspectorFieldWriter } from '../src/core/hmi/rv-inspector-field-writer-registry';
import { sectionContentRegistry, type SectionContentProps } from '../src/core/hmi/rv-section-content-registry';
import { startLayoutFixture } from './helpers/start-layout-fixture';
import { forceCompactViewport } from './helpers/compact-viewport';
import { modeManagerDouble } from './fixtures/mode-manager-double';
import { warmInspectorRuleModules } from './helpers/inspector-rule-setup';

vi.mock('../src/hooks/use-hover', () => ({ useHoveredObject: () => null }));

await Promise.all([warmInspectorRuleModules(), loadFieldGroups(), ensureUiMeta(), ensureDescriptions()]);
registerPrimitiveComponent();
const type = 'RuntimeCloneReadonlyFixture';
registerComponentSchema(type, {
  Value: { type: 'number' }, Enabled: { type: 'boolean' },
  Target: { type: 'componentRef', refType: 'MU' },
});
const releases: Array<() => void> = [];
afterEach(() => {
  cleanup(); releases.splice(0).reverse().forEach(off => off());
  setActiveAssetContext(null); setActiveEditTarget(null);
  localStorage.clear(); vi.restoreAllMocks(); vi.unstubAllGlobals();
});

async function fixture(registered: boolean) {
  releases.push(forceCompactViewport(false));
  const f = await startLayoutFixture(); releases.push(() => f.doc.dispose());
  const editor = new RvExtrasEditorPlugin(); Object.assign(editor, { _viewer: f.viewer });
  Object.assign(f.viewer, {
    getPlugin: (id: string) => id === 'rv-extras-editor' ? editor : undefined,
    bakeRegistry: { revision: 0 }, modes: modeManagerDouble({ activeMode: 'editor' }),
    features: new FeatureLoader(f.viewer),
  });
  setActiveAssetContext({ viewer: f.viewer, doc: f.doc });
  localStorage.setItem('rv-inspector-consumed-only', 'false');
  localStorage.setItem('rv-inspector-detached', 'false');
  const template = f.target;
  template.userData.realvirtual = {
    Primitive: { Shape: 'Box' }, MU: { Name: 'Pallet' }, BoxCollider: { Size: [1, 2, 3] },
    [type]: { Value: 7, Enabled: true, Target: { type: 'ComponentReference', path: 'Cell/Target', componentType: 'MU' } },
  };
  const clone = template.clone(); clone.name = 'Pallet copy';
  pairCloneWithTemplate(clone, template); stripRuntimeCloneExtras(clone);
  f.viewer.scene.add(clone);
  if (registered) f.viewer.registry!.registerNode('__mu#1', clone);
  for (const component of Object.keys(template.userData.realvirtual)) {
    persistCollapsed('rv-inspector-section-collapsed', `:${component}`, false);
    persistCollapsed('rv-inspector-section-collapsed', `Cell/Target:${component}`, false);
  }
  return { ...f, editor, template, clone,
    mount() {
      editor.selectObject(clone, true);
      return render(<RVViewerProvider value={f.viewer}><PropertyInspector viewer={f.viewer} /></RVViewerProvider>);
    },
  };
}

describe('runtime clone inspector (plan-2714 P2)', () => {
  it.each([false, true])('shows template components with no write path or editing affordances (registered=%s)', async registered => {
    const f = await fixture(registered);
    const extension = vi.fn(() => <button>Extension write</button>);
    releases.push(registerInspectorSection(f.viewer, extension));
    const before = JSON.stringify(f.template.userData);
    expect(inspectorWritePath(f.template, 'Cell/Target')).toBe('Cell/Target');
    expect(inspectorWritePath(f.clone, '__mu#1')).toBeNull();
    const ui = f.mount();
    expect(await screen.findByText('Runtime copy · not saved')).toBeTruthy();
    for (const component of Object.keys(f.template.userData.realvirtual)) {
      expect(screen.getByRole('button', { name: component, expanded: true })).toBeTruthy();
    }
    expect(screen.getByText('7')).toBeTruthy();
    expect(ui.container.querySelector('input,textarea,select,[contenteditable="true"]')).toBeNull();
    expect(screen.queryByRole('button', { name: /add component|reset|pick|browse|remove/i })).toBeNull();
    expect(screen.queryByText(/^Connections$/i)).toBeNull();
    expect(extension).not.toHaveBeenCalled();
    expect(f.clone.userData.realvirtual).toBeUndefined();
    expect(JSON.stringify(f.template.userData)).toBe(before);

    // A replacement config object on the template is read on the next editor notification.
    f.template.userData.realvirtual[type] = { ...f.template.userData.realvirtual[type], Value: 12 };
    act(() => f.editor.selectObject(f.clone, true));
    await waitFor(() => expect(screen.getByText('12')).toBeTruthy());
    expect(f.clone.userData.realvirtual).toBeUndefined();
  });

  it('renders opted-in extensions on runtime copies while hiding unflagged extensions', async () => {
    const f = await fixture(false);
    const extension = vi.fn(() => <div>Live per-copy data</div>);
    const writingExtension = vi.fn(() => <button>Extension write</button>);
    releases.push(registerInspectorSection(f.viewer, extension, { runtimeCopy: true }));
    releases.push(registerInspectorSection(f.viewer, writingExtension));
    f.mount();
    expect(await screen.findByText('Live per-copy data')).toBeTruthy();
    expect(extension).toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: 'Extension write' })).toBeNull();
    expect(writingExtension).not.toHaveBeenCalled();
  });

  it('refuses field and delayed custom-content commits; reset, keyboard and picker attempts dispatch nothing', async () => {
    const f = await fixture(true);
    let content: SectionContentProps | undefined;
    releases.push(sectionContentRegistry.register(type, async () => ({ default: (props: SectionContentProps) => {
      content = props;
      return null;
    } })));
    const writerFactory = vi.fn(() => ({ command: 'editor.setField', argument: 'value' } as const));
    releases.push(registerInspectorFieldWriter(type, 'Value', writerFactory));
    const execute = vi.spyOn(commandRegistry, 'execute');
    const applyOp = vi.spyOn(f.doc, 'applyOp');
    const write = vi.spyOn(f.editor, 'updateOverlayField');
    const resetField = vi.spyOn(f.editor, 'resetField');
    const resetComponent = vi.spyOn(f.editor, 'resetComponent');
    const resetNode = vi.spyOn(f.editor, 'resetNode');
    const before = JSON.stringify(f.template.userData);
    const history = f.doc.captureSessionState();
    const ui = f.mount();
    await waitFor(() => expect(content?.readOnly).toBe(true));
    expect(content?.node).toBe(f.clone);
    expect(content?.nodePath).toBe('');
    expect(writerFactory).not.toHaveBeenCalled();
    const retainedCommit = content!.onFieldEdit;

    await act(async () => {
      if (retainedCommit === undefined) {
        expect(retainedCommit).toBeUndefined();
      } else {
        expect(await retainedCommit('Value', 99)).toMatchObject({ ok: false });
        expect(await retainedCommit('Target', null, true)).toMatchObject({ ok: false });
      }
    });
    // Read-only values cannot admit text, reset shortcuts or a reference picker.
    for (const field of ['Value', 'Enabled', 'Target']) {
      const row = ui.container.querySelector<HTMLElement>(`[data-field="${field}"]`)!;
      expect(row).not.toBeNull();
      expect(row.querySelector('input,button,textarea,select')).toBeNull();
      fireEvent.doubleClick(row); fireEvent.keyDown(row, { key: 'Enter' });
      fireEvent.keyDown(row, { key: 'Delete' }); fireEvent.keyDown(row, { key: 'Backspace' });
    }
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.queryByRole('button', { name: /reset|pick|browse|add component/i })).toBeNull();
    act(() => f.editor.selectNode('Cell/Target', true));
    await act(async () => {
      if (retainedCommit === undefined) {
        expect(retainedCommit).toBeUndefined();
      } else {
        expect(await retainedCommit('Value', 101, true)).toMatchObject({ ok: false });
      }
    });
    expect(execute).not.toHaveBeenCalled(); expect(applyOp).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();
    for (const reset of [resetField, resetComponent, resetNode]) expect(reset).not.toHaveBeenCalled();
    expect(JSON.stringify(f.template.userData)).toBe(before);
    expect(f.doc.captureSessionState()).toEqual(history);
  });
});
