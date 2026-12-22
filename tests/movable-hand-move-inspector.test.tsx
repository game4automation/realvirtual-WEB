// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { Group, PerspectiveCamera, Scene } from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { RVMovable } from '../src/core/engine/rv-free-body';
import { applySchema, type ComponentContext } from '../src/core/engine/rv-component-registry';
import { exportAssetGlb } from '../src/core/editor/rv-asset-glb-export';
import { fieldRendererRegistry } from '../src/core/hmi/rv-field-renderer-registry';
import { ComponentSection } from '../src/core/hmi/rv-component-section';
import { ensureUiMeta } from '../src/core/engine/rv-ui-meta';
import { movableFixture } from './helpers/movable-hand-fixture';
import { movableHoverEntries } from '../src/core/hmi/movable-hover-menu';
import { hoverMenuFor, type HoverMenuContext, type HoverMenuEntry } from '../src/core/hmi/hover-menu-registry';
import { registerHoverMenu } from '../src/core/hmi/register-hover-menu';
import { UIPluginRegistry } from '../src/core/rv-ui-registry';
import { CommandRegistry } from '../src/core/hmi/rv-command-registry';
import { useCommandView } from '../src/core/hmi/rv-command-view';
import { ensureMovableCommandsRegistered } from '../src/core/hmi/movable-command-descriptors';
import { MovableGizmoController } from '../src/core/engine/rv-hand-move-gizmo';
import type { HandMoveHost } from '../src/core/engine/rv-hand-move-gesture';
import { activate } from '../src/features/movable.body';
import type { RVViewerPlugin } from '../src/core/rv-plugin';
import type { RVViewer } from '../src/core/rv-viewer';

const offs: Array<() => void> = [];
beforeEach(() => vi.stubGlobal('__RV_RELEASED_GATES__', ['movable.handMove']));
afterEach(() => { cleanup(); offs.splice(0).reverse().forEach(off => off()); vi.unstubAllGlobals(); });

function section(data: Record<string, unknown> = {}) {
  const onFieldEdit = vi.fn();
  render(<ComponentSection componentType="Movable" nodePath="Cell/drag_crate" data={data} viewer={null} signalStore={null}
    overriddenFields={new Set()} consumedOnly onFieldEdit={onFieldEdit} onFieldReset={() => {}} onResetComponent={() => {}} />);
  return onFieldEdit;
}

function MenuButton({ entry, ctx, commands }: { entry: HoverMenuEntry; ctx: HoverMenuContext; commands: CommandRegistry }) {
  const view = useCommandView({ id: entry.command.id, args: () => entry.command.args(ctx), viewer: ctx.viewer }, commands);
  return <button disabled={view.disabled} onClick={view.onClick}>{typeof entry.label === 'string' ? entry.label : entry.label(ctx)}</button>;
}

describe('Movable schema, inspector and hover command views', () => {
  it('Rotate and SnapDeg use the generic standard editors, no component-specific renderer (inspector-editors 1-3)', () => {
    expect(fieldRendererRegistry.getRenderer('Movable', 'Rotate')).toBeNull();
    expect(fieldRendererRegistry.getRenderer('Movable', 'SnapDeg')).toBeNull();
  });
  it('seeds a real selection editor for Rotate, states its physics restriction and commits through the row', async () => {
    await ensureUiMeta(); const data = {}, edit = section(data);
    const select = screen.getByRole('combobox', { name: 'Rotate' });
    expect(select.textContent).toBe('none');
    // The physics restriction (B4) is stated by the row's field tooltip, from the schema description.
    const label = screen.getAllByText('Rotate').map(element => element.closest('span[tabindex="0"]')).find(Boolean)!;
    fireEvent.mouseOver(label); fireEvent.focus(label);
    await waitFor(() => expect(screen.getByRole('tooltip').textContent).toMatch(/Rotation only acts on non-physics Movables/));
    // The schema declares 0 as the unset value: the standard editor shows "off" instead of 0 = free rotation.
    // The sentinel display comes from the section's rule metadata, which hydrates asynchronously
    // (watchSection); wait for it like the other unset-value tests (field-row-unset-fallback, rv-field-editors-range).
    const snap = screen.getByRole('textbox', { name: 'SnapDeg' }) as HTMLInputElement;
    await waitFor(() => expect(snap.placeholder).toBe('off'));
    expect(snap.value).toBe('');
    expect(edit).not.toHaveBeenCalled(); expect(data).toEqual({});
    fireEvent.mouseDown(select);
    expect(screen.getAllByRole('option').map(option => option.textContent)).toEqual(['none', 'Y', 'XYZ']);
    fireEvent.click(screen.getByRole('option', { name: 'XYZ' })); expect(edit).toHaveBeenCalledExactlyOnceWith('Rotate', 'XYZ');
  });
  it('uses the standard SnapDeg number editor with degrees and a zero lower bound', async () => {
    await ensureUiMeta(); const edit = section({ Rotate: 'none', SnapDeg: 15 });
    const input = screen.getByRole('textbox', { name: 'SnapDeg' }) as HTMLInputElement;
    expect(input.min).toBe('0'); expect(screen.getByText('deg')).toBeTruthy(); expect(edit).not.toHaveBeenCalled();
    fireEvent.change(input, { target: { value: '-3' } }); expect(edit).not.toHaveBeenCalled();
    fireEvent.keyDown(input, { key: 'Enter' }); expect(edit).toHaveBeenCalledExactlyOnceWith('SnapDeg', 0);
    edit.mockClear(); fireEvent.change(input, { target: { value: '7.5' } }); expect(edit).toHaveBeenCalledWith('SnapDeg', 7.5);
  });
  it('roundtrips Rotate and SnapDeg through the actual GLB boundary and normalizes only the runtime config', async () => {
    const root = new Group(); root.name = 'Asset'; const node = new Group(); node.name = 'Obstacle'; root.add(node);
    const config = { Enabled: true, Axes: 'XZ', Rotate: 'Y', SnapDeg: 7.5, SnapMm: 10 };
    node.userData.realvirtual = { Movable: config };
    const loaded = (await new GLTFLoader().parseAsync(await exportAssetGlb(root), '')).scene;
    const obstacle = loaded.getObjectByName('Obstacle')!;
    expect(obstacle.userData.realvirtual.Movable).toEqual(config);
    const movable = new RVMovable(obstacle); offs.push(() => movable.dispose());
    applySchema(movable as unknown as Record<string, unknown>, RVMovable.schema, obstacle.userData.realvirtual.Movable);
    movable.init({} as ComponentContext); expect(movable.Rotate).toBe('Y'); expect(movable.SnapDeg).toBe(7.5);
    const saved = (await new GLTFLoader().parseAsync(await exportAssetGlb(loaded), '')).scene;
    expect(saved.getObjectByName('Obstacle')!.userData.realvirtual.Movable).toEqual(config);
    Object.assign(movable, { Rotate: 'invalid', SnapDeg: -10 }); movable.reapplyConfig();
    expect(movable.Rotate).toBe('none'); expect(movable.SnapDeg).toBe(0);
    Object.assign(movable, { SnapDeg: NaN }); movable.reapplyConfig(); expect(movable.SnapDeg).toBe(0);
    expect(obstacle.userData.realvirtual.Movable).toEqual(config);
  });
  it('Move and Reset position are registry command views with origin ui and disappear in editor mode', async () => {
    const f = movableFixture(); offs.push(() => f.dispose());
    const canvas = document.createElement('canvas'), scene = new Scene(), controls = { enabled: true }, camera = new PerspectiveCamera();
    camera.position.z = 3; camera.updateMatrixWorld(true);
    const host = Object.assign(f.viewer, { canvas, camera, blocked: false, hoveredNode: null, uiRegistry: new UIPluginRegistry(),
      gizmoHost: { scene, camera, renderer: { domElement: canvas }, controls, markRenderDirty() {}, markShadowsDirty() {} },
      markDirty() {}, pick: () => null, controlsEnabled: () => controls.enabled, setControlsEnabled: (on: boolean) => { controls.enabled = on; }, cursorFallback: () => '',
    }) as unknown as HandMoveHost;
    const controller = new MovableGizmoController(host); controller.activate(); offs.push(() => controller.dispose());
    offs.push(registerHoverMenu(f.asViewer(), 'movable-test', movableHoverEntries()));
    const ctx = { viewer: f.asViewer(), node: f.node, contentNode: f.node, nodePath: 'Cell/drag_crate', nodeType: 'Movable', pointer: { x: 100, y: 100 }, hitPoint: null, mesh: f.node } as HoverMenuContext;
    const registry = hoverMenuFor(f.asViewer()), entries = registry.applicable(ctx), commands = new CommandRegistry(); ensureMovableCommandsRegistered(commands);
    expect(entries.map(entry => entry.label)).toEqual(['Move', 'Reset position']);
    const execute = vi.spyOn(commands, 'execute');
    render(<>{entries.map(entry => <MenuButton key={entry.id} entry={entry} ctx={ctx} commands={commands} />)}</>);
    await waitFor(() => expect((screen.getByRole('button', { name: 'Move' }) as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByRole('button', { name: 'Move' }));
    await waitFor(() => expect(controller.isShown(f.node)).toBe(true));
    expect(execute).toHaveBeenCalledWith('movable.gizmo', { path: 'Cell/drag_crate', on: true }, expect.objectContaining({ origin: 'ui', viewer: f.asViewer() }));
    f.node.position.set(.2, 0, .3); fireEvent.click(screen.getByRole('button', { name: 'Reset position' }));
    await waitFor(() => expect(f.node.position.toArray()).toEqual([0, 0, 0]));
    expect(execute).toHaveBeenCalledWith('movable.reset', { path: 'Cell/drag_crate' }, expect.objectContaining({ origin: 'ui' }));
    fireEvent.click(screen.getByRole('button', { name: 'Move' })); await waitFor(() => expect(controller.isShown(f.node)).toBe(false));
    f.viewer.modes.activeMode = 'editor'; expect(registry.applicable(ctx)).toEqual([]);
  });
  it('feature deactivation and late menu registration release every owned contribution', async () => {
    const f = movableFixture(); offs.push(() => f.dispose()); let plugin: RVViewerPlugin | undefined;
    const canvas = document.createElement('canvas'), camera = new PerspectiveCamera();
    const host = Object.assign(f.viewer, { canvas, camera, blocked: false, hoveredNode: null, markDirty() {}, pick: () => null,
      controlsEnabled: () => true, setControlsEnabled() {}, cursorFallback: () => '',
    }) as unknown as HandMoveHost;
    let complete!: (menu: { dispose(): void; changed(): void }) => void;
    const dispose = vi.fn(), changed = vi.fn();
    const viewer = Object.assign(f.viewer, { getPlugin: () => plugin, use(value: RVViewerPlugin) {
      plugin = value; value.init?.(viewer as unknown as RVViewer, { handMove: host, events: f.events,
        registerHoverMenu: () => new Promise(resolve => { complete = resolve; }),
      } as never);
    } });
    activate(viewer as unknown as RVViewer); plugin!.onDeactivate?.(viewer as unknown as RVViewer);
    complete({ dispose, changed }); await Promise.resolve(); expect(dispose).toHaveBeenCalledOnce();
    plugin!.dispose?.();
  });
  it('logs a failed hover-menu chunk load without an unhandled rejection', async () => {
    const f = movableFixture(); offs.push(() => f.dispose()); let plugin: RVViewerPlugin | undefined;
    const canvas = document.createElement('canvas'), camera = new PerspectiveCamera();
    const host = Object.assign(f.viewer, { canvas, camera, blocked: false, hoveredNode: null, markDirty() {}, pick: () => null,
      controlsEnabled: () => true, setControlsEnabled() {}, cursorFallback: () => '',
    }) as unknown as HandMoveHost;
    const error = new Error('hover-menu chunk failed'), log = vi.spyOn(console, 'error').mockImplementation(() => {});
    offs.push(() => log.mockRestore());
    const viewer = Object.assign(f.viewer, { getPlugin: () => plugin, use(value: RVViewerPlugin) {
      plugin = value; value.init?.(viewer as unknown as RVViewer, { handMove: host, events: f.events,
        registerHoverMenu: () => Promise.reject(error),
      } as never);
    } });
    activate(viewer as unknown as RVViewer); offs.push(() => plugin!.dispose?.());
    await waitFor(() => expect(log).toHaveBeenCalledWith('[Movable] Hover menu registration failed', error));
  });
});
