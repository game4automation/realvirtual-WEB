// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import type { Object3D } from 'three';
import type { EditorImportCadOptions } from '../import/rv-editor-import-options';
import type { CADLinkExtras, ImportCadOp, assetOpHeader } from './rv-asset-ops';
import { childPath, uniqueChildName } from './rv-asset-node-naming';
import { assertSocketImportRoot } from './rv-socket-leaf-guard';

/** Plan inside applyPlanned, so preceding imports have attached before claiming a name. */
export function planCadImport(
  header: ReturnType<typeof assetOpHeader>, assetRoot: Object3D | null, root: Object3D,
  cadlink: CADLinkExtras, fileName: string, opts?: EditorImportCadOptions,
): { op: ImportCadOp; result: string } {
  assertSocketImportRoot(assetRoot);
  const rootName = uniqueChildName(assetRoot, opts?.name ?? (fileName.replace(/\.[^.]+$/, '') || 'CAD'));
  const rootPath = assetRoot ? childPath(assetRoot, rootName) : rootName;
  return { result: rootPath, op: {
    ...header,
    kind: 'importCad',
    rootPath,
    cadlink: { ...cadlink },
    ...(opts?.origin ? { origin: structuredClone(opts.origin) } : {}),
    transform: {
      position: root.position.toArray() as [number, number, number],
      quaternion: root.quaternion.toArray() as [number, number, number, number],
      scale: root.scale.toArray() as [number, number, number],
    },
    // A CADLink re-import supplies the matched ids; the executor completes the map.
    ...(opts?.idMap ? { idMap: { ...opts.idMap } } : {}),
  } };
}
