// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { Object3D, Scene } from 'three';
import { RVMovingUnit, InstancedMovingUnit } from '../src/core/engine/rv-mu';
import { RVSource } from '../src/core/engine/rv-source';
import {
  cloneTemplateOf, componentExtrasOf, isRuntimeClone, pairCloneWithTemplate, stripRuntimeCloneExtras,
} from '../src/core/engine/rv-runtime-clone';
import { identityIdOf } from '../src/core/engine/rv-decode-identity';
import { setNodeId } from '../src/core/engine/rv-node-id';
import { muNode, PALLET } from './_mu-preplaced-fixture';

function named(name: string): Object3D {
  const node = new Object3D();
  node.name = name;
  return node;
}

const sources: RVSource[] = [];
const spawned: (RVMovingUnit | InstancedMovingUnit)[] = [];
function sourceFor(template: Object3D): RVSource {
  const scene = new Scene();
  const node = named('Source');
  scene.add(template, node);
  const source = new RVSource(node);
  sources.push(source);
  source.spawnParent = scene;
  source.setTemplate(template);
  return source;
}

describe('runtime clone template pairing (plan-2714 P0)', () => {
  // Match source-template-child-mu-loads: the floor marker uses the blank canvas fallback.
  const g = globalThis as { document?: unknown };
  let hadDocument = false;
  beforeAll(() => {
    hadDocument = 'document' in g;
    if (!hadDocument) g.document = { createElement: () => ({ width: 0, height: 0, getContext: () => null }) };
  });
  afterEach(() => {
    for (const mu of spawned.splice(0)) mu.dispose();
    for (const source of sources.splice(0)) source.dispose();
  });
  afterAll(() => { if (!hadDocument) delete g.document; });

  it('pairs every node by index, including same-named siblings and their children', () => {
    const template = named('Template');
    const a = named('Same'); const b = named('Same');
    a.add(named('Leaf')); b.add(named('Leaf'));
    template.add(a, b);
    const clone = template.clone();
    const userDataBefore = JSON.stringify(clone.toJSON());
    pairCloneWithTemplate(clone, template);

    const templates: Object3D[] = []; const clones: Object3D[] = [];
    template.traverse((node) => templates.push(node));
    clone.traverse((node) => clones.push(node));
    expect(clones).toHaveLength(5);
    for (let i = 0; i < clones.length; i++) {
      expect(cloneTemplateOf(clones[i])).toBe(templates[i]);
      expect(isRuntimeClone(clones[i])).toBe(true);
      expect(cloneTemplateOf(templates[i])).toBeNull();
      expect(isRuntimeClone(templates[i])).toBe(false);
    }
    expect(JSON.stringify(clone.toJSON())).toBe(userDataBefore);
    // A further JSON-copying Object3D.clone() must neither inherit nor serialize the pairing.
    clone.clone().traverse((node) => expect(cloneTemplateOf(node)).toBeNull());
  });

  it('keeps the exact counterpart after attach to another parent and a rename', () => {
    const scene = new Scene();
    const template = named('Template');
    template.add(named('Carton'));
    const clone = template.clone();
    pairCloneWithTemplate(clone, template);
    const carton = clone.children[0];
    const gripper = named('Gripper'); gripper.position.set(2, 3, 4);
    scene.add(clone, gripper);
    gripper.attach(carton);
    carton.name = 'Renamed';
    expect(cloneTemplateOf(carton)).toBe(template.children[0]);
    expect(isRuntimeClone(carton)).toBe(true);
    expect(cloneTemplateOf(clone)).toBe(template);
  });

  it('reads own extras first and current template extras after stripping, without restoring identity', () => {
    const template = named('Template');
    setNodeId(template, 'template-id');
    template.userData.realvirtual.MU = { LoadSeatDepth: 10 };
    const clone = template.clone();
    pairCloneWithTemplate(clone, template);
    const ownExtras = clone.userData.realvirtual;
    expect(componentExtrasOf(clone)).toBe(ownExtras);
    expect(componentExtrasOf(template)).toBe(template.userData.realvirtual);
    stripRuntimeCloneExtras(clone);
    expect(identityIdOf(clone)).toBeNull();
    expect(identityIdOf(template)).toBe('template-id');
    expect(clone.userData.realvirtual).toBeUndefined();
    expect(componentExtrasOf(clone)).toBe(template.userData.realvirtual);
    template.userData.realvirtual = { MU: { LoadSeatDepth: 20 } };
    expect(componentExtrasOf(clone)).toBe(template.userData.realvirtual);
    clone.userData.realvirtual = {};
    expect(componentExtrasOf(clone)).toBe(clone.userData.realvirtual);
    expect(componentExtrasOf(named('Unpaired'))).toBeUndefined();
    delete clone.userData.realvirtual;
    delete template.userData.realvirtual;
    expect(componentExtrasOf(clone)).toBeUndefined();
  });

  it('pairs real Source spawns before removing ghost, overlay and preview subtrees', () => {
    const template = muNode('Pallet', PALLET);
    template.add(template.children[0].clone()); // Two meshes select the real clone path.
    const helpers = ['_isSourceGhost', '_isGhostOverlay', '_isSourcePreview'].map((key) => {
      const helper = named(key); helper.userData[key] = true;
      helper.add(named('HelperChild'));
      return helper;
    });
    const a = named('Same'); const b = named('Same');
    a.add(named('Leaf')); b.add(named('Leaf'));
    // A removed helper precedes each retained node; names cannot disambiguate them.
    template.add(helpers[0], a, helpers[1], b, helpers[2]);
    const source = sourceFor(template);
    expect(source.useInstancing).toBe(false);
    const mu = source.spawnMU() as RVMovingUnit;
    spawned.push(mu);
    expect(mu).toBeInstanceOf(RVMovingUnit);
    expect(mu.node.children).toHaveLength(4);
    expect(cloneTemplateOf(mu.node)).toBe(template);
    const retained = [template.children[0], template.children[1], a, b];
    mu.node.children.forEach((node, i) => expect(cloneTemplateOf(node)).toBe(retained[i]));
    expect(cloneTemplateOf(mu.node.children[2].children[0])).toBe(a.children[0]);
    expect(cloneTemplateOf(mu.node.children[3].children[0])).toBe(b.children[0]);
    expect(mu.node.userData.realvirtual).toBeUndefined();
    expect(componentExtrasOf(mu.node)).toBe(template.userData.realvirtual);
  });

  it('leaves Showcase previews and the separate Source ghost unpaired', () => {
    const template = muNode('Pallet', PALLET);
    template.add(template.children[0].clone());
    const source = sourceFor(template);
    source.showPreview();
    const ghost = source.node.children.find((n) => n.userData._isSourceGhost);
    const preview = source.node.children.find((n) => n.userData._isSourcePreview);
    expect(ghost).toBeDefined(); expect(preview).toBeDefined();
    for (const root of [ghost!, preview!]) root.traverse((node) => {
      expect(cloneTemplateOf(node)).toBeNull();
      expect(isRuntimeClone(node)).toBe(false);
      expect(componentExtrasOf(node)).toBeUndefined();
    });
  });

  it('pairs a promoted instance with its template without changing its engine id', () => {
    const template = muNode('Pallet', PALLET);
    const source = sourceFor(template);
    expect(source.useInstancing).toBe(true);
    // spawnMU() forces a DES clone; the signal-driven update uses the instance pool.
    source.spawnMode = 'OnSignal';
    source.AutomaticGeneration = false;
    source.GenerateMU = true;
    const inst = source.update(1 / 60) as InstancedMovingUnit;
    spawned.push(inst);
    expect(inst).toBeInstanceOf(InstancedMovingUnit);
    const clone = source.buildPromotedClone(inst)!;
    spawned.push(clone);
    expect(clone).toBeInstanceOf(RVMovingUnit);
    expect(clone.id).toBe(inst.id);
    expect(cloneTemplateOf(clone.node)).toBe(template);
    expect(cloneTemplateOf(clone.node.children[0])).toBe(template.children[0]);
    expect(clone.node.userData.realvirtual).toBeUndefined();
  });
});
