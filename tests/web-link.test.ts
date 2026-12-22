// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { createElement } from 'react';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render } from '@testing-library/react';
import { BoxGeometry, Group, Mesh, MeshStandardMaterial, Vector3, type PerspectiveCamera } from 'three';
import { createTestViewer, type TestViewerHandle } from './helpers/create-test-viewer';
import { objectToGlb } from '../src/core/import/rv-import-object';
import type { RVWebLink } from '../src/core/engine/rv-web-link';
import { getCapabilities } from '../src/core/engine/rv-component-registry';
import { tooltipStore } from '../src/core/hmi/tooltip/tooltip-store';
import { tooltipRegistry } from '../src/core/hmi/tooltip/tooltip-registry';
import '../src/core/hmi/tooltip/MetadataTooltipContent';
import { GenericTooltipController } from '../src/core/hmi/tooltip/GenericTooltipController';
import { RVViewerProvider } from '../src/hooks/use-viewer';
import { BundledBackend } from '../src/core/project/backends/bundled-backend';
import { getProjectStore } from '../src/core/project/project-store';

let handle: TestViewerHandle;
let link: RVWebLink;
let path: string;
const URL = 'http://machine.example.org/status';

function model(): Group {
  const root = new Group(); root.name = 'LinkScene';
  const box = new Mesh(new BoxGeometry(1, 1, 1), new MeshStandardMaterial());
  box.name = 'Display';
  box.userData.realvirtual = {
    WebLink: { Url: URL, Label: 'Machine status' },
    RuntimeMetadata: { content: '<text>Machine</text>' },
  };
  root.add(box);
  return root;
}

async function load(): Promise<void> {
  const v = handle.viewer;
  await v.loadModel('weblink.glb', { data: await objectToGlb(model()) });
  const entry = v.registry!.getAll<RVWebLink>('WebLink')[0];
  link = entry.instance;
  path = v.registry!.getPathForNode(link.node)!;
  const camera = v.camera as PerspectiveCamera;
  camera.position.set(0, 0, 6); camera.lookAt(0, 0, 0); camera.updateMatrixWorld(true);
  v.controls.target.set(0, 0, 0);
}

function at(): { clientX: number; clientY: number } {
  const v = handle.viewer;
  const r = v.renderer.domElement.getBoundingClientRect();
  const p = new Vector3().project(v.camera);
  return { clientX: r.left + (p.x + 1) / 2 * r.width, clientY: r.top + (1 - p.y) / 2 * r.height };
}

function click(options: { drag?: boolean; touch?: boolean; longPress?: boolean; clickCount?: number; insideUp?: (inside: boolean) => void } = {}): void {
  const canvas = handle.viewer.renderer.domElement;
  const pos = at();
  const init = { ...pos, button: 0, pointerId: 1, pointerType: options.touch ? 'touch' : 'mouse', isPrimary: true, bubbles: true };
  const now = performance.now();
  const clock = options.longPress ? vi.spyOn(performance, 'now').mockReturnValue(now) : null;
  canvas.dispatchEvent(new PointerEvent('pointerdown', { ...init, buttons: 1 }));
  canvas.dispatchEvent(new MouseEvent('mousedown', { ...init, detail: options.clickCount ?? 1 }));
  clock?.mockReturnValue(now + 600);
  options.insideUp?.(true);
  canvas.dispatchEvent(new PointerEvent('pointerup', { ...init, clientX: pos.clientX + (options.drag ? 30 : 0), buttons: 0 }));
  options.insideUp?.(false);
  clock?.mockRestore();
}

beforeAll(async () => {
  handle = await createTestViewer('webgl');
  handle.viewer.loop.stop();
  await load();
}, 60_000);
afterAll(() => handle?.dispose());
beforeEach(() => {
  handle.viewer.logicRunState = 'active';
  handle.viewer.selectionManager.clear();
  link.Url = ''; link.reapplyConfig();
  link.Url = URL; link.reapplyConfig();
  link.node.userData.realvirtual.WebLink._enabled = true;
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

describe('WebLink canvas click path', () => {
  it('opens synchronously in pointerup without selection, popup or pin', () => {
    const v = handle.viewer;
    render(createElement(RVViewerProvider, { value: v, children: createElement(GenericTooltipController) }));
    const pin = vi.spyOn(tooltipStore, 'requestPin');
    let insideUp = false;
    const open = vi.spyOn(window, 'open').mockImplementation(() => {
      expect(insideUp).toBe(true); return null;
    });
    expect(v.raycastManager!.raycastForRVNodeDetailed(at())?.path).toBe(path);
    click({ insideUp: value => { insideUp = value; } });
    expect(open).toHaveBeenCalledExactlyOnceWith(URL, '_blank', 'noopener,noreferrer');
    expect(v.selectionManager.getSnapshot().selectedPaths).toEqual([]);
    expect(pin).not.toHaveBeenCalled();
    expect(tooltipStore.getSnapshot().visible.filter(b => b.primary.lifecycle === 'pinned')).toEqual([]);
  });

  it.each(['gated', 'activating'] as const)('opens while logic is %s', state => {
    handle.viewer.logicRunState = state;
    const open = vi.spyOn(window, 'open').mockReturnValue(null);
    click();
    expect(open).toHaveBeenCalledOnce();
  });

  it('does not request a pin when the node was selected through the hierarchy', () => {
    const v = handle.viewer;
    v.selectionManager.select(path);
    render(createElement(RVViewerProvider, { value: v, children: createElement(GenericTooltipController) }));
    const pin = vi.spyOn(tooltipStore, 'requestPin');
    vi.spyOn(window, 'open').mockReturnValue(null);
    click();
    expect(pin).not.toHaveBeenCalled();
    expect(v.selectionManager.getSnapshot().selectedPaths).toEqual([path]);
  });

  it('rejects unsafe URLs and logs the refusal once per config change', () => {
    const open = vi.spyOn(window, 'open').mockReturnValue(null);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    link.Url = 'JavaScript:alert(1)'; link.reapplyConfig(); link.reapplyConfig();
    click();
    expect(open).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledExactlyOnceWith(`[WebLink] Rejected URL on "${link.node.name}":`, link.Url);
  });

  it('rejects a relative data URL bypass with the real bundled backend', async () => {
    const backend = new BundledBackend({ baseUrl: '/' });
    // The real backend passes this scheme through once the leading ./ is stripped.
    expect((await backend.readDocumentUrl('data:text/html,x'))?.url).toBe('data:text/html,x');
    vi.spyOn(getProjectStore(), 'getBackend').mockReturnValue(backend);
    const read = vi.spyOn(backend, 'readDocumentUrl');
    const open = vi.spyOn(window, 'open').mockReturnValue(null);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    link.Url = './data:text/html,x'; link.reapplyConfig();
    await Promise.resolve(); await Promise.resolve();
    click();
    expect(open).not.toHaveBeenCalled();
    expect(read).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledExactlyOnceWith(`[WebLink] Rejected URL on "${link.node.name}":`, link.Url);
  });

  it.each(['https://foreign.example/', 'data:text/html,', 'javascript:alert(1)//',
    'blob:https://foreign.example/id/'])('refuses a relative target resolved by a bundled backend at %s', async baseUrl => {
    const backend = new BundledBackend({ baseUrl });
    vi.spyOn(getProjectStore(), 'getBackend').mockReturnValue(backend);
    const read = vi.spyOn(backend, 'readDocumentUrl');
    const head = Promise.resolve(new Response(null, { status: 200 }));
    vi.spyOn(window, 'fetch').mockReturnValue(head);
    const open = vi.spyOn(window, 'open').mockReturnValue(null);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    link.Url = 'docs/image.png'; link.reapplyConfig();
    await Promise.resolve(); await Promise.resolve();
    await head;
    expect(read).toHaveBeenCalledExactlyOnceWith('docs/image.png');
    click(); click();
    expect(open).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledExactlyOnceWith(`[WebLink] Rejected URL on "${link.node.name}":`, link.Url);
  });

  it('opens a bundled project file synchronously on this origin', async () => {
    const backend = new BundledBackend({ baseUrl: '/project/' });
    vi.spyOn(getProjectStore(), 'getBackend').mockReturnValue(backend);
    const read = vi.spyOn(backend, 'readDocumentUrl');
    const head = Promise.resolve(new Response(null, { status: 200 }));
    const probe = vi.spyOn(window, 'fetch').mockReturnValue(head);
    let insideUp = false;
    const open = vi.spyOn(window, 'open').mockImplementation(() => {
      expect(insideUp).toBe(true); return null;
    });
    link.Url = 'docs/image.png'; link.reapplyConfig();
    await Promise.resolve(); await Promise.resolve();
    await head;
    expect(read).toHaveBeenCalledExactlyOnceWith('docs/image.png');
    expect(probe).toHaveBeenCalledExactlyOnceWith('/project/docs/image.png', expect.objectContaining({
      method: 'HEAD', cache: 'no-store', redirect: 'error', signal: expect.any(AbortSignal),
    }));
    click({ insideUp: value => { insideUp = value; } });
    expect(open).toHaveBeenCalledExactlyOnceWith('/project/docs/image.png', '_blank', 'noopener,noreferrer');
  });

  it('does nothing in editor mode', () => {
    vi.spyOn(handle.viewer.modes, 'activeMode', 'get').mockReturnValue('editor');
    const open = vi.spyOn(window, 'open').mockReturnValue(null);
    click();
    expect(open).not.toHaveBeenCalled();
  });

  it('does nothing when disabled or empty', () => {
    const open = vi.spyOn(window, 'open').mockReturnValue(null);
    link.node.userData.realvirtual.WebLink._enabled = false;
    click();
    link.node.userData.realvirtual.WebLink._enabled = true;
    link.Url = '  '; link.reapplyConfig();
    click();
    expect(open).not.toHaveBeenCalled();
  });

  it('ignores camera drags and touch long presses, but accepts a tap', () => {
    const open = vi.spyOn(window, 'open').mockReturnValue(null);
    click({ drag: true });
    click({ touch: true, longPress: true });
    expect(open).not.toHaveBeenCalled();
    click({ touch: true });
    expect(open).toHaveBeenCalledOnce();
  });

  it('opens only once for a double click', () => {
    const open = vi.spyOn(window, 'open').mockReturnValue(null);
    const time = vi.spyOn(performance, 'now').mockReturnValue(1000);
    click({ clickCount: 1 });
    time.mockReturnValue(1900); // OS double-click count remains authoritative beyond our fallback interval.
    click({ clickCount: 2 });
    handle.viewer.renderer.domElement.dispatchEvent(new MouseEvent('dblclick', { ...at(), bubbles: true }));
    expect(open).toHaveBeenCalledOnce();
  });

  it('uses a merge claim, action picking and a tooltip above Metadata', () => {
    expect(getCapabilities('WebLink')).toMatchObject({
      authorable: true, claimsNode: true, bake: 'merge', pick: 'action', clickWhenGated: true,
      ui: { tooltip: 'web-link', priority: 9 },
    });
    expect(tooltipRegistry.getDataResolver('web-link')!(link.node, handle.viewer)).toMatchObject({
      label: 'Machine status', url: URL,
    });
  });
});
