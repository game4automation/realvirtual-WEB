// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Object3D, Scene } from 'three';
import { RVMovingUnit } from '../src/core/engine/rv-mu';
import { RVSource } from '../src/core/engine/rv-source';
import { muNode, PALLET, PART } from './_mu-preplaced-fixture';

/** Like EuropalletLoaded: all geometry belongs to child MUs, not the MU root. */
function groupedTemplate(): Object3D {
  const template = new Object3D();
  template.name = 'EuropalletLoaded';
  template.userData.realvirtual = { MU: {} };
  const assembly = new Object3D();
  assembly.add(muNode('Pallet', PALLET), muNode('Carton', PART, [0, PALLET[1], 0]));
  template.add(assembly);
  return template;
}

function sourceFor(template: Object3D): RVSource {
  const scene = new Scene();
  scene.add(template);
  const sourceNode = new Object3D();
  sourceNode.name = 'PalletSource';
  scene.add(sourceNode);
  const source = new RVSource(sourceNode);
  source.spawnParent = scene;
  source.setTemplate(template);
  return source;
}

describe('Source template with child MUs and no own geometry', () => {
  // Match the source-template tests: label canvases use their blank Node fallback.
  const g = globalThis as { document?: unknown };
  let hadDocument = false;
  beforeAll(() => {
    hadDocument = 'document' in g;
    if (!hadDocument) g.document = { createElement: () => ({ width: 0, height: 0, getContext: () => null }) };
  });
  afterAll(() => { if (!hadDocument) delete g.document; });

  it('immediately spawns one MU whose transport AABB includes both child MUs', () => {
    const source = sourceFor(groupedTemplate());
    expect(source.templateLoadsReady).toBeNull();
    expect(source.canSpawn()).toBe(true);

    const mu = source.spawnMU() as RVMovingUnit;
    expect(mu).toBeInstanceOf(RVMovingUnit);
    expect(mu.loadedMus).toHaveLength(0);
    expect(mu.node.getObjectByName('Pallet')).toBeDefined();
    expect(mu.node.getObjectByName('Carton')).toBeDefined();
    mu.updateAABB();
    expect(mu.aabb.min.y).toBeCloseTo(0, 5);
    expect(mu.aabb.max.y).toBeCloseTo(PALLET[1] + PART[1], 5);
    expect(mu.aabb.max.y - mu.aabb.min.y).toBeGreaterThan(0);
    expect(mu.aabb.max.x - mu.aabb.min.x).toBeCloseTo(PALLET[0], 5);
    expect(mu.aabb.max.z - mu.aabb.min.z).toBeCloseTo(PALLET[2], 5);
  });

  it('still loads child MUs asynchronously when the carrier has its own mesh', async () => {
    const template = muNode('Pallet', PALLET);
    template.add(
      muNode('CartonA', PART, [-0.2, PALLET[1], 0]),
      muNode('CartonB', PART, [0.2, PALLET[1], 0]),
    );
    const source = sourceFor(template);
    expect(source.templateLoadsReady).not.toBeNull();
    expect(source.canSpawn()).toBe(false);
    expect(source.spawnMU()).toBeNull();

    await source.templateLoadsReady;
    expect(source.canSpawn()).toBe(true);
    const carrier = source.spawnMU() as RVMovingUnit;
    expect(carrier).toBeInstanceOf(RVMovingUnit);
    expect(carrier.loadedMus.map((mu) => mu.node.name).sort()).toEqual(['CartonA', 'CartonB']);
    carrier.updateAABB();
    expect(carrier.aabb.max.y - carrier.aabb.min.y).toBeCloseTo(PALLET[1], 5);
  });

  const helperFlags = ['_isSourceGhost', '_isGhostOverlay', '_isSourcePreview'];
  it.each(helperFlags)('ignores geometry under %s when looking for a carrier body', (flag) => {
    const template = groupedTemplate();
    const helper = new Object3D();
    helper.userData[flag] = true;
    helper.add(muNode('HelperMesh', PALLET).children[0]);
    template.add(helper);

    const source = sourceFor(template);
    expect(source.templateLoadsReady).toBeNull();
    expect(source.canSpawn()).toBe(true);
    expect((source.spawnMU() as RVMovingUnit).loadedMus).toHaveLength(0);
  });

  it.each(helperFlags)('ignores MUs under %s when looking for child loads', (flag) => {
    const template = muNode('Pallet', PALLET);
    const helper = new Object3D();
    helper.userData[flag] = true;
    helper.add(muNode('HelperMU', PART));
    template.add(helper);

    const source = sourceFor(template);
    expect(source.templateLoadsReady).toBeNull();
    expect(source.canSpawn()).toBe(true);
    expect((source.spawnMU() as RVMovingUnit).loadedMus).toHaveLength(0);
  });
});
