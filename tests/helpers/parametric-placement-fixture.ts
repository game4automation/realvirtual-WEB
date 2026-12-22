// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { BoxGeometry, Group, Mesh, MeshStandardMaterial } from 'three';
import type { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { ModelCache } from '../../src/core/engine/rv-model-cache';
import { RVUberMaterial } from '../../src/core/engine/rv-uber-material';
import { createPickBuildPort } from '../../src/core/engine/rv-pick-build-port';
import { setNodeId } from '../../src/core/engine/rv-node-id';
import { computeCodeHash } from '../../src/core/engine/rv-parametric-hash';
import { resolveFamilyInputs } from '../../src/core/engine/rv-parametric-family';
import type { ParametricRequest } from '../../src/core/engine/rv-parametric-component';

export const URL_KEY = 'blob:rv-test/parametric-placement.glb';
export const FAMILY_ID = 'fam-0001';
export const uber = new RVUberMaterial(false);

const RULES = `
function generate(v, parts) {
  var inst = [{ part: 'Profile', name: 'Profile', positionMm: [0, 0, 0],
    stretch: [{ axis: 'x', atMm: 50, byMm: v.L - 100 }] }];
  for (var k = 0; k < v.N; k++) inst.push({ part: 'Roll', name: 'Roll_' + k, positionMm: [k * 20, 0, 10] });
  return { instances: inst, nodes: [], messages: [] };
}`;
const PARAMS = [
  { Name: 'L', Type: 'number', Unit: 'mm', Min: 60, Max: 1000, Step: 10, Default: 100 },
  { Name: 'N', Type: 'int', Min: 0, Max: 20, Default: 2 },
];
let codeHash = '';
let bakedHash = '';

/** A fresh asset tree: Conveyor / Fam [ParametricComponent] / _Parts + _Generated (default). */
export function makeAsset(withHash = true): Group {
  const root = new Group();
  root.name = 'Conveyor';
  const fam = new Group();
  fam.name = 'Fam';
  const parts = new Group();
  parts.name = '_Parts';
  const mat = new MeshStandardMaterial({ name: 'steel' });
  const profile = new Group();
  profile.name = 'Profile';
  const pm = new Mesh(new BoxGeometry(100, 10, 10).translate(50, 0, 0), mat);
  pm.name = 'ProfileMesh';
  profile.add(pm);
  const roll = new Group();
  roll.name = 'Roll';
  const rm = new Mesh(new BoxGeometry(5, 5, 5), mat);
  rm.name = 'RollMesh';
  roll.add(rm);
  parts.add(profile, roll);
  const generated = new Group();
  generated.name = '_Generated';
  const gm = new Mesh(new BoxGeometry(100, 10, 10), mat);
  gm.name = 'DefaultBody';
  generated.add(gm);
  fam.add(parts, generated);
  fam.userData.realvirtual = {
    ParametricComponent: {
      ApiVersion: 1, Params: PARAMS, Values: { L: 100, N: 2 }, Code: RULES, CodeHash: codeHash,
      ...(withHash ? { BakedInputHash: bakedHash } : {}),
    },
  };
  setNodeId(fam, FAMILY_ID); // after the extras object — the NodeId lives inside it
  root.add(fam);
  return root;
}

export async function initFamily(): Promise<void> {
  codeHash = await computeCodeHash(RULES);
  bakedHash = (await resolveFamilyInputs(makeAsset(false).children[0])).inputHash;
}

export function makeCache(extra: Record<string, unknown> = {}, tree: () => Group = makeAsset): ModelCache {
  const loader = { loadAsync: async () => ({ scene: tree() }) } as unknown as GLTFLoader;
  return new ModelCache(loader, {
    uber: () => uber, pickPort: () => createPickBuildPort({ createWorker: () => null }), ...extra,
  });
}

export const req = (values: Record<string, unknown>): ParametricRequest[] => [{ familyNodeId: FAMILY_ID, values }];
