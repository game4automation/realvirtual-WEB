// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * session-glb-kind — "is this GLB a realvirtual document?" (plan-2852 P1b B, D27).
 *
 * A GLB written by realvirtual carries an `idVersion` / `NodeId` stamp in its scene extras (node-identity).
 * Such a file is a document and may replace the one on screen (`session.loadGlb`); every other GLB is a part
 * (Add CAD). The check reads the header and the JSON chunk only — never the mesh data of a 100 MB file.
 * A leaf: no imports, so the drop handler can ask without pulling the session code into its chunk.
 */

export type GlbKind = 'realvirtual' | 'plain' | 'not-glb' | 'damaged';

/** Classify the glTF JSON of a GLB: stamped by realvirtual or plain. */
export function glbKindOfJson(json: unknown): 'realvirtual' | 'plain' {
  const root = json as { scene?: unknown; scenes?: Array<{ extras?: Record<string, unknown> }> } | null;
  const scene = root?.scenes?.[typeof root.scene === 'number' ? root.scene : 0];
  const stamp = scene?.extras?.realvirtual;
  const marked = stamp !== null && typeof stamp === 'object' && !Array.isArray(stamp)
    && ('idVersion' in (stamp as object) || 'NodeId' in (stamp as object));
  return marked ? 'realvirtual' : 'plain';
}

/** Header + JSON chunk of a GLB blob, classified without reading the binary chunk. */
export async function peekGlbKind(file: Blob): Promise<GlbKind> {
  try {
    const head = new DataView(await file.slice(0, 20).arrayBuffer());
    if (head.byteLength < 4 || head.getUint32(0, true) !== 0x46546c67) return 'not-glb'; // "glTF"
    if (head.byteLength < 20 || head.getUint32(16, true) !== 0x4e4f534a) return 'damaged'; // first chunk "JSON"
    const jsonLength = head.getUint32(12, true);
    if (jsonLength === 0 || 20 + jsonLength > file.size) return 'damaged';
    const text = await file.slice(20, 20 + jsonLength).text();
    return glbKindOfJson(JSON.parse(text.replace(/[\0 ]+$/, '')));
  } catch { return 'damaged'; }
}
