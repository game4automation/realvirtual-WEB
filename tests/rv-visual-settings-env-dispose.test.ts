// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AmbientLight, DirectionalLight, PCFShadowMap, Scene, Texture } from 'three';
import { VisualSettingsManager, type ViewerVisualState } from '../src/core/rv-visual-settings-manager';

const mocks = vi.hoisted(() => ({
  loadAsync: vi.fn(),
  fromEquirectangular: vi.fn(),
  fromEquirectangularAsync: vi.fn(),
  disposePMREM: vi.fn(),
}));

vi.mock('three/examples/jsm/loaders/RGBELoader.js', () => ({
  RGBELoader: class {
    loadAsync = mocks.loadAsync;
  },
}));

vi.mock('three', async () => ({
  ...await vi.importActual<typeof import('three')>('three'),
  PMREMGenerator: class {
    fromEquirectangular = mocks.fromEquirectangular;
    dispose = mocks.disposePMREM;
  },
}));

vi.mock('three/webgpu', () => ({
  PMREMGenerator: class {
    fromEquirectangularAsync = mocks.fromEquirectangularAsync;
    dispose = mocks.disposePMREM;
  },
}));

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function texture() {
  const t = new Texture();
  vi.spyOn(t, 'dispose');
  return t;
}

function manager(isWebGPU = false) {
  const scene = new Scene();
  const dirLight = new DirectionalLight();
  scene.add(dirLight);
  const renderer = { shadowMap: { enabled: false, type: PCFShadowMap } };
  const work: Promise<unknown>[] = [];
  const state = {
    scene, renderer, isWebGPU, ambientLight: new AmbientLight(), dirLight, sceneFixtures: new Set(),
    _shadowsDirty: false, _renderDirty: false,
    trackLoadingWork: (p: Promise<unknown>) => work.push(p),
  } as unknown as ViewerVisualState;
  return { m: new VisualSettingsManager(state), scene, work };
}

describe('VisualSettingsManager environment lifetime (LOP #1016)', () => {
  beforeEach(() => { vi.resetAllMocks(); });

  it.each(['default', 'simple'] as const)('WebGL: drops a late HDR in %s mode before PMREM', async (mode) => {
    const { m, scene, work } = manager();
    const pending = deferred<Texture>();
    mocks.loadAsync.mockReturnValueOnce(pending.promise);
    const original = texture();
    scene.environment = original;
    const intensity = scene.environmentIntensity;
    m.configureUnlitReflections(true, 0.25);
    m.lightingMode = mode;
    expect(mocks.loadAsync).toHaveBeenCalledOnce();

    m.dispose();
    const hdr = texture();
    pending.resolve(hdr);
    await Promise.all(work);

    expect(hdr.dispose).toHaveBeenCalledOnce();
    expect(mocks.fromEquirectangular).not.toHaveBeenCalled();
    expect(scene.environment).toBe(original);
    expect(scene.environmentIntensity).toBe(intensity);
  });

  it('releases the previous map and a late override without replacing the scene environment', async () => {
    const { m, scene, work } = manager();
    const previous = texture();
    mocks.loadAsync.mockResolvedValueOnce(texture());
    mocks.fromEquirectangular.mockReturnValueOnce({ texture: previous });
    m.lightingMode = 'default';
    await Promise.all(work);
    expect(scene.environment).toBe(previous);

    const pending = deferred<Texture>();
    mocks.loadAsync.mockReturnValueOnce(pending.promise);
    const override = m.setEnvironmentHdrOverride('hall.hdr');
    expect(mocks.loadAsync).toHaveBeenLastCalledWith('hall.hdr');
    m.dispose();
    const hdr = texture();
    pending.resolve(hdr);
    await override;

    expect(scene.environment).toBe(previous);
    expect(previous.dispose).toHaveBeenCalledOnce();
    expect(hdr.dispose).toHaveBeenCalledOnce();
    expect(mocks.fromEquirectangular).toHaveBeenCalledOnce();
  });

  it('absorbs loader failures after disposal', async () => {
    const { m } = manager();
    const pending = deferred<Texture>();
    mocks.loadAsync.mockReturnValueOnce(pending.promise);
    const load = m.loadEnvMap();
    m.dispose();
    pending.reject(new Error('late HDR failure'));
    await expect(load).resolves.toBeUndefined();
  });

  it('still propagates loader failures while active', async () => {
    const { m } = manager();
    const error = new Error('HDR failure');
    mocks.loadAsync.mockRejectedValueOnce(error);
    await expect(m.loadEnvMap()).rejects.toBe(error);
  });

  it('WebGPU: frees a PMREM result that finishes after disposal', async () => {
    const { m, scene, work } = manager(true);
    const hdr = texture();
    const result = texture();
    const started = deferred<void>();
    const pending = deferred<{ texture: Texture }>();
    mocks.loadAsync.mockResolvedValueOnce(hdr);
    mocks.fromEquirectangularAsync.mockImplementationOnce(() => {
      started.resolve();
      return pending.promise;
    });
    m.lightingMode = 'default';
    await started.promise;
    m.dispose();
    pending.resolve({ texture: result });
    await Promise.all(work);

    expect(scene.environment).toBeNull();
    expect(result.dispose).toHaveBeenCalledOnce();
    expect(hdr.dispose).toHaveBeenCalledOnce();
    expect(mocks.disposePMREM).toHaveBeenCalledOnce();
  });

  it('disposes once and ignores subsequent loads and overrides', async () => {
    const { m, work } = manager();
    const result = texture();
    mocks.loadAsync.mockResolvedValueOnce(texture());
    mocks.fromEquirectangular.mockReturnValueOnce({ texture: result });
    m.lightingMode = 'default';
    await Promise.all(work);

    m.dispose();
    m.dispose();
    await expect(m.loadEnvMap()).resolves.toBeUndefined();
    await expect(m.setEnvironmentHdrOverride('late.hdr')).resolves.toBeUndefined();
    expect(result.dispose).toHaveBeenCalledOnce();
    expect(mocks.loadAsync).toHaveBeenCalledOnce();
  });

  it('WebGL: assigns the generated map while active and keeps it until disposal', async () => {
    const { m, scene, work } = manager();
    const hdr = texture();
    const result = texture();
    mocks.loadAsync.mockResolvedValueOnce(hdr);
    mocks.fromEquirectangular.mockReturnValueOnce({ texture: result });
    m.lightingMode = 'default';
    await Promise.all(work);

    expect(scene.environment).toBe(result);
    expect(hdr.dispose).toHaveBeenCalledOnce();
    expect(mocks.disposePMREM).toHaveBeenCalledOnce();
    expect(result.dispose).not.toHaveBeenCalled();
    m.dispose();
    expect(result.dispose).toHaveBeenCalledOnce();
    expect(scene.environment).toBe(result);
  });
});
