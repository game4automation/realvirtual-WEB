// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import { afterEach, expect, it, vi } from 'vitest';
import { Object3D, Scene } from 'three';
import { adapterOfSelf } from '@rv/plugins/des/des-self-adapter';
import { Downtime } from '@rv/plugins/des/material-flow/Downtime';
import { registerMaterialFlow } from '../../src/core/material-flow/registry';
import type { MaterialFlowDefinition } from '../../src/core/material-flow/define-material-flow';
import { runnerFixture } from './runner-fixture';

afterEach(() => { vi.restoreAllMocks(); });

function world() {
  registerMaterialFlow(Downtime as unknown as MaterialFlowDefinition);
  const scene = new Scene();
  const station = new Object3D();
  station.name = 'Unit';
  station.userData.realvirtual = { Station: {} };
  const downtime = new Object3D();
  downtime.name = 'Stop';
  downtime.userData.realvirtual = { Downtime: { MTBF: 2, MTTR: 4, TargetComponentPath: 'Unit' } };
  scene.add(station, downtime);
  const f = runnerFixture(scene);
  f.runner.start([], { root: scene, host: f.host });
  const unit = () => f.runner.liveInstances.find(i => i.def.type === 'Station')!.adapter;
  return { ...f, scene, unit };
}

it('keeps the adapter non-enumerable and drops old selves on rebind, removal and disposal', () => {
  const f = world();
  const old = f.unit();
  expect(adapterOfSelf(old.self)).toBe(old);
  const key = Object.getOwnPropertySymbols(old.self).find(k => Reflect.get(old.self, k) === old)!;
  expect(Object.getOwnPropertyDescriptor(old.self, key)?.enumerable).toBe(false);
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  f.runner.rebindScene();
  expect(adapterOfSelf(old.self)).toBeNull();
  expect(adapterOfSelf(old.self)).toBeNull();
  expect(warn.mock.calls.filter(([msg]) => String(msg).includes('no scene adapter'))).toHaveLength(1);
  expect(Reflect.has(old.self, key)).toBe(false);
  const rebound = f.unit();
  expect(adapterOfSelf(rebound.self)).toBe(rebound);
  f.scene.clear();
  f.runner.rebindScene();
  expect(adapterOfSelf(rebound.self)).toBeNull();
  const other = world();
  const self = other.unit().self;
  other.runner.dispose();
  expect(adapterOfSelf(self)).toBeNull();
});

it('resolves Downtime against its own manager on restore with two live runners', () => {
  const a = world();
  const saved = JSON.parse(a.runner.snapshotJson());
  const b = world();
  a.runner.restoreFull(saved);
  expect(adapterOfSelf(a.unit().self)).toBe(a.unit());
  expect(adapterOfSelf(b.unit().self)).toBe(b.unit());
  a.manager.processAnimated(2);
  expect(a.unit().isFailure).toBe(true);
  expect(b.unit().isFailure).toBe(false);
});

it('warns once for an unbound instance', () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const self = {};
  expect(adapterOfSelf(self)).toBeNull();
  expect(adapterOfSelf(self)).toBeNull();
  expect(warn).toHaveBeenCalledTimes(1);
});
