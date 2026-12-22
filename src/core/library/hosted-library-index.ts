// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { LibraryProjectCandidate } from './library-project-candidates';

export const HOSTED_LIBRARY_BASE_URL = 'https://library.realvirtual.io/';
export const HOSTED_INDEX_TIMEOUT_MS = 10_000;

export interface HostedLibraryIndexEntry {
  slug: string;
  projectId: string;
  name: string;
  description?: string;
  thumbnail?: string;
  default?: boolean;
  hidden?: boolean;
  updatedAt: string;
  documents: unknown[];
}

export interface HostedLibraryIndex {
  schemaVersion: 1;
  updatedAt: string;
  libraries: HostedLibraryIndexEntry[];
}

export interface HostedLibraryIndexDeps {
  fetchImpl?: typeof fetch;
  baseUrl?: string;
  timeoutMs?: number;
}

function baseOf(deps: HostedLibraryIndexDeps): string {
  return (deps.baseUrl ?? HOSTED_LIBRARY_BASE_URL).replace(/\/+$/, '') + '/';
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isEntry(value: unknown): value is HostedLibraryIndexEntry {
  return isObject(value)
    && typeof value.slug === 'string' && /^[a-z0-9][a-z0-9-]{1,62}$/.test(value.slug)
    && typeof value.projectId === 'string' && value.projectId.trim().length > 0
    && typeof value.name === 'string' && value.name.trim().length > 0
    && typeof value.updatedAt === 'string' && value.updatedAt.length > 0
    && Array.isArray(value.documents)
    && ['description', 'thumbnail'].every((key) => value[key] === undefined || typeof value[key] === 'string')
    && ['default', 'hidden'].every((key) => value[key] === undefined || typeof value[key] === 'boolean');
}

/** Discovery only: an index row never replaces reading the project's manifest. Never throws. */
export async function fetchHostedLibraryIndex(deps: HostedLibraryIndexDeps = {}): Promise<HostedLibraryIndex | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const controller = new AbortController();
    const read = async (): Promise<HostedLibraryIndex | null> => {
      const response = await (deps.fetchImpl ?? fetch)(`${baseOf(deps)}index.json`, { signal: controller.signal });
      if (!response.ok) return null;
      const value: unknown = await response.json();
      if (!isObject(value) || value.schemaVersion !== 1
        || typeof value.updatedAt !== 'string' || !value.updatedAt || !Array.isArray(value.libraries)) return null;
      return {
        schemaVersion: 1,
        updatedAt: value.updatedAt,
        libraries: value.libraries.filter(isEntry).filter((entry) => !entry.hidden),
      };
    };
    // The race also bounds JSON parsing and fetch doubles that ignore abort.
    return await Promise.race([
      read(),
      new Promise<null>((resolve) => {
        timer = setTimeout(() => {
          resolve(null);
          controller.abort();
        }, deps.timeoutMs ?? HOSTED_INDEX_TIMEOUT_MS);
      }),
    ]);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export async function listHostedLibraryCandidates(deps: HostedLibraryIndexDeps = {}): Promise<LibraryProjectCandidate[]> {
  const index = await fetchHostedLibraryIndex(deps);
  if (!index) return [];
  return index.libraries.map((entry) => ({
    id: entry.projectId,
    name: entry.name,
    location: 'hosted',
    hint: `${baseOf(deps)}${entry.slug}/project.json`,
  }));
}
