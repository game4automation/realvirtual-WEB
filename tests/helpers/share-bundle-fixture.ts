// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2810 P1 — synthetic share-package world (no customer geometry, built in
 * memory, far below 2 MB; files-models 9):
 *
 *   project  doc_robot   robot with a declared socket `Flange` (nid-flange), Grip, a PLC signal
 *   project  doc_tool    a tool
 *   libA     lib_robot   a library robot with the same socket
 *   libA     lib_tool    a library tool
 *   libA/libB doc_shared byte-equal documents of two libraries (two logical documents, one file)
 *   station              6 robots (R1 with doc_tool in its socket, R6 switched off), the library
 *                        robot with an UNQUALIFIED `lib_tool` in its socket (resolves in the socket
 *                        owner's library today, plan-2813), both shared docs, a PLC program
 *
 * The author world registers a `project` source and `library-projects` sources;
 * in receiver mode every access throws and is counted.
 */
import { vi } from 'vitest';
import { BoxGeometry, Mesh, MeshStandardMaterial, Object3D, type Group } from 'three';
import { objectToGlb } from '../../src/core/import/rv-import-object';
import { setAssetReference, setPlacementMeta } from '../../src/core/engine/rv-asset-reference';
import { setNodeId } from '../../src/core/engine/rv-node-id';
import { registerLibrarySourceProvider, type LibrarySource } from '../../src/core/library/library-source-registry';
import type { LibraryCatalogEntry } from '../../src/core/library/library-types';
import { group, withComponent } from '../fixtures/bake-fixture';

export const ROBOT = 'doc_robot';
export const TOOL = 'doc_tool';
export const LIB_ROBOT = 'lib_robot';
export const LIB_TOOL = 'lib_tool';
export const SHARED = 'doc_shared';
export const LIB = (sourceId: string) => ({ providerId: 'library-projects', sourceId });
export const LICENSE = { id: 'realvirtual-library-1.0', name: 'realvirtual Library License 1.0' };

function box(name: string, color = 0x777777): Mesh {
  const m = new Mesh(new BoxGeometry(0.2, 0.2, 0.2), new MeshStandardMaterial({ color }));
  m.name = name;
  return m;
}

export function refNode(name: string, id: string, ref: { assetId: string; providerId?: string; sourceId?: string; path?: string; enabled?: boolean },
  pos: [number, number, number], overrides?: Record<string, unknown>): Object3D {
  const node = new Object3D();
  node.name = name;
  node.position.set(...pos);
  setNodeId(node, id);
  setAssetReference(node, ref);
  setPlacementMeta(node, {});
  if (overrides) node.userData.realvirtual.AssetOverrides = { byAddress: overrides };
  return node;
}

export function robotTree(name: string, script?: string): Group {
  const root = group(name);
  if (script) {
    // plan-2810 post-impl B07: a placed document with its own WebComponent (package code consent).
    const lamp = withComponent(group('Lamp'), 'WebComponent', { Active: true, ApiVersion: 1, Language: 'js', TypeId: 'PkgLamp', Code: script });
    setNodeId(lamp, 'nid-lamp');
    root.add(lamp);
  }
  root.add(box(`${name}Body`));
  const flange = withComponent(group('Flange'), 'AssetSocket', { Accepts: ['robotflange'] });
  setNodeId(flange, 'nid-flange');
  root.add(flange);
  const grip = withComponent(group('Grip'), 'Grip', { DirectlyGrip: true });
  setNodeId(grip, 'nid-grip');
  root.add(grip);
  const sig = withComponent(group('Greifer'), 'PLCOutputBool', { Name: 'Greifer', Status: { Value: false } });
  setNodeId(sig, 'nid-greifer');
  root.add(sig);
  return root;
}

export function leafTree(name: string): Group {
  const root = group(name);
  root.add(box(`${name}Body`, 0x99cc33));
  return root;
}

export function stationTree(mainScript?: string): Group {
  const root = group('Station');
  if (mainScript) {
    // plan-2810 post-impl A4: a WebComponent in the MAIN document (share-main consent).
    const monitor = withComponent(group('Monitor'), 'WebComponent', { Active: true, ApiVersion: 1, Language: 'js', TypeId: 'PkgMain', Code: mainScript });
    setNodeId(monitor, 'nid-monitor');
    root.add(monitor);
  }
  for (let i = 1; i <= 6; i++) {
    const overrides: Record<string, unknown> = { '#nid-grip': { Grip: { DirectlyGrip: i % 2 === 0 } } };
    if (i === 1) overrides['#nid-flange'] = { AssetReference: { assetId: TOOL } };
    root.add(refNode(`R${i}`, `nid-r${i}`, { assetId: ROBOT, ...(i === 6 ? { enabled: false } : {}) }, [i * 2, 0, 0], overrides));
  }
  // The plan-2813 case: an UNQUALIFIED tool of the socket owner's library, stored in the station.
  root.add(refNode('R7', 'nid-r7', { assetId: LIB_ROBOT, ...LIB('libA') }, [0, 0, 4],
    { '#nid-flange': { AssetReference: { assetId: LIB_TOOL } } }));
  root.add(refNode('SharedA', 'nid-shared-a', { assetId: SHARED, ...LIB('libA') }, [0, 0, 8]));
  root.add(refNode('SharedB', 'nid-shared-b', { assetId: SHARED, ...LIB('libB') }, [2, 0, 8]));
  const plc = withComponent(group('Montage'), 'PLCProgram', { Name: 'Montage', Language: 'ST', Source: '' });
  setNodeId(plc, 'nid-montage');
  root.add(plc);
  return root;
}

export interface ShareWorld { files: Map<string, ArrayBuffer>; projectIds: string[]; libs: Record<string, string[]>; station: ArrayBuffer }

export async function buildShareWorld(opts: { script?: string; mainScript?: string } = {}): Promise<ShareWorld> {
  const shared = await objectToGlb(leafTree('Shared'));
  return {
    files: new Map<string, ArrayBuffer>([
      [ROBOT, await objectToGlb(robotTree('Agilus', opts.script))],
      [TOOL, await objectToGlb(leafTree('EGH'))],
      ['libA/' + LIB_ROBOT, await objectToGlb(robotTree('LibRobot'))],
      ['libA/' + LIB_TOOL, await objectToGlb(leafTree('LibTool'))],
      ['libA/' + SHARED, shared],
      ['libB/' + SHARED, shared.slice(0)],
    ]),
    projectIds: [ROBOT, TOOL],
    libs: { libA: [LIB_ROBOT, LIB_TOOL, SHARED], libB: [SHARED] },
    station: await objectToGlb(stationTree(opts.mainScript)),
  };
}

export const access = { fetch: [] as string[], library: [] as string[] };

/** Register `project` + `library-projects`; `receiver` = every call throws and is counted. Returns the cleanups. */
export function registerShareWorld(w: ShareWorld, receiver: boolean, opts: { license?: boolean } = {}): Array<() => void> {
  const cleanups: Array<() => void> = [];
  const make = (id: string, kind: LibrarySource['kind'], ids: string[]): LibrarySource => {
    const deny = (what: string): never => { access.library.push(`${id}:${what}`); throw new Error('library access in receiver'); };
    const entryOf = (asset: string): LibraryCatalogEntry | null => {
      if (receiver) deny(`getEntry:${asset}`);
      if (!ids.includes(asset)) return null;
      return { id: asset, name: asset, category: 'custom', ...(kind !== 'project' && opts.license !== false ? { license: LICENSE } : {}) } as LibraryCatalogEntry;
    };
    return {
      id, label: id, kind, writable: false, loaded: true,
      listEntries: () => (receiver ? deny('list') : ids.map(a => entryOf(a)!)),
      getEntry: entryOf,
      resolveAsset: async (asset) => {
        if (receiver) deny(`resolve:${asset}`);
        const bytes = w.files.get(kind === 'project' ? asset : `${id}/${asset}`)!;
        const url = URL.createObjectURL(new Blob([bytes], { type: 'model/gltf-binary' }));
        return { url, revokeUrl: () => URL.revokeObjectURL(url) };
      },
    };
  };
  const project = make('prj', 'project', w.projectIds);
  cleanups.push(registerLibrarySourceProvider({ id: 'project', listSources: () => [project], subscribe: () => () => {} }));
  const libs = Object.entries(w.libs).map(([id, ids]) => make(id, 'url', ids));
  cleanups.push(registerLibrarySourceProvider({ id: 'library-projects', listSources: () => libs, subscribe: () => () => {} }));
  if (receiver) {
    const real = globalThis.fetch.bind(globalThis);
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      // Blob urls are the author's own transports; anything else is a network access.
      if (url.startsWith('blob:') && !receiver) return real(input, init);
      access.fetch.push(url);
      throw new Error(`fetch in receiver: ${url}`);
    });
    cleanups.push(() => vi.unstubAllGlobals());
  }
  return cleanups;
}
