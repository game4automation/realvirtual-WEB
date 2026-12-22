// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * web_component_get / _get_all / _list read a component that is AUTHORED on a
 * node but not constructed (2026-11-20, DES high-bay test): in the asset editor
 * and for on-demand runtimes (DES `Storage` on a parametric family's generated
 * `Lagerplaetze` node) they answered "not found" although web_node_tree badged
 * the type. They now answer from the extras, marked `source: "authored"`; a
 * constructed instance still wins.
 */

import { describe, expect, it } from 'vitest';
import { Object3D, Scene } from 'three';
import { NodeRegistry } from '../src/core/engine/rv-node-registry';
import { McpSceneTools } from '../src/plugins/mcp-bridge/rv-mcp-scene-tools';
import type { RVViewer } from '../src/core/rv-viewer';

const STORAGE = { MaxCapacity: 40, Strategy: 'FIFO', AutoRelease: true };

function fixture() {
  const scene = new Scene();
  const reg = new NodeRegistry();
  const add = (parent: Object3D, name: string, path: string, rv?: Record<string, unknown>): Object3D => {
    const n = new Object3D();
    n.name = name;
    if (rv) n.userData.realvirtual = rv;
    parent.add(n);
    reg.registerNode(path, n);
    return n;
  };
  const warehouse = add(scene, 'Warehouse', '/Warehouse');
  const gen = add(warehouse, '_Generated', '/Warehouse/_Generated');
  add(gen, 'Lagerplaetze', '/Warehouse/_Generated/Lagerplaetze', { Storage: STORAGE });
  add(gen, 'RBG_Fahrwerk', '/Warehouse/_Generated/RBG_Fahrwerk', { Drive: { TargetSpeed: 2000 } });
  // a node with a constructed instance: the instance wins over its extras
  add(gen, 'Live', '/Warehouse/_Generated/Live', { Drive: { TargetSpeed: 1 } });
  reg.register('Drive', '/Warehouse/_Generated/Live', { TargetSpeed: 777 });
  const viewer = { registry: reg, scene } as unknown as RVViewer;
  return new McpSceneTools(() => viewer);
}

describe('component read tools: authored components', () => {
  it('web_component_get answers an authored, unconstructed Storage', async () => {
    const res = JSON.parse(await fixture().webComponentGet('/Warehouse/_Generated/Lagerplaetze', 'Storage'));
    expect(res.error).toBeUndefined();
    expect(res).toMatchObject({ path: '/Warehouse/_Generated/Lagerplaetze', type: 'Storage', source: 'authored' });
    expect(res.properties).toEqual(STORAGE);
  });

  it('web_component_get still reports a type the node does not carry', async () => {
    const res = JSON.parse(await fixture().webComponentGet('/Warehouse/_Generated/Lagerplaetze', 'Sink'));
    expect(res.error).toMatch(/not found/);
  });

  it('web_component_get_all lists authored types beside constructed ones', async () => {
    const tools = fixture();
    const lager = JSON.parse(await tools.webComponentGetAll('/Warehouse/_Generated/Lagerplaetze'));
    expect(lager.components).toEqual([{ type: 'Storage', source: 'authored', properties: STORAGE }]);
    const live = JSON.parse(await tools.webComponentGetAll('/Warehouse/_Generated/Live'));
    expect(live.components).toEqual([{ type: 'Drive', properties: { TargetSpeed: 777 } }]);
  });

  it('web_component_list finds authored Storage nodes', async () => {
    const res = JSON.parse(await fixture().webComponentList('Storage'));
    expect(Array.isArray(res)).toBe(true);
    expect(res).toEqual([{
      path: '/Warehouse/_Generated/Lagerplaetze', name: 'Lagerplaetze', source: 'authored', properties: STORAGE,
    }]);
  });

  it('web_component_list: instances first, then authored nodes without an instance', async () => {
    const res = JSON.parse(await fixture().webComponentList('Drive'));
    expect(res).toEqual([
      { path: '/Warehouse/_Generated/Live', name: 'Live', properties: { TargetSpeed: 777 } },
      { path: '/Warehouse/_Generated/RBG_Fahrwerk', name: 'RBG_Fahrwerk', source: 'authored', properties: { TargetSpeed: 2000 } },
    ]);
  });

  it('web_component_list still names the available types for an unknown type', async () => {
    const res = JSON.parse(await fixture().webComponentList('Sink'));
    expect(res.error).toMatch(/No components of type "Sink"/);
  });
});
