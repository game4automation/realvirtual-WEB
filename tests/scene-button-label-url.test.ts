// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2376 x plan-529: a WebLabel with a URL that sits on a 3D push button.
 *
 * The press pipeline (hold until release) must not swallow the click on the label:
 *  - a click on the label pixels opens the URL (as before) and does NOT press the
 *    button (the label consumed the gesture);
 *  - a press on the button body beside the label does not open anything and
 *    behaves by button type: momentary = held while down + minimum pulse on a
 *    short click, toggle = flips once per click.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import { Object3D, Vector3, type PerspectiveCamera } from 'three';
import { createTestViewer, type TestViewerHandle } from './helpers/create-test-viewer';
import { objectToGlb } from '../src/core/import/rv-import-object';
import { baseExtras, mesh, moveableExtras, node, ref, signal } from './scene-button-fixture';
import { RVWebLabel, WEB_LABEL_TYPE } from '../src/core/engine/rv-web-label';
import '../src/core/engine/rv-push-button3d';
import '../src/core/engine/rv-scene-button-base';
import '../src/core/engine/rv-scene-button-moveable';

const URL_MOM = 'https://example.com/momentary';
const URL_TOG = 'https://example.com/toggle';
let handle: TestViewerHandle | null = null;
let openSpy: MockInstance<typeof window.open>;

/** Momentary at x = -1.5, toggle at x = +1.5; each label sits 1.2 m below its button. */
function buildScene(): Object3D {
  const root = new Object3D();
  root.name = 'LabelCell';
  const plc = node(root, 'PLCInterface');
  signal(plc, 'MomentaryButton', 'PLCInputBool');
  signal(plc, 'ToggleButton', 'PLCInputBool');
  const make = (name: string, x: number, sig: string, toggle: boolean, url: string): void => {
    const wrap = node(root, name, {
      PushButton3D: {
        _fullTypeName: 'realvirtual.PushButton3D',
        stateSignal: ref(`LabelCell/PLCInterface/${sig}`, 'realvirtual.PLCInputBool'),
        label: name, timer: 0.5, toggle, activeOnStart: false, Name: '', Active: 'Always',
      },
      WebLabel: { Text: name, Url: url, FontSize: 24, Offset: { x: 0, y: -1200, z: 0 } },
    });
    wrap.position.set(x, 0, 0);
    const inner = node(wrap, 'SimpleButton');
    const capPath = `LabelCell/${name}/SimpleButton/Button`;
    mesh(inner, 'Base', baseExtras(capPath));
    mesh(inner, 'Button', moveableExtras({ capPath }));
  };
  make('Momentary', -1.5, 'MomentaryButton', false, URL_MOM);
  make('Toggle', 1.5, 'ToggleButton', true, URL_TOG);
  return root;
}

const frame = (): Promise<void> => new Promise((r) => requestAnimationFrame(() => r()));
async function frames(n: number): Promise<void> { for (let i = 0; i < n; i++) await frame(); }

beforeAll(async () => {
  handle = await createTestViewer('webgl', { width: 640, height: 480 });
  const v = handle.viewer;
  await v.loadModel('label-hold.glb', { data: await objectToGlb(buildScene()) });
  await v.whenSceneReady();
  // The press controller is lazy-loaded by the first scene-button registration.
  await vi.waitFor(() => expect((v as unknown as { _press: unknown })._press).toBeTruthy(), { timeout: 10_000 });
  const cam = v.camera as PerspectiveCamera;
  (v as unknown as { _cameraManager: { cancelCameraAnimation(): void } })._cameraManager.cancelCameraAnimation();
  cam.position.set(0, 0, 8);
  cam.lookAt(0, 0, 0);
  cam.updateMatrixWorld(true);
  v.controls.target.set(0, 0, 0);
  v.controls.update();
  await frames(4);
}, 90_000);

afterAll(() => { handle?.dispose(); handle = null; });

beforeEach(() => {
  vi.restoreAllMocks();
  openSpy = vi.spyOn(window, 'open').mockImplementation(() => null);
  const v = handle!.viewer;
  if (!v.runtime.isAttached) v.runtime._setAttached(true);
});

const canvas = (): HTMLCanvasElement => handle!.viewer.renderer.domElement;

function screenOf(world: Vector3): { clientX: number; clientY: number } {
  const v = handle!.viewer;
  v.camera.updateMatrixWorld();
  const r = canvas().getBoundingClientRect();
  const p = world.clone().project(v.camera);
  return { clientX: r.left + (p.x + 1) / 2 * r.width, clientY: r.top + (1 - p.y) / 2 * r.height };
}

function labelScreen(name: string): { clientX: number; clientY: number } {
  const hit = handle!.viewer.registry!.getAll<RVWebLabel>(WEB_LABEL_TYPE)
    .find((e) => e.instance.node.name === name);
  if (!hit) throw new Error(`no WebLabel on ${name}`);
  const obj = hit.instance.visual!.object;
  obj.updateWorldMatrix(true, false);
  return screenOf(new Vector3().setFromMatrixPosition(obj.matrixWorld));
}

function ptr(type: string, at: { clientX: number; clientY: number }): PointerEvent {
  return new PointerEvent(type, {
    ...at, bubbles: true, cancelable: true, pointerId: 1, pointerType: 'mouse',
    isPrimary: true, button: 0, buttons: type === 'pointerdown' ? 1 : 0,
  });
}
const down = (at: { clientX: number; clientY: number }): void => { canvas().dispatchEvent(ptr('pointerdown', at)); };
const up = (at: { clientX: number; clientY: number }): void => { canvas().dispatchEvent(ptr('pointerup', at)); };

function signalValue(name: string): unknown {
  const v = handle!.viewer;
  let path: string | null = null;
  v.scene.traverse((o) => { if (o.name === name && !path) path = v.registry!.getPathForNode(o); });
  if (!path) throw new Error(`no signal node ${name}`);
  return v.signalStore!.getByPath(path);
}

describe('labelled 3D buttons (plan-2376 x plan-529)', () => {
  it('click on the label of a momentary button opens the URL and does not press it', () => {
    const at = labelScreen('Momentary');
    down(at);
    expect(signalValue('MomentaryButton')).toBe(false); // no hold started on the label
    up(at);
    expect(openSpy).toHaveBeenCalledTimes(1);
    expect(openSpy).toHaveBeenCalledWith(URL_MOM, '_blank', 'noopener,noreferrer');
    handle!.viewer.sceneButtonManager.update(2);
    expect(signalValue('MomentaryButton')).toBe(false);
  });

  it('click on the label of a toggle button opens the URL and does not flip it', () => {
    const at = labelScreen('Toggle');
    down(at); up(at);
    expect(openSpy).toHaveBeenCalledWith(URL_TOG, '_blank', 'noopener,noreferrer');
    handle!.viewer.sceneButtonManager.update(2);
    expect(signalValue('ToggleButton')).toBe(false);
  });

  it('pressing the body of the labelled momentary button holds it and opens nothing', () => {
    const v = handle!.viewer;
    const at = screenOf(new Vector3(-1.5, 0, 0));
    down(at);
    expect(signalValue('MomentaryButton')).toBe(true);
    v.sceneButtonManager.update(1);
    expect(signalValue('MomentaryButton')).toBe(true); // held beyond the 0.5 s timer
    up(at);
    expect(signalValue('MomentaryButton')).toBe(false);
    expect(openSpy).not.toHaveBeenCalled();
  });

  it('a short click on the body of the labelled momentary button gives the minimum pulse', () => {
    const v = handle!.viewer;
    const at = screenOf(new Vector3(-1.5, 0, 0));
    down(at); up(at);
    expect(signalValue('MomentaryButton')).toBe(true);
    v.sceneButtonManager.update(0.6);
    expect(signalValue('MomentaryButton')).toBe(false);
    expect(openSpy).not.toHaveBeenCalled();
  });

  it('a click on the body of the labelled toggle button flips it once and opens nothing', () => {
    const at = screenOf(new Vector3(1.5, 0, 0));
    down(at); up(at);
    expect(signalValue('ToggleButton')).toBe(true);
    expect(openSpy).not.toHaveBeenCalled();
  });
});
