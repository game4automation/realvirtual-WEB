// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import type { Object3D } from 'three';
import type { NodeIdMap } from '../engine/rv-subtree-instantiate';
import type { ByteOrigin } from '../engine/rv-script-trust';
import type { CadImportOrigin } from '../editor/rv-asset-ops';

/** Options of AssetDocument.importCad, independent of execution consent. */
export interface EditorImportCadOptions {
  name?: string;
  root?: Object3D;
  idMap?: NodeIdMap;
  /** Provenance for byte-reading adapters; never authorizes component code. */
  byteOrigin?: ByteOrigin;
  /** Persisted in the import op and passed to the source provider on a cache miss. */
  origin?: CadImportOrigin;
  /** Session-only cancellation/current-document check, called immediately before attach. */
  beforeAttach?: () => void;
}
