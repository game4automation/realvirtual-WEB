// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import { afterEach, describe, expect, it, vi } from 'vitest';
import { Object3D, PerspectiveCamera, Scene } from 'three';
import { BakeRegistry } from '../src/core/engine/rv-bake-registry';
import { registerComponentSchema } from '../src/core/engine/rv-component-registry';
import { NodeRegistry } from '../src/core/engine/rv-node-registry';
import { PickBackend } from '../src/core/engine/rv-pick-backend';
import { PickMetrics } from '../src/core/engine/rv-pick-metrics';
import * as structure from '../src/core/engine/rv-pick-structure';
import { RaycastManager } from '../src/core/engine/rv-raycast-manager';
import { RVUberMaterial } from '../src/core/engine/rv-uber-material';
import { ContextMenuStore } from '../src/core/hmi/context-menu-store';
import type { RVViewer } from '../src/core/rv-viewer';
import { BootController } from '../src/core/viewer/rv-viewer-boot';
import { bakeAndPlace, group, uberMesh, withComponent } from './fixtures/bake-fixture';

registerComponentSchema('TestNearest', {}, { pick: 'select' });

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function bindCanvas(
  canvas: HTMLCanvasElement,
  raycastManager: Pick<RaycastManager, 'raycastForRVNodeDetailed' | 'pickAll' | 'holdHover'>,
  registry: NodeRegistry,
) {
  vi.stubGlobal('document', new EventTarget());
  vi.stubGlobal('__RV_RELEASED_GATES__', ['selection.selectOther']);
  const menu = new ContextMenuStore();
  const highlight = vi.fn(), click = vi.fn();
  const host = {
    raycastManager, registry, contextMenu: menu, highlighter: { highlight },
    _domAbort: new AbortController(), userActivity: { markUserInput() {} },
    webLabelManager: { linkedCount: 0, tryOpenLink: () => false },
    getPlugin: () => undefined, emit() {}, clickFromHit: click,
    _clickChartMode: () => false, _raycastForRVNode: () => null,
    _openContextMenuFromEvent: (e: MouseEvent) => boot._openContextMenuFromEvent(e),
    _handleLongPress: (e: PointerEvent) => boot._handleLongPress(e),
    cancelLongPress: () => boot._cancelLongPress(),
  };
  const boot = new BootController(host as unknown as RVViewer);
  boot._bindCanvasEvents(canvas);
  function send(type: string, pointerType = 'mouse') {
    canvas.dispatchEvent(Object.assign(new Event(type), {
      clientX: 100, clientY: 100, button: type === 'contextmenu' ? 2 : 0, buttons: 0, pointerType,
    }));
  }
  return { menu, click, highlight, send };
}

function touchFixture() {
  vi.useFakeTimers();
  const registry = new NodeRegistry(), node = new Object3D();
  registry.registerNode('Cover', node);
  const pickAll = vi.fn(() => [{ node, name: 'Cover', path: 'Cover', rank: 1, distance: 1, types: [] }]);
  const picker = {
    pickAll, holdHover: false,
    raycastForRVNodeDetailed: vi.fn<RaycastManager['raycastForRVNodeDetailed']>(() => ({
      path: 'Cover', hitPoint: [0, 0, 0], hitNormal: [0, 0, 1],
    })),
  };
  const bound = bindCanvas(new EventTarget() as HTMLCanvasElement, picker, registry);
  bound.menu.register({ pluginId: 'select-other', items: [{ id: 'other', label: 'Other' }] });
  return { ...bound, picker, pickAll };
}

describe('canvas context menu gestures', () => {
  it('takes no hover lock when no menu items resolve', () => {
    const { menu, send, picker, highlight, click } = touchFixture();
    menu.register({ pluginId: 'select-other', items: [{ id: 'empty', label: 'Empty', children: [] }] });
    send('pointerdown', 'touch');
    send('contextmenu', 'touch');
    expect(menu.getSnapshot().open).toBe(false);
    expect(picker.holdHover).toBe(false);
    expect(highlight).not.toHaveBeenCalled();
    send('pointerup', 'touch');
    expect(click).toHaveBeenCalledOnce();
  });

  it.each(['native', 'timer'])('opens once and consumes pointerup when %s fires first', first => {
    const { menu, send, click, pickAll, picker } = touchFixture();
    const notify = vi.fn();
    menu.subscribe(notify);
    send('pointerdown', 'touch');
    if (first === 'native') {
      send('contextmenu', 'touch');
      expect(vi.getTimerCount()).toBe(0);
    }
    vi.advanceTimersByTime(550);
    if (first === 'timer') send('contextmenu', 'touch');
    send('pointerup', 'touch');
    expect(menu.getSnapshot().open).toBe(true);
    expect(picker.holdHover).toBe(true);
    expect(notify).toHaveBeenCalledOnce();
    expect(pickAll).toHaveBeenCalledOnce();
    expect(click).not.toHaveBeenCalled();
    menu.close();
    picker.raycastForRVNodeDetailed.mockReturnValue(null);
    send('pointerdown', 'touch');
    vi.advanceTimersByTime(550);
    send('pointerup', 'touch');
    send('contextmenu', 'touch');
    expect(menu.getSnapshot().target?.candidatesOnly).toBe(true);
    expect(pickAll).toHaveBeenCalledTimes(2);
    expect(click).not.toHaveBeenCalled();
  });
});

describe('ordinary pointer picks (bake-picking 16)', () => {
  for (const metrics of [false, true]) {
    it(`hover and click reach the nearest traversal only (metrics ${metrics})`, async () => {
      const uber = new RVUberMaterial(false);
      const root = group('Root');
      for (const [name, z] of [['Front', 1], ['Back', -1]] as const) {
        const part = withComponent(group(name), 'TestNearest');
        part.add(uberMesh(uber, name + 'Mesh', [0, 0, z]));
        root.add(part);
      }
      const bake = new BakeRegistry();
      const placed = await bakeAndPlace(root, bake, { uber });
      const registry = new NodeRegistry();
      placed.template.traverse(node => registry.registerNode(NodeRegistry.computeNodePath(node), node));
      const scene = new Scene();
      scene.add(placed.template);
      scene.updateMatrixWorld(true);
      const camera = new PerspectiveCamera(40, 1, 0.01, 100);
      camera.position.z = 10;
      camera.updateMatrixWorld(true);
      const canvas = Object.assign(new EventTarget(), {
        style: { cursor: '' },
        getBoundingClientRect: () => ({ left: 0, top: 0, width: 200, height: 200 }),
      }) as unknown as HTMLCanvasElement;
      const manager = new RaycastManager(
        { domElement: canvas }, () => camera, scene, registry,
        { highlight() {}, clear() {} } as unknown as import('../src/core/engine/rv-highlight-manager').RVHighlightManager,
        { emit() {} },
      );
      try {
        manager.addBackend(new PickBackend(bake));
        manager.enableHoverType('TestNearest', true);
        if (metrics) manager.setMetrics(new PickMetrics());
        const { send, click, menu } = bindCanvas(canvas, manager, registry);
        menu.register({ pluginId: 'select-other', items: [] });
        expect(menu.wantsPickCandidates).toBe(true);
        const pickAll = vi.spyOn(manager, 'pickAll');
        const nearest = vi.spyOn(structure, 'raycastPickNearest');
        const enumerate = vi.spyOn(structure, 'raycastEnumerate');
        let frame!: FrameRequestCallback;
        vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => { frame = cb; return 1; });
        send('pointermove');
        frame(16);
        expect(manager.hoveredNode).toBe(placed.node('Front'));
        expect(nearest).toHaveBeenCalled();
        expect(pickAll).not.toHaveBeenCalled();
        expect(enumerate).not.toHaveBeenCalled();
        nearest.mockClear();
        send('pointerdown');
        send('pointerup');
        expect(click).toHaveBeenCalledWith(expect.objectContaining({ path: manager.hoveredNodePath }), expect.anything());
        expect(nearest).toHaveBeenCalled();
        expect(pickAll).not.toHaveBeenCalled();
        expect(enumerate).not.toHaveBeenCalled();
      } finally {
        manager.dispose();
        placed.baked.retired = true;
        bake.release(placed.instance);
        uber.dispose();
      }
    });
  }
});
