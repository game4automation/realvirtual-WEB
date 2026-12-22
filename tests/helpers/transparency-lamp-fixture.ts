// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { BoxGeometry, Mesh, MeshStandardMaterial } from 'three';
import { EventEmitter } from '../../src/core/rv-events';
import type { ViewerEvents } from '../../src/core/rv-viewer-events';
import { constructComponentOnNode } from '../../src/core/engine/rv-scene-loader';
import type { RVLamp } from '../../src/core/engine/rv-lamp';
import '../../src/core/engine/rv-lamp';
import { LampManager } from '../../src/core/engine/rv-lamp-manager';
import { group, withComponent } from '../fixtures/bake-fixture';
import { transparencyFixture } from './transparency-fixture';

export async function transparencyLampFixture(late: boolean) {
  const events = new EventEmitter<ViewerEvents>();
  const h = await transparencyFixture({ ready: false, events, decorate(owner) {
    const lampNode = withComponent(group('Lamp'), 'Lamp');
    const mesh = new Mesh(new BoxGeometry(), new MeshStandardMaterial({ color: 0x2468ac, roughness: 0.7 }));
    mesh.name = 'LampPanel'; lampNode.add(mesh); owner.add(lampNode);
  } });
  const mesh = h.template.getObjectByName('LampPanel') as Mesh;
  const authored = mesh.material as MeshStandardMaterial;
  if (late) { h.component.onSceneReady(h.ctx); h.set(true); }
  const optical = mesh.material;
  const manager = new LampManager();
  const lamp = constructComponentOnNode({ ...h.deps, lampManager: manager }, h.template.getObjectByName('Lamp')!, 'Lamp', {}) as RVLamp;
  if (!late) { h.component.onSceneReady(h.ctx); h.set(true); }
  lamp.setDisplayedLit(true);
  h.manager.update();
  return { h, mesh, authored, optical, lamp, manager, events };
}
