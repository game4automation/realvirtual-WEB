// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { DEMO_PROJECT_ID } from './backends/bundled-backend';
import type { ProjectReadProvider } from './backends/project-backend';
import type { BundledRegistry } from './rv-bundled-registry';
import type { RvProject } from './rv-project-types';

export interface RelocatedDocumentTarget { projectId: string; documentId: string }

/** The old file name of a moved document, for legacy ?model= links (never derived from a name). */
export function relocatedTargetByPath(
  manifest: RvProject | null, filename: string,
): RelocatedDocumentTarget | null {
  const wanted = filename.toLowerCase();
  const entries = Array.isArray(manifest?.relocated) ? manifest!.relocated as Array<Record<string, unknown>> : [];
  const hits = entries.filter(e => !!e && typeof e.path === 'string' && e.path.toLowerCase() === wanted
    && typeof e.documentId === 'string' && typeof e.projectId === 'string' && e.projectId.trim() !== '');
  if (hits.length !== 1) return null;
  const documentId = hits[0].documentId as string;
  return manifest!.documents?.some(d => d.id === documentId) ? null : { projectId: hits[0].projectId as string, documentId };
}

/** An owned row always wins, including while a delivery stages a move. */
export function relocatedTarget(
  manifest: RvProject | null, documentId: string,
): RelocatedDocumentTarget | null {
  if (!manifest || manifest.documents?.some(d => d.id === documentId)) return null;
  const entries = Array.isArray(manifest.relocated) ? manifest.relocated : [];
  const hits = entries.filter((entry): entry is RelocatedDocumentTarget =>
    !!entry && typeof entry === 'object'
    && entry.documentId === documentId
    && typeof entry.projectId === 'string' && entry.projectId.trim() !== '');
  return hits.length === 1 ? { projectId: hits[0].projectId, documentId } : null;
}

/** Remote backends share the bundled kind; identity limits moves to THIS demo. */
export async function relocatedBundledTarget(
  backend: ProjectReadProvider | null, documentId: string,
  registry: Pick<BundledRegistry, 'demo' | 'ready'>,
): Promise<RelocatedDocumentTarget | null> {
  if (backend?.kind !== 'bundled' || backend !== registry.demo().backend) return null;
  const manifest = await backend.readManifest();
  if (manifest?.id !== DEMO_PROJECT_ID) return null;
  const target = relocatedTarget(manifest, documentId);
  if (target) await registry.ready;
  return target;
}

/** {@link relocatedBundledTarget}, keyed by the legacy file name. */
export async function relocatedBundledTargetByPath(
  backend: ProjectReadProvider | null, filename: string,
  registry: Pick<BundledRegistry, 'demo' | 'ready'>,
): Promise<RelocatedDocumentTarget | null> {
  if (backend?.kind !== 'bundled' || backend !== registry.demo().backend) return null;
  const manifest = await backend.readManifest();
  if (manifest?.id !== DEMO_PROJECT_ID) return null;
  const target = relocatedTargetByPath(manifest, filename);
  if (target) await registry.ready;
  return target;
}
