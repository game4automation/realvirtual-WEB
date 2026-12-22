// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { pickEmbedQuality, RVEmbedQualityProbe } from '../src/embed/rv-embed-quality';
import { RVEmbedViewer } from '../src/embed/rv-embed-viewer';
import { defineRVEmbedElement } from '../src/embed/rv-embed-element';
import { createStudioViewer, createStudioElement, installStudioBrowserMocks, installStudioTestHarness, disposeStudioFixtureResources, plainBytes, deferred } from './helpers/embed-studio-fixture';

beforeEach(() => installStudioTestHarness());

afterEach(() => {
  try { disposeStudioFixtureResources(); }
  finally { vi.restoreAllMocks(); vi.unstubAllGlobals(); }
});

it('keeps an embed without a look free of studio listeners and quality sampling', () => {
  const canvas = document.createElement('canvas');
  const canvasAdd = vi.spyOn(canvas, 'addEventListener');
  const documentAdd = vi.spyOn(document, 'addEventListener');
  const sources = { now: vi.fn(() => 0), renderedFrames: vi.fn(() => 0) };
  const viewer = createStudioViewer({ canvas, qualitySources: sources, dprCap: 1.5 });
  try {
    // Only Three.js's own two context listeners and the existing simulation
    // visibility listener belong to an ordinary embed, including on software GPUs.
    expect(canvasAdd.mock.calls.filter(([type]) => type === 'webglcontextlost')).toHaveLength(1);
    expect(canvasAdd.mock.calls.filter(([type]) => type === 'webglcontextrestored')).toHaveLength(1);
    expect(documentAdd.mock.calls.filter(([type]) => type === 'visibilitychange')).toHaveLength(1);
    expect(viewer.quality).toBe('full');
    expect(viewer.renderer.getPixelRatio()).toBe(Math.min(devicePixelRatio, 1.5));
    viewer.setPaused('regression', true);
    viewer.setPaused('regression', false);
    viewer.setScrollPerformanceMode(true);
    viewer.setScrollPerformanceMode(false);
    viewer.step(0);
    document.dispatchEvent(new Event('visibilitychange'));
    expect(sources.now).not.toHaveBeenCalled();
    expect(sources.renderedFrames).not.toHaveBeenCalled();
  } finally { viewer.dispose(); }
});

describe('embed tier selection (9.3)', () => {
  it.each([
    ['software', undefined, undefined, 'reduced'],
    ['integrated', 4, 'auto', 'reduced'],
    ['integrated', 16, 'auto', 'reduced'],
    ['discrete', 16, 'auto', 'full'],
    ['apple-silicon', 8, 'auto', 'full'],
    ['unknown', undefined, undefined, 'full'],
    ['unknown', 4, 'auto', 'reduced'],
    ['discrete', 2, 'auto', 'reduced'],
    ['software', 2, 'full', 'full'],
    ['discrete', 32, 'reduced', 'reduced'],
  ] as const)('%s, memory %s, attr %s -> %s', (gpu, deviceMemory, attr, expected) => {
    expect(pickEmbedQuality({ gpu, deviceMemory, attr })).toBe(expected);
  });

  it.each(['invalid', '', 'FULL'])('treats unknown attr %s as auto with exactly one warning', attr => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(pickEmbedQuality({ gpu: 'discrete', attr })).toBe('full');
    expect(warn).toHaveBeenCalledTimes(1);
  });
});

function measurement() {
  let now = 0;
  let frames = 100; // Counts before readiness must not be included.
  const decide = vi.fn();
  const sources = { now: vi.fn(() => now), renderedFrames: vi.fn(() => frames) };
  const probe = new RVEmbedQualityProbe(sources, decide);
  const advance = (ms: number, rendered: number, valid = true) => {
    now += ms; frames += rendered; probe.tick(valid);
  };
  return { probe, decide, sources, advance };
}

describe('one valid FPS window with injected time and rendered-frame source', () => {
  it('waits one second, steps down at 40 rendered FPS once, and stops reading sources', () => {
    const m = measurement();
    m.advance(999, 999);
    expect(m.decide).not.toHaveBeenCalled();
    m.advance(1, 1);
    m.advance(1000, 40);
    expect(m.decide).not.toHaveBeenCalled();
    m.advance(1000, 40);
    expect(m.decide).toHaveBeenCalledExactlyOnceWith('reduced');
    const reads = m.sources.now.mock.calls.length;
    m.advance(10000, 2000);
    expect(m.probe.done).toBe(true);
    expect(m.sources.now).toHaveBeenCalledTimes(reads);
    expect(m.sources.renderedFrames).toHaveBeenCalledTimes(reads);
    expect(m.decide).toHaveBeenCalledTimes(1);
  });

  it.each(['hidden tab', 'scroll throttling', 'paused view'])('excludes duration AND frames during %s', () => {
    const m = measurement();
    m.advance(1000, 60);
    m.advance(500, 20);
    m.advance(0, 0, false);
    m.advance(20000, 10000, false);
    m.advance(0, 0, true);
    m.advance(1499, 59);
    expect(m.decide).not.toHaveBeenCalled();
    m.advance(1, 1);
    expect(m.decide).toHaveBeenCalledExactlyOnceWith('reduced');
  });

  it.each([45, 60])('keeps full at %s FPS and makes no further decision', fps => {
    const m = measurement();
    m.advance(1000, 1000);
    m.advance(2000, fps * 2);
    expect(m.decide).toHaveBeenCalledExactlyOnceWith('full');
    m.advance(10000, 1);
    expect(m.decide).toHaveBeenCalledTimes(1);
  });

  it('does not include an invalid interval spanning the warm-up deadline', () => {
    const m = measurement();
    m.advance(500, 20, false);
    m.advance(20000, 10000, false);
    m.advance(0, 0, true);
    m.advance(2000, 80);
    expect(m.decide).toHaveBeenCalledExactlyOnceWith('reduced');
  });
});

describe('render completion counter (9.10)', () => {
  it('counts each executed render, skips throttled/render-free/suspended calls, and stays read-only', () => {
    const viewer = createStudioViewer({ quality: 'full' });
    try {
      const render = vi.spyOn(viewer.renderer, 'render');
      const initial = viewer.renderedFrames;
      viewer.loop.onRender(1 / 60);
      expect(viewer.renderedFrames).toBe(initial + 1);
      viewer.setScrollPerformanceMode(true);
      viewer.loop.onRender(1 / 120);
      expect(viewer.renderedFrames).toBe(initial + 1);
      viewer.loop.onRender(1 / 40);
      expect(viewer.renderedFrames).toBe(initial + 2);
      viewer.pause();
      viewer.step(1 / 60, { render: false });
      expect(viewer.renderedFrames).toBe(initial + 2);
      // A pause suppresses integration; an interactive render still really executes.
      viewer.step(0);
      expect(viewer.renderedFrames).toBe(initial + 3);
      expect(render).toHaveBeenCalledTimes(3);
      viewer.setPaused('document-hidden', true);
      viewer.loop.tickFromClock(); // The background-clock path never dispatches renders.
      expect(viewer.renderedFrames).toBe(initial + 3);
      const descriptor = Object.getOwnPropertyDescriptor(RVEmbedViewer.prototype, 'renderedFrames');
      expect(descriptor?.set).toBeUndefined();
      viewer.suspendContext();
      const suspended = viewer.renderedFrames;
      viewer.loop.onRender(1);
      expect(viewer.renderedFrames).toBe(suspended);
      viewer.dispose();
      viewer.loop.onRender(1);
      expect(viewer.renderedFrames).toBe(suspended);
    } finally { viewer.dispose(); }
  });

  it('does not count a renderer call that throws before completion', () => {
    const viewer = createStudioViewer({ quality: 'full' });
    try {
      const initial = viewer.renderedFrames;
      vi.spyOn(viewer.renderer, 'render').mockImplementation(() => { throw new Error('render failed'); });
      expect(() => viewer.step(0)).toThrow('render failed');
      expect(viewer.renderedFrames).toBe(initial);
    } finally { viewer.dispose(); }
  });
});

it('uses its own renderer for auto classification without creating a probe canvas', () => {
  const viewer = createStudioViewer({ quality: 'full' });
  const gl = viewer.renderer.getContext();
  const ext = gl.getExtension('WEBGL_debug_renderer_info');
  const getParameter = gl.getParameter.bind(gl);
  const parameters = vi.spyOn(gl, 'getParameter').mockImplementation(key => (
    key === gl.RENDERER || key === ext?.UNMASKED_RENDERER_WEBGL ? 'Intel Iris Graphics' : getParameter(key)
  ));
  try {
    const context = vi.spyOn(viewer.renderer, 'getContext');
    const create = vi.spyOn(document, 'createElement');
    viewer.setQuality('auto');
    expect(context).toHaveBeenCalledTimes(1);
    expect(viewer.quality).toBe('reduced');
    expect(create).not.toHaveBeenCalled();
  } finally { parameters.mockRestore(); viewer.dispose(); }
});

it('observes quality attributes, applies DPR/shadows, and reports the active tier in rv-look-ready', async () => {
  defineRVEmbedElement();
  const mocks = installStudioBrowserMocks();
  const element = createStudioElement();
  vi.stubGlobal('devicePixelRatio', 2);
  try {
    element.setAttribute('src', 'quality-attributes.glb');
    element.setAttribute('run', 'manual');
    element.setAttribute('look', 'studio');
    element.setAttribute('quality', 'reduced');
    element.setAttribute('dpr-cap', '1.5');
    element.setModelData(await plainBytes());
    let viewer!: RVEmbedViewer;
    let nextReady = deferred<void>();
    const qualities: string[] = [];
    element.addEventListener('rv-ready', ((event: CustomEvent<{ viewer: RVEmbedViewer }>) => {
      viewer = event.detail.viewer;
    }) as EventListener);
    element.addEventListener('rv-look-ready', ((event: CustomEvent<{ quality: string }>) => {
      qualities.push(event.detail.quality); nextReady.resolve();
    }) as EventListener);
    document.body.append(element);
    await element.viewer.play();
    await nextReady.promise;
    expect(qualities).toEqual(['reduced']);
    expect(viewer.renderer.shadowMap.enabled).toBe(false);
    expect(viewer.renderer.getPixelRatio()).toBe(1);
    nextReady = deferred<void>();
    element.setAttribute('quality', 'full');
    await nextReady.promise;
    expect(qualities).toEqual(['reduced', 'full']);
    expect(viewer.renderer.shadowMap.enabled).toBe(true);
    expect(viewer.renderer.getPixelRatio()).toBe(1.5);
    nextReady = deferred<void>();
    element.setAttribute('quality', 'reduced');
    await nextReady.promise;
    element.setAttribute('dpr-cap', '0.75');
    expect(viewer.renderer.getPixelRatio()).toBe(0.75);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    nextReady = deferred<void>();
    element.setAttribute('quality', 'invalid');
    await nextReady.promise;
    expect(warn).toHaveBeenCalledTimes(1);
    expect(['full', 'reduced']).toContain(viewer.quality);
  } finally { element.remove(); mocks.restore(); }
});

it.each(['full', 'reduced'] as const)('never starts the runtime sampler for explicit %s quality', async quality => {
  let now = 0;
  let frames = 0;
  const sources = { now: vi.fn(() => now), renderedFrames: vi.fn(() => frames) };
  const change = vi.fn();
  const ready = deferred<void>();
  const viewer = createStudioViewer({ quality, qualitySources: sources, onQualityChange: change, onLookReady: () => ready.resolve() });
  try {
    await viewer.loadModel('explicit-quality.glb', await plainBytes());
    viewer.setStudioLook(true, { contactShadow: false });
    await ready.promise;
    now = 10000;
    frames = 1;
    viewer.step(0);
    expect(viewer.quality).toBe(quality);
    expect(change).not.toHaveBeenCalled();
    expect(sources.now).not.toHaveBeenCalled();
    expect(sources.renderedFrames).not.toHaveBeenCalled();
  } finally { viewer.dispose(); }
});
