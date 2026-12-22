// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * `document.exportBaked` prunes runtime helpers from its export clone — but a
 * baked chunk mesh (`_rvBakeChunk`) is the CONTENT of a baked export, not a
 * helper. Through the document save's `pruneRuntimeHelpers` every chunk was
 * dropped and the exported GLB held only axis / group nodes (0 meshes).
 */

import { describe, it, expect } from 'vitest';
import { BoxGeometry, Group, Mesh, MeshBasicMaterial, type Object3D } from 'three';
import { pruneForBakedExport } from '../src/core/export/rv-baked-glb-export-command';
import { isRuntimeHelperNode } from '../src/core/editor/rv-runtime-helper-node';

function mesh(name: string, userData: Record<string, unknown> = {}): Mesh {
  const m = new Mesh(new BoxGeometry(1, 1, 1), new MeshBasicMaterial());
  m.name = name;
  Object.assign(m.userData, userData);
  return m;
}

function names(root: Object3D): string[] {
  const out: string[] = [];
  root.traverse((n) => out.push(n.name));
  return out;
}

describe('pruneForBakedExport', () => {
  it('keeps the baked chunk meshes (static chunk and mover chunks under axis nodes)', () => {
    const root = new Group(); root.name = 'Model';
    root.add(mesh('static', { _rvBakeChunk: true }));
    const axis = new Group(); axis.name = 'Robot_A1';
    axis.add(mesh('mover:Robot_A1|grp:Robot_A1', { _rvBakeChunk: { key: 'grp:Robot_A1' } }));
    root.add(axis);

    // precondition: the save's helper predicate DOES treat a chunk as a helper
    expect(isRuntimeHelperNode(root.children[0])).toBe(true);

    pruneForBakedExport(root, isRuntimeHelperNode);

    expect(names(root)).toEqual(['Model', 'static', 'Robot_A1', 'mover:Robot_A1|grp:Robot_A1']);
    let meshes = 0; root.traverse((n) => { if ((n as Mesh).isMesh) meshes++; });
    expect(meshes).toBe(2);
  });

  it('still drops real runtime helpers with their subtree', () => {
    const root = new Group(); root.name = 'Model';
    root.add(mesh('static', { _rvBakeChunk: true }));
    const gizmo = new Group(); gizmo.name = 'gizmo'; gizmo.userData._rvGizmo = true;
    gizmo.add(mesh('gizmo-handle'));
    root.add(gizmo);
    root.add(mesh('mu', { _muSelectable: true }));

    pruneForBakedExport(root, isRuntimeHelperNode);

    expect(names(root)).toEqual(['Model', 'static']);
  });

  it('never removes the export root itself', () => {
    const root = new Group(); root.name = 'Model'; root.userData._rvGizmo = true;
    root.add(mesh('static', { _rvBakeChunk: true }));
    pruneForBakedExport(root, isRuntimeHelperNode);
    expect(names(root)).toEqual(['Model', 'static']);
  });
});
