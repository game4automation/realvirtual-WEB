// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  BufferAttribute, BufferGeometry, Group, InterleavedBuffer,
  InterleavedBufferAttribute, Mesh, MeshStandardMaterial,
} from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { GLTFExporter } from 'three/examples/jsm/exporters/GLTFExporter.js';
import { MeshBVH } from 'three-mesh-bvh';
import { createBVHPort, type BVHBuildPort } from '../src/core/engine/rv-bvh-build-port';
import { RV_CHAIN_SOURCE } from '../src/core/engine/rv-traverse-utils';
import { exportAssetGlb } from '../src/core/editor/rv-asset-glb-export';
import {
  GlbGeometryUnavailableError, objectToGlb,
} from '../src/core/import/rv-import-object';

// Observe acquisition without replacing the real hold, queue or worker adapter.
const h = vi.hoisted(() => ({
  onHold: undefined as ((hold: { transferred: () => boolean }) => void) | undefined,
}));
vi.mock('../src/core/engine/rv-bvh-build-port', async (original) => {
  const actual = await original<typeof import('../src/core/engine/rv-bvh-build-port')>();
  return {
    ...actual,
    holdBVHGeometryBuffers() {
      const hold = actual.holdBVHGeometryBuffers();
      h.onHold?.(hold);
      return hold;
    },
  };
});

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

// The real GenerateMeshBVHWorker.runTask owns serialization and restoration.
// Only its transport is replaced: postMessage actually detaches the buffers.
class Transport {
  static instances: Transport[] = [];
  static onPost: ((transport: Transport) => void) | undefined;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onerror: ((event: { message: string }) => void) | null = null;
  onmessageerror: (() => void) | null = null;
  posts = 0;
  data!: { position: Float32Array; index: Uint16Array; options: { indirect: boolean } };

  constructor() { Transport.instances.push(this); }
  postMessage(data: unknown, transfer: Transferable[]) {
    this.data = structuredClone(data, { transfer }) as Transport['data'];
    this.posts++;
    Transport.onPost?.(this);
  }
  terminate() {}
  finish() {
    const geometry = new BufferGeometry();
    geometry.setAttribute('position', new BufferAttribute(this.data.position, 3));
    geometry.setIndex(new BufferAttribute(this.data.index, 1));
    const tree = new MeshBVH(geometry, this.data.options);
    this.onmessage?.({ data: { serialized: MeshBVH.serialize(tree), position: this.data.position } });
  }
}

const positions = [0, 0, 0, 2, 0, 0, 0, 3, 0, 2, 3, 0];
const indices = [2, 1, 3, 0, 1, 2];
function part(name = 'Part') {
  const geometry = new BufferGeometry();
  geometry.setAttribute('position', new BufferAttribute(new Float32Array(positions), 3));
  geometry.setIndex(indices);
  const mesh = new Mesh(geometry, new MeshStandardMaterial());
  mesh.name = name;
  return mesh;
}
function nextPost() {
  const posted = deferred<Transport>();
  Transport.onPost = posted.resolve;
  return posted.promise;
}
const ports: BVHBuildPort[] = [];
function port() {
  const result = createBVHPort();
  ports.push(result);
  return result;
}
async function assertRoundTrip(bytes: ArrayBuffer, name = 'Part') {
  const gltf = await new GLTFLoader().parseAsync(bytes, '');
  const mesh = gltf.scene.getObjectByName(name) as Mesh;
  expect(mesh?.isMesh).toBe(true);
  const actual = Array.from(mesh.geometry.getAttribute('position').array);
  expect(actual.every(Number.isFinite)).toBe(true);
  expect(actual).toEqual(positions);
  expect(Array.from(mesh.geometry.index!.array)).toEqual(indices);
}

beforeEach(() => {
  Transport.instances = [];
  Transport.onPost = undefined;
  h.onHold = undefined;
  vi.stubGlobal('Worker', Transport);
});
afterEach(() => {
  for (const instance of ports.splice(0)) instance.dispose();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  h.onHold = undefined;
});

describe('GLB export buffer guards', () => {
  it.each(['position', 'index', 'normal', 'interleaved', 'morph'])('refuses a really detached %s buffer and names the node', async (which) => {
    const mesh = part('Housing');
    let attribute = mesh.geometry.getAttribute('position');
    if (which === 'index') attribute = mesh.geometry.index!;
    if (which === 'normal' || which === 'morph') {
      attribute = new BufferAttribute(new Float32Array(positions.length), 3);
      if (which === 'normal') mesh.geometry.setAttribute('normal', attribute);
      else mesh.geometry.morphAttributes.position = [attribute];
    }
    if (which === 'interleaved') {
      const data = new InterleavedBuffer(new Float32Array(positions), 3);
      attribute = new InterleavedBufferAttribute(data, 3, 0);
      mesh.geometry.setAttribute('normal', attribute);
    }
    const buffer = attribute.array.buffer as ArrayBuffer;
    expect(attribute.count).toBeGreaterThan(0);
    structuredClone(buffer, { transfer: [buffer] });
    expect(attribute.array.length).toBe(0);
    const error = await objectToGlb(mesh).catch((reason: unknown) => reason);
    expect(error).toBeInstanceOf(GlbGeometryUnavailableError);
    expect(error).toMatchObject({ name: 'GlbGeometryUnavailableError' });
    expect((error as Error).message).toContain('Housing');
    expect((error as Error).message).toContain('NOT written');
    expect((error as Error).message).toContain('empty or detached');
  });

  it('exports healthy positions and the original index order', async () => {
    await assertRoundTrip(await objectToGlb(part()));
  });

  it.each(['position', 'index', 'normal', 'interleaved', 'morph', 'interleaved morph'])('refuses a short, nonempty %s array before serialization', async (which) => {
    const mesh = part('Housing');
    let attribute = mesh.geometry.getAttribute('position');
    if (which === 'index') attribute = mesh.geometry.index!;
    if (which === 'normal' || which === 'morph') {
      attribute = new BufferAttribute(new Float32Array(positions.length), 3);
      if (which === 'normal') mesh.geometry.setAttribute('normal', attribute);
      else mesh.geometry.morphAttributes.position = [attribute];
    }
    if (which === 'interleaved' || which === 'interleaved morph') {
      const data = new InterleavedBuffer(new Float32Array(24), 6);
      attribute = new InterleavedBufferAttribute(data, 3, 3);
      if (which === 'interleaved') mesh.geometry.setAttribute('normal', attribute);
      else mesh.geometry.morphAttributes.position = [attribute];
      data.array = data.array.slice(0, 18);
    } else {
      (attribute as BufferAttribute).array = attribute.array.slice(0, attribute.array.length - attribute.itemSize);
    }
    expect(attribute.array.length).toBeGreaterThan(0);
    const parse = vi.spyOn(GLTFExporter.prototype, 'parseAsync');
    await expect(objectToGlb(mesh)).rejects.toMatchObject({
      name: 'GlbGeometryUnavailableError',
      message: expect.stringMatching(/NOT written.*Housing.*inconsistent/),
    });
    expect(parse).not.toHaveBeenCalled();
  });

  it('accepts healthy interleaved storage with a stride larger than the attribute size', async () => {
    const mesh = part();
    const data = new InterleavedBuffer(new Float32Array(24), 6);
    mesh.geometry.setAttribute('normal', new InterleavedBufferAttribute(data, 3, 3));
    await assertRoundTrip(await objectToGlb(mesh));
  });

  it('refuses detached energy-chain source geometry before copying its attributes', async () => {
    const mesh = part('ChainSource');
    mesh.userData[RV_CHAIN_SOURCE] = true;
    mesh.geometry.setAttribute('skinIndex', new BufferAttribute(new Uint16Array(16), 4));
    const root = new Group();
    root.add(mesh);
    const buffer = mesh.geometry.index!.array.buffer as ArrayBuffer;
    structuredClone(buffer, { transfer: [buffer] });
    await expect(exportAssetGlb(root)).rejects.toMatchObject({
      name: 'GlbGeometryUnavailableError',
      message: expect.stringContaining('ChainSource'),
    });
  });

  it('refuses bytes if the port reports a transfer during serialization', async () => {
    let acquired!: { transferred: () => boolean };
    h.onHold = (hold) => { acquired = hold; };
    const original = GLTFExporter.prototype.parseAsync;
    vi.spyOn(GLTFExporter.prototype, 'parseAsync').mockImplementation(async function (this: GLTFExporter, input, options) {
      const bytes = await original.call(this, input, options);
      // Model a violated port invariant after the pre-serialization check.
      acquired.transferred = () => true;
      return bytes;
    });
    await expect(objectToGlb(part('Housing'))).rejects.toMatchObject({
      name: 'GlbGeometryUnavailableError',
      message: expect.stringContaining('Housing'),
    });
  });

  it('releases the hold after a guard error', async () => {
    const broken = part();
    const buffer = broken.geometry.index!.array.buffer as ArrayBuffer;
    structuredClone(buffer, { transfer: [buffer] });
    await expect(objectToGlb(broken)).rejects.toBeInstanceOf(GlbGeometryUnavailableError);
    const posted = nextPost();
    const build = port().generate(part().geometry, { indirect: true });
    (await posted).finish();
    await build;
  });
});

describe('GLB export with background BVH transfers', () => {
  it.each(['serializer', 'editor', 'energy-chain'])('waits for an in-flight transfer before %s export without changing indices', async (route) => {
    const mesh = part();
    if (route === 'energy-chain') {
      mesh.userData[RV_CHAIN_SOURCE] = true;
      mesh.geometry.setAttribute('skinIndex', new BufferAttribute(new Uint16Array(16), 4));
    }
    const posted = nextPost();
    const build = port().generate(mesh.geometry, { indirect: true });
    const worker = await posted;
    expect(mesh.geometry.getAttribute('position').array.length).toBe(0);
    expect(mesh.geometry.index!.array.length).toBe(0);
    const acquired = deferred();
    h.onHold = () => acquired.resolve();
    const parse = vi.spyOn(GLTFExporter.prototype, 'parseAsync');
    const root = new Group();
    root.add(mesh);
    let produced = false;
    const output = (route === 'serializer' ? objectToGlb(root) : exportAssetGlb(root))
      .then((bytes) => { produced = true; return bytes; });
    await acquired.promise;
    expect(produced).toBe(false);
    expect(parse).not.toHaveBeenCalled();
    worker.finish();
    await build;
    await assertRoundTrip(await output);
  });

  it('defers a queued second transfer across an asynchronous serializer wait, then runs it', async () => {
    const first = part();
    const second = part('Second');
    const root = new Group();
    root.add(first, second);
    const p = port();
    const posted = nextPost();
    const firstBuild = p.generate(first.geometry, { indirect: true });
    const worker = await posted;
    const reachedWorker = deferred();
    let checks = 0;
    const secondBuild = p.generate(second.geometry, {
      indirect: true,
      shouldAbort: () => { if (++checks === 2) reachedWorker.resolve(); return false; },
    });
    const acquired = deferred();
    h.onHold = () => acquired.resolve();
    const entered = deferred();
    const resume = deferred();
    const original = GLTFExporter.prototype.parseAsync;
    vi.spyOn(GLTFExporter.prototype, 'parseAsync').mockImplementation(async function (this: GLTFExporter, input, options) {
      entered.resolve();
      await resume.promise;
      return original.call(this, input, options);
    });
    const output = objectToGlb(root);
    await acquired.promise;
    worker.finish();
    await Promise.all([firstBuild, reachedWorker.promise, entered.promise]);
    expect(worker.posts).toBe(1);
    expect(second.geometry.getAttribute('position').array.length).toBe(positions.length);
    const secondPosted = nextPost();
    resume.resolve();
    const bytes = await output;
    (await secondPosted).finish();
    await secondBuild;
    await assertRoundTrip(bytes);
    await assertRoundTrip(bytes, 'Second');
    expect(worker.posts).toBe(2);
    expect(Array.from(second.geometry.index!.array)).toEqual(indices);
  });

  it('keeps transfers held until both overlapping exports release', async () => {
    const entered = [deferred(), deferred()];
    const resume = [deferred(), deferred()];
    const original = GLTFExporter.prototype.parseAsync;
    let calls = 0;
    vi.spyOn(GLTFExporter.prototype, 'parseAsync').mockImplementation(async function (this: GLTFExporter, input, options) {
      const index = calls++;
      entered[index].resolve();
      await resume[index].promise;
      return original.call(this, input, options);
    });
    const first = objectToGlb(part());
    await entered[0].promise;
    const second = objectToGlb(part());
    await entered[1].promise;
    const reachedWorker = deferred();
    let checks = 0;
    const posted = nextPost();
    const build = port().generate(part().geometry, {
      indirect: true,
      shouldAbort: () => { if (++checks === 2) reachedWorker.resolve(); return false; },
    });
    await reachedWorker.promise;
    expect(Transport.instances[0].posts).toBe(0);
    resume[0].resolve();
    await assertRoundTrip(await first);
    expect(Transport.instances[0].posts).toBe(0);
    resume[1].resolve();
    const bytes = await second;
    (await posted).finish();
    await build;
    await assertRoundTrip(bytes);
    expect(Transport.instances[0].posts).toBe(1);
  });

  it('releases queued transfers when serialization throws', async () => {
    const entered = deferred();
    const resume = deferred();
    vi.spyOn(GLTFExporter.prototype, 'parseAsync').mockImplementation(async () => {
      entered.resolve();
      await resume.promise;
      throw new Error('Encoding failed');
    });
    const output = objectToGlb(part());
    const rejection = expect(output).rejects.toThrow('Encoding failed');
    await entered.promise;
    const posted = nextPost();
    const build = port().generate(part().geometry, { indirect: true });
    resume.resolve();
    await rejection;
    (await posted).finish();
    await build;
  });
});
