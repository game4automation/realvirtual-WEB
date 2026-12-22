// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { useSyncExternalStore } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Object3D, OrthographicCamera, Raycaster, Scene, Sprite, SpriteMaterial } from 'three';
import { NodeRegistry } from '../src/core/engine/rv-node-registry';
import { SignalStore } from '../src/core/engine/rv-signal-store';
import { SignalBindingManager } from '../src/core/engine/rv-signal-binding-manager';
import { instanceScope, scopeSignalName } from '../src/core/engine/rv-instance-scope';
import { clearLiveControl } from '../src/core/engine/rv-live-control';
import { ContextMenuStore } from '../src/core/hmi/context-menu-store';
import { tooltipStore } from '../src/core/hmi/tooltip/tooltip-store';
import { BINDING_STATE_LABEL, NOT_LINKED_CELL } from '../src/core/hmi/signal-vocabulary';
import { armSignalDrag, updateSignalDrag, cancelSignalDrag, consumeSignalDragClick } from '../src/core/hmi/signal-drag-store';
import type { SlotRow } from '../src/core/hmi/rv-signal-slot-row';
import type { RVViewer } from '../src/core/rv-viewer';
import type { LoadResult } from '../src/core/engine/rv-scene-loader';
import { SignalBadgeController, type BadgeViewerLike } from '../src/plugins/signal-bind/SignalBadgeController';
import { SignalBindPlugin } from '../src/plugins/signal-bind/SignalBindPlugin';
import { signalBindStore } from '../src/plugins/signal-bind/signal-bind-store';
import { syncNodeSignalBindingPersistence } from '../src/plugins/signal-bind/signal-binding-persistence';
import { _resetSignalLinkModeStoreForTests, setSignalLinkModeExplicit } from '../src/plugins/signal-bind/signal-link-mode-store';
import { SignalBadgeTooltipContent, type SignalBadgeTooltipData } from '../src/plugins/signal-bind/signal-badge-tooltip';

const disposers: (() => void)[] = [];
const SLOT_ROWS: SlotRow[] = [
  { slot: 'Start', componentType: 'Drive', direction: 'plcOutput' },
  { slot: 'Running', componentType: 'Drive', direction: 'plcInput' },
];

function content(slots: readonly SlotRow[], state: SignalBadgeTooltipData['state']) {
  return render(<SignalBadgeTooltipContent viewer={null as never} data={{
    type: 'signal-link-badge', label: 'Axis', componentType: 'Drive', slots, state,
  }} />);
}

function TooltipHost() {
  const snapshot = useSyncExternalStore(tooltipStore.subscribe, tooltipStore.getSnapshot);
  return <>{snapshot.visible.map(({ primary }) => primary.data.type === 'signal-link-badge'
    ? <SignalBadgeTooltipContent key={primary.id} viewer={null as never} data={primary.data as SignalBadgeTooltipData} />
    : null)}</>;
}

/** Real Sprite.raycast and real binding-slot resolution; no WebGL renderer needed. */
function harness(usePlugin = false) {
  const scene = new Scene();
  const machine = new Object3D();
  machine.name = 'Machine';
  machine.userData.realvirtual = { Conveyor: {} };
  scene.add(machine);
  const registry = new NodeRegistry();
  registry.registerNode('Machine', machine);
  const store = new SignalStore();
  // A standalone Conveyor has no LayoutObject/InstanceScope prefix. Use the
  // same scope as the real slot resolver, rather than assuming its node name.
  const runSignal = scopeSignalName(instanceScope(machine), 'Flow.Run');
  store.register(runSignal, 'Machine/Signals/Flow.Run', false, 'PLCOutputBool');
  const manager = new SignalBindingManager(store, registry);
  const canvas = document.createElement('canvas');
  canvas.style.cssText = 'position:fixed;left:20px;top:20px;width:400px;height:400px';
  document.body.append(canvas);
  const addListener = vi.spyOn(canvas, 'addEventListener');
  const camera = new OrthographicCamera(-1, 1, 1, -1, 0.1, 10);
  camera.position.z = 5;
  camera.updateMatrixWorld();
  const listeners = new Map<string, Set<(event: { node: Object3D }) => void>>();
  const roots: Object3D[] = [];
  const viewer = {
    registry, signalStore: store, signalBindingManager: manager, camera,
    renderer: { domElement: canvas }, pointerPickBlocked: false, renderBackend: 'three',
    behaviors: { getActiveBinds: () => [] }, getPlugin: () => undefined,
    contextMenu: new ContextMenuStore(), markRenderDirty: vi.fn(),
    on: (event: string, callback: (event: { node: Object3D }) => void) => {
      let entries = listeners.get(event);
      if (!entries) { entries = new Set(); listeners.set(event, entries); }
      entries.add(callback);
      return () => entries.delete(callback);
    },
    gizmoManager: {
      create: () => {
        const root = new Object3D();
        const material = new SpriteMaterial();
        const sprite = new Sprite(material);
        // The production manager puts badge sprites on its overlay layer.
        sprite.layers.set(31);
        root.add(sprite);
        scene.add(root);
        roots.push(root);
        return {
          id: `badge-${roots.length}`, root, update: vi.fn(), setVisible: vi.fn(),
          dispose: () => { root.removeFromParent(); material.dispose(); },
        };
      },
    },
  } as unknown as BadgeViewerLike;
  let owner: SignalBindPlugin | SignalBadgeController;
  if (usePlugin) {
    const plugin = new SignalBindPlugin();
    plugin.init(viewer as RVViewer);
    plugin.onModelLoaded({ root: scene } as unknown as LoadResult, viewer as RVViewer);
    owner = plugin;
  } else {
    owner = new SignalBadgeController(viewer);
  }
  disposers.push(() => { owner.dispose(); canvas.remove(); manager.dispose(); });
  const frame = () => act(() => owner.onRender());
  const move = (offsetX = 200, offsetY = 200, buttons = 0) => {
    const rect = canvas.getBoundingClientRect();
    fireEvent.pointerMove(canvas, { clientX: rect.left + offsetX, clientY: rect.top + offsetY, buttons });
  };
  const click = () => act(() => {
    fireEvent.pointerDown(canvas, { buttons: 1 });
    for (const cb of listeners.get('object-clicked') ?? []) cb({ node: machine });
  });
  render(<TooltipHost />);
  return { owner, viewer, manager, machine, canvas, roots, addListener, frame, move, click };
}

async function activate(h: ReturnType<typeof harness>) {
  expect(h.manager.getElementSlots('Machine', h.machine, 'own')).toEqual([
    expect.objectContaining({ kind: 'mapped-signal', slot: 'Flow.Run', targetName: 'Flow.Run' }),
  ]);
  act(() => setSignalLinkModeExplicit(true));
  expect(h.roots).toHaveLength(1);
  expect(h.roots[0].children[0]).toBeInstanceOf(Sprite);
  expect(h.canvas.clientHeight).toBeGreaterThan(0);
  await waitFor(() => expect(h.addListener).toHaveBeenCalledWith('pointermove', expect.any(Function)));
}

beforeEach(() => {
  localStorage.clear();
  clearLiveControl();
  signalBindStore.clear();
  cancelSignalDrag();
  consumeSignalDragClick();
  _resetSignalLinkModeStoreForTests();
  tooltipStore.hideAll();
});

afterEach(() => {
  act(() => { for (const dispose of disposers.splice(0)) dispose(); });
  cancelSignalDrag();
  consumeSignalDragClick();
  tooltipStore.hideAll();
  cleanup();
  vi.restoreAllMocks();
});

describe('signal badge tooltip content', () => {
  it('shows the element, component type, shared state and both PLC directions for linked slots', () => {
    content(SLOT_ROWS.map((slot, i) => ({ ...slot, targetName: i === 0 ? 'PLC.Start' : 'PLC.Running' })), 'live');
    expect(screen.getByText('Axis · Drive')).toBeTruthy();
    expect(screen.getByText(BINDING_STATE_LABEL.live)).toBeTruthy();
    expect(screen.getByText('Start ← PLC.Start')).toBeTruthy();
    expect(screen.getByText('Running → PLC.Running')).toBeTruthy();
    expect(screen.getByText('Click to link')).toBeTruthy();
    expect(getComputedStyle(screen.getByRole('tooltip')).pointerEvents).toBe('none');
  });

  it('keeps unlinked slots visible on a partly linked target, using the existing aggregate state', () => {
    content([{ ...SLOT_ROWS[0], targetName: 'PLC.Start' }, SLOT_ROWS[1]], 'live');
    expect(screen.getByText(BINDING_STATE_LABEL.live)).toBeTruthy();
    expect(screen.getByText('Start ← PLC.Start')).toBeTruthy();
    expect(screen.getByText(`Running ${NOT_LINKED_CELL}`)).toBeTruthy();
  });

  it('uses the shared not-linked wording for an unbound target', () => {
    content(SLOT_ROWS, 'unbound');
    expect(screen.getByText(BINDING_STATE_LABEL.unbound)).toBeTruthy();
    expect(screen.getByText(`Start ${NOT_LINKED_CELL}`)).toBeTruthy();
    expect(screen.getByText(`Running ${NOT_LINKED_CELL}`)).toBeTruthy();
  });

  it('shows a mapped signal ahead of the internal target, and preserves unavailable reasons', () => {
    content([
      { ...SLOT_ROWS[0], targetName: 'Internal.Start', mapping: { slot: 'Start', signal: 'PLC.Start', direction: 'plcOutput', enabled: true } },
      { slot: 'Legacy', kind: 'unavailable', reason: 'No runtime slot' },
    ], 'pending');
    expect(screen.getByText('Start ← PLC.Start')).toBeTruthy();
    expect(screen.queryByText(/Internal.Start/)).toBeNull();
    expect(screen.getByText('Legacy — No runtime slot')).toBeTruthy();
    expect(screen.getByText(BINDING_STATE_LABEL.pending)).toBeTruthy();
  });

  it('limits slot lines to eight and reports the remaining count', () => {
    content(Array.from({ length: 11 }, (_, i) => ({ slot: `Slot ${i}` })), 'unbound');
    expect(screen.getAllByTestId('signal-link-badge-slot')).toHaveLength(8);
    expect(screen.getByText('… +3 more')).toBeTruthy();
  });
});

describe('signal badge tooltip hover lifecycle', () => {
  it('raycasts the badge once per frame and leaves ordinary object clicks working', async () => {
    const h = harness();
    await activate(h);
    const raycast = vi.spyOn(Raycaster.prototype, 'intersectObject');
    const spriteRaycast = vi.spyOn(Sprite.prototype, 'raycast');
    h.move(0, 0);
    h.move(200, 200);
    expect(raycast).not.toHaveBeenCalled();
    h.frame();
    expect(raycast).toHaveBeenCalledTimes(1);
    expect(raycast.mock.calls[0][0]).toBe(h.roots[0]);
    expect(spriteRaycast).toHaveBeenCalledTimes(1);
    expect(spriteRaycast.mock.contexts[0]).toBe(h.roots[0].children[0]);
    expect(screen.getByRole('tooltip').textContent).toContain('Machine');
    expect(screen.getAllByTestId('signal-link-badge-slot').length).toBeGreaterThan(0);
    h.click();
    expect(screen.queryByRole('tooltip')).toBeNull();
    expect(signalBindStore.getSnapshot()).toMatchObject({ kind: 'node', nodePath: 'Machine' });
  });

  it('hides on an overlay miss, pointer leave and mode off', async () => {
    const h = harness();
    await activate(h);
    h.move(); h.frame();
    expect(screen.getByRole('tooltip')).toBeTruthy();
    h.move(0, 0); h.frame();
    expect(screen.queryByRole('tooltip')).toBeNull();
    h.move(); h.frame();
    expect(screen.getByRole('tooltip')).toBeTruthy();
    fireEvent.pointerLeave(h.canvas);
    expect(screen.queryByRole('tooltip')).toBeNull();
    h.move(); h.frame();
    expect(screen.getByRole('tooltip')).toBeTruthy();
    act(() => setSignalLinkModeExplicit(false));
    expect(screen.queryByRole('tooltip')).toBeNull();
    h.move(); h.frame();
    expect(screen.queryByRole('tooltip')).toBeNull();
  });

  it('hides during a signal drag and during navigation drags', async () => {
    const h = harness();
    await activate(h);
    h.move(); h.frame();
    expect(screen.getByRole('tooltip')).toBeTruthy();
    h.move(200, 200, 1); h.frame();
    expect(screen.queryByRole('tooltip')).toBeNull();
    h.move(); h.frame();
    expect(screen.getByRole('tooltip')).toBeTruthy();
    act(() => {
      armSignalDrag({ name: 'PLC.Start', direction: 'output', plcType: 'PLCOutputBool', origin: 'connect', interfaceId: 'plc' }, 0, 0);
      updateSignalDrag(20, 0);
    });
    expect(screen.queryByRole('tooltip')).toBeNull();
    h.move(); h.frame();
    expect(screen.queryByRole('tooltip')).toBeNull();
  });

  it('model clear through the productive plugin removes the tooltip and pointer listeners', async () => {
    const h = harness(true);
    await activate(h);
    h.move(); h.frame();
    expect(screen.getByRole('tooltip')).toBeTruthy();
    const removeListener = vi.spyOn(h.canvas, 'removeEventListener');
    act(() => (h.owner as SignalBindPlugin).onModelCleared());
    expect(screen.queryByRole('tooltip')).toBeNull();
    expect(removeListener).toHaveBeenCalledWith('pointermove', expect.any(Function));
    expect(removeListener).toHaveBeenCalledWith('pointerleave', expect.any(Function));
    expect(removeListener).toHaveBeenCalledWith('pointerdown', expect.any(Function));
    expect(h.roots[0].parent).toBeNull();
    const raycast = vi.spyOn(Raycaster.prototype, 'intersectObject');
    h.move(); h.frame();
    expect(screen.queryByRole('tooltip')).toBeNull();
    expect(raycast).not.toHaveBeenCalled();
  });

  it('does no tooltip data, DOM or raycast work on idle frames or stationary misses', async () => {
    const h = harness();
    await activate(h);
    const slots = vi.spyOn(h.manager, 'getElementSlots');
    const rect = vi.spyOn(h.canvas, 'getBoundingClientRect');
    const raycast = vi.spyOn(Raycaster.prototype, 'intersectObject');
    const show = vi.spyOn(tooltipStore, 'show');
    for (let i = 0; i < 120; i++) h.frame();
    expect(slots).not.toHaveBeenCalled();
    expect(rect).not.toHaveBeenCalled();
    expect(raycast).not.toHaveBeenCalled();
    expect(show).not.toHaveBeenCalled();
    h.move(0, 0); h.frame();
    // Prove the miss traversed the real overlay before measuring idle work.
    expect(raycast).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('tooltip')).toBeNull();
    rect.mockClear(); raycast.mockClear();
    for (let i = 0; i < 120; i++) h.frame();
    expect(slots).not.toHaveBeenCalled();
    expect(rect).not.toHaveBeenCalled();
    expect(raycast).not.toHaveBeenCalled();
    expect(show).not.toHaveBeenCalled();
  });

  it('moves the cursor without rebuilding rows while staying on the same badge', async () => {
    const h = harness();
    await activate(h);
    h.move(); h.frame();
    expect(screen.getByRole('tooltip')).toBeTruthy();
    const slots = vi.spyOn(h.manager, 'getElementSlots');
    const show = vi.spyOn(tooltipStore, 'show');
    const cursor = tooltipStore.getCursorPos('tooltip-hover:signal-badge')!;
    const oldX = cursor.x;
    h.move(202, 200); h.frame();
    expect(cursor.x).toBe(oldX + 2);
    expect(slots).not.toHaveBeenCalled();
    expect(show).not.toHaveBeenCalled();
  });

  it('refreshes bindings and state under a stationary pointer through the shared row builder', async () => {
    const h = harness();
    await activate(h);
    h.move(); h.frame();
    expect(screen.getByText(BINDING_STATE_LABEL.unbound)).toBeTruthy();
    const mapping = { slot: 'Flow.Run', signal: 'PLC.First', direction: 'plcOutput' as const, enabled: true };
    act(() => {
      h.manager.applyMappings('Machine', h.machine, [mapping]);
      syncNodeSignalBindingPersistence(h.machine, [mapping]);
    });
    h.frame();
    expect(screen.getByText(BINDING_STATE_LABEL.pending)).toBeTruthy();
    expect(screen.getByRole('tooltip').textContent).toContain('PLC.First');
    act(() => syncNodeSignalBindingPersistence(h.machine, [{ ...mapping, signal: 'PLC.Second' }]));
    h.frame();
    expect(screen.getByRole('tooltip').textContent).toContain('PLC.Second');
    expect(screen.queryByText(/PLC.First/)).toBeNull();
  });

  it('does not hit hidden badge overlays or hidden target nodes', async () => {
    const h = harness();
    await activate(h);
    h.move(); h.frame();
    expect(screen.getByRole('tooltip')).toBeTruthy();
    h.roots[0].visible = false;
    h.move(); h.frame();
    expect(screen.queryByRole('tooltip')).toBeNull();
    h.roots[0].visible = true;
    h.move(); h.frame();
    expect(screen.getByRole('tooltip')).toBeTruthy();
    h.machine.visible = false;
    h.move(); h.frame();
    expect(screen.queryByRole('tooltip')).toBeNull();
    h.machine.visible = true;
    h.move(); h.frame();
    expect(screen.getByRole('tooltip')).toBeTruthy();
  });

  it('honours the pointer-pick block', async () => {
    const h = harness();
    await activate(h);
    h.move(); h.frame();
    expect(screen.getByRole('tooltip')).toBeTruthy();
    h.viewer.pointerPickBlocked = true;
    h.frame();
    expect(screen.queryByRole('tooltip')).toBeNull();
  });

  it('does not attach a late-loaded tooltip after mode off or model disposal', async () => {
    const h = harness();
    await act(async () => {
      setSignalLinkModeExplicit(true);
      setSignalLinkModeExplicit(false);
      h.owner.dispose();
      await import('../src/plugins/signal-bind/signal-badge-tooltip');
    });
    expect(h.addListener).not.toHaveBeenCalledWith('pointermove', expect.any(Function));
    h.move(); h.frame();
    expect(screen.queryByRole('tooltip')).toBeNull();
  });
});
