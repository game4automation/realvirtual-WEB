// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, describe, expect, it } from 'vitest';
import { BoxGeometry, Mesh, MeshBasicMaterial, Object3D, Scene } from 'three';
import { RVSource } from '../src/core/engine/rv-source';
import { RVTransportManager } from '../src/core/engine/rv-transport-manager';
import { NodeRegistry } from '../src/core/engine/rv-node-registry';
import { SignalStore } from '../src/core/engine/rv-signal-store';
import { SignalReapplyRegistry } from '../src/core/engine/rv-signal-reapply-registry';
import { EventEmitter } from '../src/core/rv-events';
import type { ViewerEvents } from '../src/core/rv-viewer-events';

/**
 * Continuous parity of the Source request (DES counterpart: tests/des/des-source-signal.node.test.ts):
 * a rising edge of SourceGenerate and the script-API call (`self.source(p).spawn()` ->
 * `spawnFromSource`) both end in `RVSource.spawn`, which owns the Enabled and LimitNumber gates.
 */
const managers: RVTransportManager[] = [];
const resources: { dispose(): void }[] = [];
afterEach(() => {
  for (const tm of managers) tm.reset(true);
  for (const r of resources) r.dispose();
  managers.length = resources.length = 0;
});

function rig(extras: Record<string, unknown> = {}) {
  const scene = new Scene();
  const node = new Object3D();
  node.name = 'Source';
  node.userData.realvirtual = { Source: { Enabled: true, ...extras } };
  const geometry = new BoxGeometry(.1, .1, .1);
  const material = new MeshBasicMaterial();
  resources.push(geometry, material);
  const template = new Mesh(geometry, material);
  template.name = 'Part';
  scene.add(node, template);
  const events = new EventEmitter<ViewerEvents>();
  const tm = new RVTransportManager(events);
  tm.scene = scene; tm.settleEnabled = false; tm.spawnVanishEffects = false;
  managers.push(tm);
  const source = new RVSource(node);
  source.init({ registry: new NodeRegistry(), signalStore: new SignalStore(), scene, root: scene,
    transportManager: tm, events, reapply: new SignalReapplyRegistry() });
  source.spawnParent = scene;
  source.setTemplate(template);
  source.AutomaticGeneration = false;
  Object.assign(source, extras);
  source.reapplyConfig();
  return { tm, source };
}

function edge(r: ReturnType<typeof rig>): void {
  r.source.GenerateMU = true; r.tm.update(.02);
  r.source.GenerateMU = false; r.tm.update(.02);
}

describe('continuous Source: edge and API call share one request gate', () => {
  it('one MU per rising edge and one per call, on the same counter', () => {
    const r = rig();
    edge(r);
    expect(r.tm.mus).toHaveLength(1);
    expect(r.tm.spawnFromSource(r.source)).not.toBeNull();
    edge(r);
    expect(r.tm.mus).toHaveLength(3);
    expect(r.source.Created).toBe(3);
  });

  it('a SourceGenerate level already true at start mints exactly one MU (the DES start parity)', () => {
    const r = rig();
    r.source.GenerateMU = true;
    r.tm.update(.02); r.tm.update(.02); r.tm.update(.02);
    expect(r.tm.mus).toHaveLength(1);
  });

  it('LimitNumber is respected by edges and calls alike', () => {
    const r = rig({ LimitNumber: true, MaxNumberMUs: 2 });
    edge(r);
    expect(r.tm.spawnFromSource(r.source)).not.toBeNull();
    expect(r.tm.spawnFromSource(r.source)).toBeNull();
    edge(r);
    expect(r.tm.mus).toHaveLength(2);
  });
});
