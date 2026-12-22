// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { DocumentNotMemberError } from '../hmi/scene/document-not-member-error';
import type { BundledRegistry } from './rv-bundled-registry';
import type { ProjectReadProvider } from './backends/project-backend';
import { relocatedBundledTarget, relocatedBundledTargetByPath } from './rv-relocated-documents';
import { resolveProjectBootResume, resolveResumeTarget, type ResumeInputs } from './rv-project-open';
import type { RvProject } from './rv-project-types';

interface DocumentOpener {
  openBundledProject(projectId: string): Promise<boolean>;
  openDocument(documentId: string): Promise<void>;
}

/** Qualified links and failures of existing rows must never search other projects. */
export async function openBundledDocumentFallback(opts: DocumentOpener & {
  error: unknown;
  search: string;
  documentId: string;
  currentProjectId: string | null;
  registry: Pick<BundledRegistry, 'ready' | 'list'>;
}): Promise<boolean> {
  const params = new URLSearchParams(opts.search);
  if (!(opts.error instanceof DocumentNotMemberError)
    || params.has('project') || params.has('projectUrl')) return false;
  await opts.registry.ready;
  const members = opts.registry.list().filter(m => m.projectId !== opts.currentProjectId);
  const hits = (await Promise.all(members.map(async member => {
    const manifest = await member.backend.readManifest();
    return manifest?.documents?.some(d => d.id === opts.documentId) ? member : null;
  }))).filter(m => m !== null);
  if (hits.length !== 1) return false;
  if (!await opts.openBundledProject(hits[0].projectId)) return false;
  await opts.openDocument(opts.documentId);
  return true;
}

export interface BundledModelEntry {
  filename: string;
  url: string;
  project?: string;
  projectId?: string;
  documentId?: string;
}

/** Keep owners on catalogue entries so a filename open uses the owning manifest. */
export async function bundledModelEntries(
  registry: Pick<BundledRegistry, 'ready' | 'others'>,
): Promise<BundledModelEntry[]> {
  await registry.ready;
  const groups = await Promise.all(registry.others().map(async member => {
    const manifest = await member.backend.readManifest();
    return (manifest?.documents ?? [])
      .filter(d => /\.glb$/i.test(d.path) && !/^\.?\/?library\//i.test(d.path))
      .map(d => ({
        filename: d.path.split('/').pop() ?? d.path,
        url: `${member.backend.baseUrl}${member.backend.basePath}${d.path.replace(/^\.?\//, '')}`,
        projectId: member.projectId,
        documentId: d.id,
      }));
  }));
  return groups.flat();
}

export class AmbiguousBundledModelError extends Error {
  constructor(readonly filename: string) {
    super(`Model "${filename}" belongs to more than one project. Specify its project and document id.`);
    this.name = 'AmbiguousBundledModelError';
  }
}

/** Basenames remain legacy input, but never choose between different owners. */
export function resolveBundledModelEntry(
  entries: readonly BundledModelEntry[], model: string,
): BundledModelEntry | null {
  const basename = model.split(/[?#]/)[0].split('/').pop()?.toLowerCase() ?? '';
  const hits = entries.filter(e => e.url === model || e.filename.toLowerCase() === basename);
  const owners = new Set(hits.filter(e => e.projectId).map(e => e.projectId));
  if (owners.size > 1) throw new AmbiguousBundledModelError(basename);
  return hits[0] ?? null;
}

/** Resolve old filename links and open foreign owners before their document. */
export async function openBundledModelLink(opts: DocumentOpener & {
  model: string;
  entries: readonly BundledModelEntry[];
  backend: ProjectReadProvider | null;
  currentProjectId: string | null;
  registry: Pick<BundledRegistry, 'demo' | 'ready'>;
}): Promise<{ entry: BundledModelEntry | null; opened: boolean }> {
  await opts.registry.ready;
  const filename = opts.model.split(/[?#]/)[0].split('/').pop() ?? '';
  const moved = await relocatedBundledTargetByPath(opts.backend, filename, opts.registry);
  const entry = moved
    ? opts.entries.find(e => e.projectId === moved.projectId && e.documentId === moved.documentId) ?? null
    : resolveBundledModelEntry(opts.entries, opts.model);
  if (moved || (entry?.projectId && entry.documentId && entry.projectId !== opts.currentProjectId)) {
    const projectId = moved?.projectId ?? entry!.projectId!;
    const documentId = moved?.documentId ?? entry!.documentId!;
    if (!await opts.openBundledProject(projectId)) throw new Error('The model project could not be opened.');
    await opts.openDocument(documentId);
    return { entry, opened: true };
  }
  return { entry, opened: false };
}

/** A moved resume point belongs to its new project, beyond the demo's start policy. */
export async function resolveBundledResumeTarget(
  inputs: ResumeInputs, backend: ProjectReadProvider | null,
  registry: Pick<BundledRegistry, 'demo' | 'ready'>,
  project?: RvProject | null,
) {
  if (project && !inputs.modeLocked) {
    return { target: resolveProjectBootResume(project, inputs), relocated: null };
  }
  const relocated = !inputs.modeLocked && inputs.remembered
    ? await relocatedBundledTarget(backend, inputs.remembered.asset, registry) : null;
  const target = resolveResumeTarget({ ...inputs, demoProject: inputs.demoProject && !relocated });
  return { target, relocated: target.source === 'remembered' ? relocated : null };
}
