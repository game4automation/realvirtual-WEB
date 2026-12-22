// SPDX-License-Identifier: AGPL-3.0-only

import { parseGlbChunks } from '../persistence/rv-glb-chunks';
import { mayBeEmptyDocument } from './rv-document-empty-limit';

/** Only the GLB JSON is inspected; malformed input never suggests the editor. */
export function emptyDocumentBytes(bytes: ArrayBuffer | Uint8Array): boolean {
  try {
    const { json } = parseGlbChunks(bytes);
    if ((json.asset as { version?: unknown } | undefined)?.version !== '2.0') return false;
    const nodes = json.nodes;
    if (nodes === undefined) return true;
    if (!Array.isArray(nodes)) return false;
    return nodes.every(node => {
      if (!node || typeof node !== 'object' || node.mesh !== undefined) return false;
      // Same assetId / legacy path test as getAssetReference, on JSON extras
      // rather than a loaded scene object. Component-only nodes draw nothing.
      const ref = node.extras?.realvirtual?.AssetReference;
      return !(ref && ((typeof ref.assetId === 'string' && ref.assetId)
        || (typeof ref.path === 'string' && ref.path)));
    });
  } catch {
    return false;
  }
}

/** Size first, then draft presence, then the bytes. Every failure is conservative. */
export async function isEmptyDocument(input: {
  sizeBytes?: number;
  hasDraft(): boolean | Promise<boolean>;
  readBytes(): Promise<ArrayBuffer | Uint8Array | null>;
}): Promise<boolean> {
  if (!mayBeEmptyDocument(input.sizeBytes)) return false;
  try {
    if (await input.hasDraft()) return false;
    const bytes = await input.readBytes();
    return bytes !== null && mayBeEmptyDocument(bytes.byteLength) && emptyDocumentBytes(bytes);
  } catch {
    return false;
  }
}
