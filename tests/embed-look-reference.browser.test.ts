// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { commands } from 'vitest/browser';
import { NeutralToneMapping, PerspectiveCamera } from 'three';
import { defineRVEmbedElement, type RVEmbedReadyDetail, type RVEmbedLookReadyDetail } from '../src/embed/rv-embed-element';
import type { RVEmbedViewer } from '../src/embed/rv-embed-viewer';
import {
  createStudioElement, deferred, disposeStudioFixtureResources, installStudioBrowserMocks,
  installStudioTestHarness, plainBytes,
} from './helpers/embed-studio-fixture';

declare module 'vitest/browser' {
  interface BrowserCommands {
    embedLookReference(pngBase64?: string): Promise<{ writeEnabled: boolean; base64: string | null }>;
  }
}

const WIDTH = 320;
const HEIGHT = 200;
const FOV = 50;
const EXPOSURE = 1.25;
// RGB MAD on the complete 320x200 image, in byte-channel units. Budget 1.5:
// even 2% edge pixels differing by 60 levels contribute only 1.2. Broad PBR
// lighting/tone changes affect face interiors, rather than just AA edges.
// This is an initial cross-NVIDIA budget, NOT a measured two-machine result;
// the wrapper must measure it before accepting the reference. Exact look-state
// checks and the contact-only pixel control below also catch small/global-MAD
// changes (a missing shadow occupies too few pixels to trust MAD alone).
const MAX_MEAN_CHANNEL_DISTANCE = 1.5;

beforeEach(() => {
  installStudioTestHarness();
  installStudioBrowserMocks();
  // Pin the actual DPR too, including hosts whose device scale is below one.
  vi.stubGlobal('devicePixelRatio', 1);
  defineRVEmbedElement();
});

afterEach(() => {
  try { disposeStudioFixtureResources(); }
  finally { vi.restoreAllMocks(); vi.unstubAllGlobals(); }
});

function imageCanvas() {
  const canvas = document.createElement('canvas');
  canvas.width = WIDTH;
  canvas.height = HEIGHT;
  const context = canvas.getContext('2d');
  if (!context) throw new Error('Canvas 2D is required to read the embed reference');
  return { canvas, context };
}

function capture(viewer: RVEmbedViewer) {
  const { canvas, context } = imageCanvas();
  const source = viewer.renderer.domElement;
  expect([source.width, source.height]).toEqual([WIDTH, HEIGHT]);
  // captureFrame() encodes lossy WebP. Use its render-then-read pattern with
  // lossless PNG instead: NO await/task boundary between the forced frame and
  // drawImage, so preserveDrawingBuffer=false cannot discard the source first.
  // The viewer is paused, so step(0) draws without any fixed simulation tick.
  viewer.step(0);
  context.drawImage(source, 0, 0);
  return { pixels: context.getImageData(0, 0, WIDTH, HEIGHT).data, png: canvas.toDataURL('image/png').split(',')[1] };
}

async function decodeReference(base64: string): Promise<Uint8ClampedArray> {
  const image = new Image();
  image.src = `data:image/png;base64,${base64}`;
  await image.decode();
  expect([image.naturalWidth, image.naturalHeight], 'Reference dimensions must match the fixed canvas').toEqual([WIDTH, HEIGHT]);
  const { context } = imageCanvas();
  context.drawImage(image, 0, 0);
  return context.getImageData(0, 0, WIDTH, HEIGHT).data;
}

function meanChannelDistance(actual: Uint8ClampedArray, reference: Uint8ClampedArray): number {
  expect(actual.length).toBe(reference.length);
  let distance = 0;
  for (let i = 0; i < actual.length; i += 4) {
    // Compare every pixel's RGB, excluding the constant opaque alpha channel.
    for (let channel = 0; channel < 3; channel++) distance += Math.abs(actual[i + channel] - reference[i + channel]);
  }
  return distance / (WIDTH * HEIGHT * 3);
}

function brightness(pixels: Uint8ClampedArray, offset: number): number {
  return (pixels[offset] + pixels[offset + 1] + pixels[offset + 2]) / 3;
}

function regionBrightness(pixels: Uint8ClampedArray, x: number, y: number, width: number, height: number): number {
  let sum = 0;
  for (let row = y; row < y + height; row++) {
    for (let column = x; column < x + width; column++) sum += brightness(pixels, (row * WIDTH + column) * 4);
  }
  return sum / (width * height);
}

function assertVisibleContactShadow(viewer: RVEmbedViewer, pixels: Uint8ClampedArray): void {
  const background = regionBrightness(pixels, 8, 8, 16, 16);
  const model = regionBrightness(pixels, 144, 80, 32, 32);
  expect(background - model, `Model/background contrast: ${(background - model).toFixed(3)}`).toBeGreaterThan(20);
  const plane = viewer.scene.getObjectByName('__rv_embed_contact_shadow');
  expect(plane, 'rv-look-ready must include the baked contact-shadow plane').toBeDefined();
  expect(plane!.visible).toBe(true);
  // A cast shadow alone could satisfy a generic dark-floor check. Hide ONLY
  // the embed-owned contact helper for a second capture to measure its actual
  // visible contribution; model and key-light shadow remain untouched.
  let withoutContact: Uint8ClampedArray;
  try {
    plane!.visible = false;
    withoutContact = capture(viewer).pixels;
  } finally { plane!.visible = true; }
  const floor: Array<{ contribution: number; value: number }> = [];
  // Lower centre contains the projected base and its narrow blurred fringe.
  // Rank the strongest 32 pixels there rather than pinning individual AA edges
  // to one driver's rasterisation. A missing/invisible bake has zero contribution.
  for (let y = 100; y < 180; y++) {
    for (let x = 80; x < 240; x++) {
      const offset = (y * WIDTH + x) * 4;
      const value = brightness(pixels, offset);
      floor.push({ contribution: brightness(withoutContact, offset) - value, value });
    }
  }
  const fringe = floor.sort((a, b) => b.contribution - a.contribution).slice(0, 32);
  const contribution = fringe.reduce((sum, pixel) => sum + pixel.contribution, 0) / fringe.length;
  const darkness = background - fringe.reduce((sum, pixel) => sum + pixel.value, 0) / fringe.length;
  expect(contribution, `Contact-shadow contribution: ${contribution.toFixed(3)} / 255`).toBeGreaterThanOrEqual(2);
  expect(darkness, `Under-model/open-background darkness: ${darkness.toFixed(3)} / 255`).toBeGreaterThanOrEqual(4);
}

it('matches the fixed full studio look and visibly bakes its contact shadow', async () => {
  // The same path generates and checks the reference. Node owns the flag and
  // the ONE writable fixture path; normal runs fail clearly if it is missing.
  const reference = await commands.embedLookReference();
  const element = createStudioElement();
  element.style.width = `${WIDTH}px`;
  element.style.height = `${HEIGHT}px`;
  element.setAttribute('src', 'embed-look-reference.glb');
  element.setAttribute('run', 'manual');
  element.setAttribute('interactive', 'none');
  element.setAttribute('dpr-cap', '1');
  element.setAttribute('background', '#ffffff');
  element.setAttribute('look', 'studio');
  element.setAttribute('quality', 'full');
  element.setAttribute('exposure', String(EXPOSURE));
  // No environment URL: the product's RoomEnvironment fallback is procedural,
  // deterministic and network-free. Reuse the studio harness's native 16px
  // PMREM / 128px key shadow plus the real lazy 256px contact-shadow bake.
  element.setModelData(await plainBytes());
  const ready = deferred<RVEmbedViewer>();
  const lookReady = deferred<RVEmbedLookReadyDetail>();
  element.addEventListener('rv-ready', event => ready.resolve((event as CustomEvent<RVEmbedReadyDetail>).detail.viewer), { once: true });
  element.addEventListener('rv-look-ready', event => lookReady.resolve((event as CustomEvent<RVEmbedLookReadyDetail>).detail), { once: true });
  element.addEventListener('rv-error', event => {
    const error = (event as CustomEvent<{ error: unknown }>).detail.error;
    ready.reject(error);
    lookReady.reject(error);
  }, { once: true });
  document.body.append(element);
  // Subscribe to both promises before boot so a product error cannot become an
  // unhandled rejection. Neither readiness gate depends on a timer or a sleep.
  const [viewer, look] = await Promise.all([ready.promise, lookReady.promise, element.viewer.play()]);
  element.viewer.pause();
  expect(viewer.loop.isPaused).toBe(true);
  expect(viewer.fixedTickCount, 'The fixture must start without a simulation tick').toBe(0);
  expect(look).toEqual({ quality: 'full', environment: 'fallback' });
  expect(viewer.scene.environment, 'Studio environment must be present').not.toBeNull();
  expect(viewer.renderer.toneMapping).toBe(NeutralToneMapping);
  expect(viewer.renderer.toneMappingExposure).toBe(EXPOSURE);
  expect(viewer.renderer.getPixelRatio()).toBe(1);
  viewer.controls.enableDamping = false;
  viewer.cameraManager.fov = FOV;
  element.viewer.camera.tween({ position: [1.7, 1.3, 2], target: [0, -0.05, 0] }, 0);
  expect(viewer.controls.object).toBeInstanceOf(PerspectiveCamera);
  expect((viewer.controls.object as PerspectiveCamera).fov).toBe(FOV);
  const ticks = viewer.fixedTickCount;
  const actual = capture(viewer);
  assertVisibleContactShadow(viewer, actual.pixels);
  expect(viewer.fixedTickCount, 'Captures must never advance simulation').toBe(ticks);

  if (reference.writeEnabled) {
    // Only reached after the nonuniform-image AND visible-contact-shadow guards.
    await commands.embedLookReference(actual.png);
    console.info('Wrote tests/fixtures/embed-look-reference.png; review and commit this reference.');
  } else {
    if (!reference.base64) throw new Error('Missing tests/fixtures/embed-look-reference.png; set RV_WRITE_EMBED_LOOK_REFERENCE=1 to generate it.');
    const distance = meanChannelDistance(actual.pixels, await decodeReference(reference.base64));
    console.info(`Embed look mean RGB channel distance: ${distance.toFixed(6)} / 255`);
    expect(distance, `Embed look mean RGB channel distance ${distance.toFixed(6)} / 255 exceeds ${MAX_MEAN_CHANNEL_DISTANCE}`)
      .toBeLessThanOrEqual(MAX_MEAN_CHANNEL_DISTANCE);
  }
});
