// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2376 §9.4 — the press pipeline wired into a real viewer: canvas input,
 * NavigationController (`isPointerClaimed`), the click path, detach and model
 * reload. The model goes through `viewer.loadModel` — the production (baked)
 * load path — built from the same demo hierarchy as `scene-button-fixture.ts`.
 *
 * The simulation loop is stopped; time is advanced explicitly through
 * `sceneButtonManager.update(dt)`, the integration tick's own call, so every
 * timing assertion is deterministic.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Object3D, Vector3, type PerspectiveCamera } from 'three';
import { createTestViewer, type TestViewerHandle } from './helpers/create-test-viewer';
import { objectToGlb } from '../src/core/import/rv-import-object';
import { baseExtras, mesh, moveableExtras, node, ref, signal } from './scene-button-fixture';
import type { RVSceneButtonBase } from '../src/core/engine/rv-scene-button-base';
// Registers the scene-button component family.
import '../src/core/engine/rv-push-button3d';
import '../src/core/engine/rv-scene-button-base';
import '../src/core/engine/rv-scene-button-moveable';

const W = 640;
const H = 480;
let handle: TestViewerHandle | null = null;

/** Momentary at x = -1.5, toggle at x = +1.5, empty space at y = +1.8. */
function buildScene(): Object3D {
  const root = new Object3D();
  root.name = 'HoldCell';
  const plc = node(root, 'PLCInterface');
  signal(plc, 'MomentaryButton', 'PLCInputBool');
  signal(plc, 'ToggleButton', 'PLCInputBool');
  const make = (name: string, x: number, sig: string, toggle: boolean): void => {
    const wrap = node(root, name, {
      PushButton3D: {
        _fullTypeName: 'realvirtual.PushButton3D',
        stateSignal: ref(`HoldCell/PLCInterface/${sig}`, 'realvirtual.PLCInputBool'),
        label: name, timer: 0.5, toggle, activeOnStart: false, Name: '', Active: 'Always',
      },
    });
    wrap.position.set(x, 0, 0);
    const inner = node(wrap, 'SimpleButton');
    const capPath = `HoldCell/${name}/SimpleButton/Button`;
    mesh(inner, 'Base', baseExtras(capPath));
    mesh(inner, 'Button', moveableExtras({ capPath }));
  };
  make('Momentary', -1.5, 'MomentaryButton', false);
  make('Toggle', 1.5, 'ToggleButton', true);
  return root;
}

async function load(): Promise<void> {
  const v = handle!.viewer;
  await v.loadModel('hold.glb', { data: await objectToGlb(buildScene()) });
  // The press controller is lazy-loaded by the first scene-button registration.
  await vi.waitFor(() => expect((v as unknown as { _press: unknown })._press).toBeTruthy(), { timeout: 10_000 });
  const cam = v.camera as PerspectiveCamera;
  cam.position.set(0, 0, 8);
  cam.lookAt(0, 0, 0);
  cam.updateMatrixWorld(true);
  v.controls.target.set(0, 0, 0);
}

beforeAll(async () => {
  handle = await createTestViewer('webgl', { width: W, height: H });
  handle.viewer.loop.stop();
  await load();
}, 60_000);

afterAll(() => { handle?.dispose(); handle = null; });

beforeEach(() => {
  vi.restoreAllMocks();
  const v = handle!.viewer;
  if (!v.runtime.isAttached) v.runtime._setAttached(true);
  v.selectionManager.clear();
});

function screenOf(world: Vector3): { clientX: number; clientY: number } {
  const v = handle!.viewer;
  const r = v.renderer.domElement.getBoundingClientRect();
  const p = world.clone().project(v.camera);
  return { clientX: r.left + (p.x + 1) / 2 * r.width, clientY: r.top + (1 - p.y) / 2 * r.height };
}

const MOMENTARY = new Vector3(-1.5, 0, 0);
const TOGGLE = new Vector3(1.5, 0, 0);
const EMPTY = new Vector3(0, 1.8, 0);

function signalPath(name: string): string {
  const v = handle!.viewer;
  let found: string | null = null;
  v.scene.traverse((o) => { if (o.name === name && !found) found = v.registry!.getPathForNode(o); });
  if (!found) throw new Error(`no signal node ${name}`);
  return found;
}
const value = (name: string): unknown => handle!.viewer.signalStore!.getByPath(signalPath(name));

/** The momentary signal's value in a write batch, or null when it is not in it. */
function momentaryIn(batch: ReadonlyMap<string, unknown>): boolean | null {
  for (const [k, val] of batch) if (k.endsWith('MomentaryButton')) return Boolean(val);
  return null;
}

function momentaryBase(): RVSceneButtonBase {
  const v = handle!.viewer;
  let base: RVSceneButtonBase | null = null;
  v.scene.traverse((o) => {
    if (base) return;
    const p = v.registry!.getPathForNode(o);
    if (p && p.includes('Momentary')) base = v.registry!.getByPath<RVSceneButtonBase>('SceneButtonBase', p) ?? null;
  });
  if (!base) throw new Error('no momentary SceneButtonBase');
  return base;
}

type Kind = 'mouse' | 'touch';
function ptr(type: string, at: { clientX: number; clientY: number }, o: { id?: number; kind?: Kind; button?: number; primary?: boolean } = {}): PointerEvent {
  return new PointerEvent(type, {
    ...at, bubbles: true, cancelable: true,
    pointerId: o.id ?? 1, pointerType: o.kind ?? 'mouse', isPrimary: o.primary ?? true,
    button: o.button ?? 0, buttons: type === 'pointerdown' ? (o.button === 2 ? 2 : 1) : 0,
  });
}
const canvas = (): HTMLCanvasElement => handle!.viewer.renderer.domElement;
const nav = () => handle!.viewer.navController!;

/** Ends whatever gesture a test left behind (nav + controller). */
function reset(at = screenOf(EMPTY)): void {
  for (const id of [1, 2, 3]) {
    window.dispatchEvent(ptr('pointerup', at, { id }));
    canvas().dispatchEvent(ptr('pointerup', at, { id }));
  }
}

describe('scene button hold — viewer integration (plan-2376 9.4)', () => {
  it('lazy load: before the controller is there a click works the old way, afterwards a press holds', () => {
    const v = handle!.viewer;
    const holder = v as unknown as { _press: unknown };
    const real = holder._press;
    const at = screenOf(MOMENTARY);
    holder._press = null; // state before the controller chunk has arrived
    try {
      const clicked = vi.fn(); const off = v.on('object-clicked', clicked);
      canvas().dispatchEvent(ptr('pointerdown', at));
      expect(value('MomentaryButton')).toBe(false); // no hold without the controller
      canvas().dispatchEvent(ptr('pointerup', at));
      off();
      expect(clicked).toHaveBeenCalled();           // old click path
      expect(value('MomentaryButton')).toBe(true);  // minimum pulse
      v.sceneButtonManager.update(1);
      expect(value('MomentaryButton')).toBe(false);
    } finally { holder._press = real; }
    canvas().dispatchEvent(ptr('pointerdown', at));
    v.sceneButtonManager.update(1);
    expect(value('MomentaryButton')).toBe(true);    // held beyond the timer
    canvas().dispatchEvent(ptr('pointerup', at));
    expect(value('MomentaryButton')).toBe(false);
  });

  it('the fixture resolves the momentary button', () => {
    expect(momentaryBase().isToggle).toBe(false);
    expect(value('MomentaryButton')).toBe(false);
  });

  it('pointerdown holds for 1 s, pointerup releases — exactly two flanks, no second pulse', () => {
    const v = handle!.viewer;
    const at = screenOf(MOMENTARY);
    const writes: unknown[] = [];
    const off = v.signalStore!.observeWrites((w) => { if (momentaryIn(w) !== null) writes.push(w); });
    const clicked = vi.fn(); const offClick = v.on('object-clicked', clicked);
    canvas().dispatchEvent(ptr('pointerdown', at));
    expect(value('MomentaryButton')).toBe(true);
    expect(momentaryBase().held).toBe(true);
    v.sceneButtonManager.update(1);
    expect(value('MomentaryButton')).toBe(true);
    canvas().dispatchEvent(ptr('pointerup', at));
    expect(value('MomentaryButton')).toBe(false);
    v.sceneButtonManager.update(2);
    off(); offClick();
    expect(writes).toHaveLength(2);
    expect(clicked).not.toHaveBeenCalled();
    expect(value('MomentaryButton')).toBe(false);
  });

  it('a short click still gives the minimum pulse', () => {
    const v = handle!.viewer;
    const at = screenOf(MOMENTARY);
    canvas().dispatchEvent(ptr('pointerdown', at));
    canvas().dispatchEvent(ptr('pointerup', at));
    expect(value('MomentaryButton')).toBe(true);
    v.sceneButtonManager.update(0.45);
    expect(value('MomentaryButton')).toBe(true);
    v.sceneButtonManager.update(0.1);
    expect(value('MomentaryButton')).toBe(false);
  });

  it('touch on the button starts no orbit; touch beside it does', () => {
    const at = screenOf(MOMENTARY);
    const drags = nav().stats.drags;
    canvas().dispatchEvent(ptr('pointerdown', at, { kind: 'touch' }));
    expect(nav().stats.drags).toBe(drags);
    expect(value('MomentaryButton')).toBe(true);
    canvas().dispatchEvent(ptr('pointerup', at, { kind: 'touch' }));
    handle!.viewer.sceneButtonManager.update(1);
    expect(value('MomentaryButton')).toBe(false);
    const empty = screenOf(EMPTY);
    canvas().dispatchEvent(ptr('pointerdown', empty, { kind: 'touch', id: 3 }));
    expect(nav().stats.drags).toBe(drags + 1);
    reset(empty);
  });

  it('a second touch finger during the press starts no gesture', () => {
    const at = screenOf(MOMENTARY);
    const drags = nav().stats.drags;
    canvas().dispatchEvent(ptr('pointerdown', at, { kind: 'touch' }));
    canvas().dispatchEvent(ptr('pointerdown', screenOf(EMPTY), { kind: 'touch', id: 2, primary: false }));
    expect(nav().stats.drags).toBe(drags);
    expect(nav().stats.pinches).toBe(0);
    canvas().dispatchEvent(ptr('pointerup', screenOf(EMPTY), { kind: 'touch', id: 2, primary: false }));
    canvas().dispatchEvent(ptr('pointerup', at, { kind: 'touch' }));
    handle!.viewer.sceneButtonManager.update(1);
    expect(value('MomentaryButton')).toBe(false);
  });

  it.each([false, true])('suppresses finger 2 up after finger 3 down (primary=%s)', (primary) => {
    const v = handle!.viewer;
    const at = screenOf(MOMENTARY);
    const empty = screenOf(EMPTY);
    const writes: boolean[] = [];
    const off = v.signalStore!.observeWrites((batch) => {
      const m = momentaryIn(batch); if (m !== null) writes.push(m);
    });
    const clicked = vi.fn(); const offClick = v.on('object-clicked', clicked);
    canvas().dispatchEvent(ptr('pointerdown', at, { kind: 'touch' }));
    canvas().dispatchEvent(ptr('pointerdown', at, { kind: 'touch', id: 2, primary: false }));
    v.sceneButtonManager.update(1);
    canvas().dispatchEvent(ptr('pointerup', at, { kind: 'touch' }));
    canvas().dispatchEvent(ptr('pointerdown', empty, { kind: 'touch', id: 3, primary }));
    canvas().dispatchEvent(ptr('pointerup', at, { kind: 'touch', id: 2, primary: false }));
    expect(clicked).not.toHaveBeenCalled();
    expect(writes).toEqual([true, false]);
    off(); offClick(); reset(empty);
  });

  it('right mouse button over the button orbits and presses nothing', () => {
    const at = screenOf(MOMENTARY);
    const drags = nav().stats.drags;
    canvas().dispatchEvent(ptr('pointerdown', at, { button: 2 }));
    expect(nav().stats.drags).toBe(drags + 1);
    expect(value('MomentaryButton')).toBe(false);
    window.dispatchEvent(ptr('pointerup', at, { button: 2 }));
    canvas().dispatchEvent(ptr('pointerup', at, { button: 2 }));
    expect(value('MomentaryButton')).toBe(false);
  });

  it('toggle regression: a click switches on, a second click off', () => {
    const at = screenOf(TOGGLE);
    canvas().dispatchEvent(ptr('pointerdown', at));
    canvas().dispatchEvent(ptr('pointerup', at));
    expect(value('ToggleButton')).toBe(true);
    canvas().dispatchEvent(ptr('pointerdown', at));
    canvas().dispatchEvent(ptr('pointerup', at));
    expect(value('ToggleButton')).toBe(false);
  });

  it('SOL #7 / E9: clickFromHit on a real momentary button keeps the pulse semantics', () => {
    const v = handle!.viewer;
    const hit = v.raycastManager!.raycastForRVNodeDetailed(screenOf(MOMENTARY));
    expect(hit).toBeTruthy();
    v.clickFromHit({ path: hit!.path, hitPoint: hit!.hitPoint });
    expect(value('MomentaryButton')).toBe(true);
    expect(momentaryBase().held).toBe(false);
    v.sceneButtonManager.update(0.45);
    expect(value('MomentaryButton')).toBe(true);
    v.sceneButtonManager.update(0.1);
    expect(value('MomentaryButton')).toBe(false);
  });

  it('R2-3 / E20: detach while held -> false after the rest of the minimum pulse, on wall clock', async () => {
    const v = handle!.viewer;
    const at = screenOf(MOMENTARY);
    canvas().dispatchEvent(ptr('pointerdown', at));
    v.runtime._setAttached(false);
    expect(momentaryBase().held).toBe(false);
    expect(value('MomentaryButton')).toBe(true);
    await vi.waitFor(() => expect(value('MomentaryButton')).toBe(false), { timeout: 3000, interval: 20 });
    // The spent pointer's up makes no click.
    const clicked = vi.fn(); const off = v.on('object-clicked', clicked);
    canvas().dispatchEvent(ptr('pointerup', at));
    off();
    expect(clicked).not.toHaveBeenCalled();
  });

  it('R2-3 / E20: press, short up, detach -> false after the timer', async () => {
    const v = handle!.viewer;
    const at = screenOf(MOMENTARY);
    canvas().dispatchEvent(ptr('pointerdown', at));
    canvas().dispatchEvent(ptr('pointerup', at));
    v.runtime._setAttached(false);
    expect(value('MomentaryButton')).toBe(true);
    await vi.waitFor(() => expect(value('MomentaryButton')).toBe(false), { timeout: 3000, interval: 20 });
  });

  it('E19: reload while held and while the minimum pulse runs — false flank first, no leak', async () => {
    const v = handle!.viewer;
    const at = screenOf(MOMENTARY);
    const seen: boolean[] = [];
    const off = v.signalStore!.observeWrites((b) => { const m = momentaryIn(b); if (m !== null) seen.push(m); });
    canvas().dispatchEvent(ptr('pointerdown', at));
    await load();
    off();
    expect(seen[0]).toBe(true);
    expect(seen).toContain(false);
    expect(seen.indexOf(false)).toBe(1); // the false flank before the teardown
    const clicked = vi.fn(); const offC = v.on('object-clicked', clicked);
    canvas().dispatchEvent(ptr('pointerup', at)); // spent pointer: no click
    window.dispatchEvent(ptr('pointerup', at));
    offC();
    expect(clicked).not.toHaveBeenCalled();
    expect(value('MomentaryButton')).toBe(false);

    // Released, minimum pulse still running.
    const seen2: boolean[] = [];
    const off2 = v.signalStore!.observeWrites((b) => { const m = momentaryIn(b); if (m !== null) seen2.push(m); });
    canvas().dispatchEvent(ptr('pointerdown', at));
    canvas().dispatchEvent(ptr('pointerup', at));
    await load();
    off2();
    expect(seen2.slice(0, 2)).toEqual([true, false]);
    // A fresh press works on the new model.
    canvas().dispatchEvent(ptr('pointerdown', at));
    expect(value('MomentaryButton')).toBe(true);
    canvas().dispatchEvent(ptr('pointerup', at));
    v.sceneButtonManager.update(1);
    expect(value('MomentaryButton')).toBe(false);
  });
});
