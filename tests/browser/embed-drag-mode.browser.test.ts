// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { expect, it, vi } from 'vitest';
import { defineRVEmbedElement, type RVEmbedElement } from '../../src/embed/rv-embed-element';
import { installEmbedBrowserMocks } from '../embed-test-kit';
import { createTestViewer } from '../helpers/create-test-viewer';
import { plainBytes } from '../helpers/nested-placement-fixture';
it('arms left orbit immediately and passes plain wheel and touch to the page', async () => {
  const mocks = installEmbedBrowserMocks(); defineRVEmbedElement();
  const element = document.createElement('rv-embed') as RVEmbedElement;
  element.setAttribute('src', 'drag.glb'); element.setAttribute('run', 'manual');
  element.setAttribute('interactive', 'drag'); element.setModelData(await plainBytes());
  element.style.cssText = 'display:block;width:320px;height:240px';
  try {
    document.body.append(element); await element.viewer.play();
    const canvas = element.shadowRoot!.querySelector('canvas')!;
    expect(canvas.style.touchAction).toBe('pan-y');
    const plainWheel = new WheelEvent('wheel', { deltaY: 100, bubbles: true, composed: true, cancelable: true });
    canvas.dispatchEvent(plainWheel); expect(plainWheel.defaultPrevented).toBe(false);
    const zoom = new WheelEvent('wheel', { deltaY: -100, ctrlKey: true, bubbles: true, composed: true, cancelable: true });
    canvas.dispatchEvent(zoom); expect(zoom.defaultPrevented).toBe(true);
    canvas.dispatchEvent(new PointerEvent('pointerdown', { pointerType: 'mouse', button: 0, bubbles: true, composed: true }));
    canvas.dispatchEvent(new MouseEvent('click', { bubbles: true, composed: true }));
    expect(canvas.style.touchAction).toBe('pan-y');
    canvas.dispatchEvent(new PointerEvent('pointerdown', { pointerType: 'touch', pointerId: 2, bubbles: true, composed: true }));
    canvas.dispatchEvent(new MouseEvent('click', { bubbles: true, composed: true }));
    expect(canvas.style.touchAction).not.toBe('pan-y');
  } finally { element.remove(); mocks.restore(); }
});

function leftDrag(canvas: HTMLCanvasElement): void {
  const rect = canvas.getBoundingClientRect();
  const init = { pointerType: 'mouse', pointerId: 1, button: 0, buttons: 1, bubbles: true, composed: true };
  canvas.dispatchEvent(new PointerEvent('pointerdown', { ...init, clientX: rect.x + 100, clientY: rect.y + 100 }));
  canvas.dispatchEvent(new PointerEvent('pointermove', { ...init, clientX: rect.x + 180, clientY: rect.y + 130 }));
  canvas.dispatchEvent(new PointerEvent('pointerup', { ...init, buttons: 0 }));
}
it('left drag changes embed pose while default main-viewer left drag does not orbit', async () => {
  const main = await createTestViewer('webgl');
  const mocks = installEmbedBrowserMocks(); defineRVEmbedElement();
  const element = document.createElement('rv-embed') as RVEmbedElement;
  element.setAttribute('src', 'orbit.glb'); element.setAttribute('run', 'manual');
  element.setAttribute('interactive', 'drag'); element.setModelData(await plainBytes());
  element.style.cssText = 'display:block;width:320px;height:240px';
  try {
    document.body.append(element); await element.viewer.play();
    const canvas = element.shadowRoot!.querySelector('canvas')!;
    const ready = element as unknown as { engine: import('../../src/embed/rv-embed-viewer').RVEmbedViewer };
    const controls = ready.engine.controls;
    const before = controls.object.position.clone(); leftDrag(canvas);
    await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
    expect(controls.object.position.distanceTo(before)).toBeGreaterThan(0.001);
    const mainBefore = main.viewer.camera.position.clone();
    leftDrag(main.container.querySelector('canvas')!);
    await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
    expect(main.viewer.camera.position.distanceTo(mainBefore)).toBeLessThan(1e-6);
  } finally { element.remove(); mocks.restore(); main.dispose(); }
});

it('mouse drag grants simulation to either real element and stops its director without arming touch', async () => {
  const { rvEmbedManager } = await import('../../src/embed/rv-embed-manager');
  const mocks = installEmbedBrowserMocks(); defineRVEmbedElement();
  const elements: RVEmbedElement[] = [];
  try {
    for (let i = 0; i < 2; i++) {
      const el = document.createElement('rv-embed') as RVEmbedElement;
      elements.push(el);
      el.setAttribute('run', 'manual'); el.setAttribute('interactive', 'drag');
      el.setAttribute('src', `two-drag-${i}.glb`); el.setModelData(await plainBytes());
      el.style.cssText = 'display:block;width:320px;height:240px';
      document.body.append(el); await el.viewer.play();
      rvEmbedManager.setVisible(el, true);
    }
    for (const el of [elements[0], elements[1], elements[0]]) {
      const engine = (el as unknown as { engine: import('../../src/embed/rv-embed-viewer').RVEmbedViewer }).engine;
      const takeover = vi.spyOn(engine, 'takeOver');
      const ownership = vi.spyOn(rvEmbedManager, 'requestSimulation');
      const canvas = el.shadowRoot!.querySelector('canvas')!;
      canvas.dispatchEvent(new PointerEvent('pointerdown', { pointerType: 'mouse', bubbles: true, composed: true }));
      expect(ownership).toHaveBeenCalledWith(el); expect(takeover).toHaveBeenCalledOnce();
      expect(canvas.style.touchAction).toBe('pan-y');
      const wheel = new WheelEvent('wheel', { deltaY: 100, bubbles: true, composed: true, cancelable: true });
      canvas.dispatchEvent(wheel); expect(wheel.defaultPrevented).toBe(false);
      takeover.mockRestore(); ownership.mockRestore();
    }
  } finally { elements.forEach(el => el.remove()); mocks.restore(); }
});
