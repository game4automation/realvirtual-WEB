// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/** Web-only document metadata. Category ids are stored in documents and must stay stable
 * for validation. The schema enum and the welcome gallery each have their own order. */
export const SHOWCASE_CATEGORIES = [
  // Id kept stable (stored in documents); only the label follows the product wording (Thomas 11.12.2026).
  { id: '3d-hmi-maintenance', label: 'Machine information system & 3D HMI' },
  { id: 'simulation-physics', label: 'Simulation & physics' },
  { id: 'virtual-commissioning', label: 'Virtual commissioning (PLC)' },
  { id: 'robotics', label: 'Robotics' },
  { id: 'layout-planning', label: 'Layout planning' },
  { id: 'discrete-event-simulation', label: 'Discrete event simulation' },
  { id: 'packaging-material-flow', label: 'Packaging & material flow' },
  { id: 'process-industry', label: 'Process industry' },
  { id: 'cad-import-engineering', label: 'CAD import & engineering' },
] as const;
type CategoryId = typeof SHOWCASE_CATEGORIES[number]['id'];

/** Welcome gallery order (Thomas 17.12.2026): machine information system, virtual commissioning (with the
 * Packaging Line), layout planning and DES as one area, robotics, and Simulation & physics at the very bottom. */
export const SHOWCASE_GALLERY_AREAS = [
  { id: '3d-hmi-maintenance', label: 'Machine information system & 3D HMI', categories: ['3d-hmi-maintenance'] },
  { id: 'virtual-commissioning', label: 'Virtual commissioning (PLC)', categories: ['virtual-commissioning'] },
  { id: 'layout-planning-des', label: 'Layout planning & discrete event simulation',
    categories: ['layout-planning', 'discrete-event-simulation'] },
  { id: 'robotics', label: 'Robotics', categories: ['robotics'] },
  // Kept so documents that still carry these ids get a card. The demo has none, and empty areas are hidden.
  { id: 'packaging-material-flow', label: 'Packaging & material flow', categories: ['packaging-material-flow'] },
  { id: 'process-industry', label: 'Process industry', categories: ['process-industry'] },
  { id: 'cad-import-engineering', label: 'CAD import & engineering', categories: ['cad-import-engineering'] },
  { id: 'simulation-physics', label: 'Simulation & physics', categories: ['simulation-physics'] },
] as const satisfies readonly { id: string; label: string; categories: readonly CategoryId[] }[];

export interface Showcase {
  Category: '' | CategoryId;
  Order: number;
  Featured: boolean;
  TryThis: string[];
  /** Only present when true, so the cached rows of every other document stay unchanged
   * (contract-files-models rule 8 amendment 2026-12-20). */
  HideDemoNotice?: true;
}
export function normalizeShowcase(raw: unknown): Showcase | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const v = raw as Record<string, unknown>;
  if (v.HideDemoNotice !== undefined && typeof v.HideDemoNotice !== 'boolean') return null;
  if (v.Category !== undefined && v.Category !== '' && !SHOWCASE_CATEGORIES.some(c => c.id === v.Category)) return null;
  if (v.Order !== undefined && (typeof v.Order !== 'number' || !Number.isInteger(v.Order) || v.Order < 0 || v.Order > 9999)) return null;
  if (v.Featured !== undefined && typeof v.Featured !== 'boolean') return null;
  const texts = v.TryThis ?? [];
  if (!Array.isArray(texts) || texts.length > 3 || texts.some(t => typeof t !== 'string' || !t.trim() || t.trim().length > 120)) return null;
  return { Category: (v.Category ?? '') as Showcase['Category'], Order: (v.Order ?? 100) as number,
    Featured: (v.Featured ?? false) as boolean, TryThis: texts.map(t => t.trim()),
    ...(v.HideDemoNotice === true ? { HideDemoNotice: true as const } : {}) };
}
/** Read a whole block from the default scene's realvirtual extras. */
export function parseShowcase(extras: unknown): Showcase | null {
  return normalizeShowcase((extras as Record<string, unknown> | null)?.Showcase);
}
export function showcaseCacheEquals(a: Showcase | null | undefined, b: Showcase | null | undefined): boolean {
  return JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
}

import type { SceneExtrasOfFile } from './rv-project-documents';

export async function sceneExtrasOfGltfJson(json: unknown): Promise<SceneExtrasOfFile> {
  const { parseClassification } = await import('./rv-document-classification');
  const { parseDocumentInfo } = await import('./rv-document-info');
  if (!json || typeof json !== 'object') return { classification: null, documentInfo: null, showcase: null };
  const doc = json as { scene?: unknown; scenes?: unknown };
  const scenes = Array.isArray(doc.scenes) ? doc.scenes : [];
  const index = typeof doc.scene === 'number' ? doc.scene : 0;
  const scene = scenes[index] as { extras?: unknown } | undefined;
  const extras = scene?.extras as { realvirtual?: unknown } | undefined;
  return {
    classification: parseClassification(extras?.realvirtual),
    documentInfo: parseDocumentInfo(extras?.realvirtual),
    showcase: parseShowcase(extras?.realvirtual),
  };
}

export async function sceneExtrasOfGlbBlob(blob: Blob): Promise<SceneExtrasOfFile | null> {
  try {
    const head = new DataView(await blob.slice(0, 20).arrayBuffer());
    if (head.byteLength < 20) return null;
    if (head.getUint32(0, true) !== 0x46546c67) return null;      // 'glTF'
    const jsonLength = head.getUint32(12, true);
    if (head.getUint32(16, true) !== 0x4e4f534a) return null;      // 'JSON'
    if (jsonLength <= 0 || jsonLength > 64 * 1024 * 1024) return null;
    const bytes = await blob.slice(20, 20 + jsonLength).arrayBuffer();
    return sceneExtrasOfGltfJson(JSON.parse(new TextDecoder().decode(bytes)));
  } catch {
    return null;
  }
}

import type { RvDocumentEntry } from './rv-project-types';
import type { ClassificationScanResult, DocumentStat } from './rv-project-documents';
export async function reconcileSceneExtrasCache(
  documents: readonly RvDocumentEntry[],
  seams: {
    stats: readonly DocumentStat[];
    readExtras: (path: string) => Promise<SceneExtrasOfFile | null>;
  },
): Promise<ClassificationScanResult> {
  const { classificationEquals } = await import('./rv-document-classification');
  const { documentInfoCacheEquals } = await import('./rv-document-info');
  const { keepDroppedDocumentInfo, preserveLongerDocumentInfo } = await import('./rv-document-info-kept');
  const { EXTRAS_SCAN_GENERATION } = await import('./rv-project-documents');
  const statByPath = new Map<string, DocumentStat>();
  for (const s of seams.stats) if (s && typeof s.path === 'string') statByPath.set(s.path, s);

  const out: RvDocumentEntry[] = [];
  const read: string[] = [];
  const changed: string[] = [];

  for (const doc of documents) {
    const stat = statByPath.get(doc.path);
    if (!stat) {
      // Not scannable (bundled/HTTP, or a file the backend cannot stat): the
      // manifest is authoritative there by definition.
      out.push(doc);
      continue;
    }
    const shaKnown = !!stat.sha256 && doc.sha256 === stat.sha256;
    const sizeKnown = typeof doc.sizeBytes === 'number' && doc.sizeBytes === stat.size;
    const mtimeKnown = typeof doc.mtimeMs === 'number' && stat.mtime !== undefined
      && Math.abs(doc.mtimeMs - stat.mtime) <= 1;
    if (doc.extrasScan === EXTRAS_SCAN_GENERATION && (shaKnown || (sizeKnown && mtimeKnown))) {
      out.push(doc);
      continue;
    }

    read.push(doc.path);
    const fromFile = await seams.readExtras(doc.path).catch(() => null);
    const classification = fromFile?.classification ?? null;
    const documentInfo = fromFile?.documentInfo ?? null;
    const next: RvDocumentEntry = { ...doc, sizeBytes: stat.size, extrasScan: EXTRAS_SCAN_GENERATION };
    if (stat.mtime !== undefined) next.mtimeMs = stat.mtime;
    if (stat.sha256 !== undefined) next.sha256 = stat.sha256;
    let differs = false;
    if (!classificationEquals(doc.classification, classification)) {
      if (classification) next.classification = classification;
      else delete next.classification;
      differs = true;
    }
    if (fromFile?.showcase) next.showcase = fromFile.showcase;
    else delete next.showcase;
    if (!showcaseCacheEquals(doc.showcase, next.showcase)) differs = true;
    // Rule 2: taken whole, whatever the comparison says.
    if (documentInfo) next.documentInfo = documentInfo;
    else delete next.documentInfo;
    keepDroppedDocumentInfo(doc, next);
    preserveLongerDocumentInfo(doc, next);
    if (!documentInfoCacheEquals(doc.documentInfo, documentInfo)) differs = true;
    if (differs) changed.push(doc.path);
    out.push(next);
  }

  return { documents: out, read, changed };
}
