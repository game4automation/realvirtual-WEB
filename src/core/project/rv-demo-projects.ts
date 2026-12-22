// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * The served list of bundled demo projects (plan-2331): `demo-projects.json`
 * beside the runtime, written by every `--demo` deploy. Reading and validating
 * only — what the entries become (one `BundledBackend` each) is the business of
 * `rv-bundled-registry.ts`.
 */

export interface DemoProjectEntry {
  code: string;
  name: string;
  /** Base-relative folder, always exactly `projects/<code>/`. */
  href: string;
  /** Base-relative preview below that folder. */
  thumbnail?: string;
}

const CODE = /^[a-z0-9][a-z0-9-]{1,62}$/;

function isThumbnailPath(value: unknown, code: string): value is string {
  if (typeof value !== 'string') return false;
  try {
    const path = decodeURIComponent(value);
    const prefix = `projects/${code}/`;
    return value.startsWith(prefix) && path.startsWith(prefix) && path.length > prefix.length
      && !/[\\?#\u0000-\u001f\u007f]/.test(path)
      && !path.split('/').some(part => part === '..' || part === '.');
  } catch {
    return false;
  }
}

/** A missing or malformed list is an empty catalogue, never a synthetic project. */
export async function loadDemoProjects(fetchImpl: typeof fetch, baseHref: string): Promise<DemoProjectEntry[]> {
  try {
    const response = await fetchImpl(new URL('demo-projects.json', baseHref), { cache: 'no-cache' });
    if (!response.ok) return [];
    const data = await response.json();
    if (data?.schemaVersion !== 1 || !Array.isArray(data.projects)) return [];
    const seen = new Set<string>();
    const entries: DemoProjectEntry[] = [];
    for (const entry of data.projects) {
      if (!entry || typeof entry.code !== 'string' || !CODE.test(entry.code)
        || entry.href !== `projects/${entry.code}/` || seen.has(entry.code)) continue;
      seen.add(entry.code);
      entries.push({
        code: entry.code,
        name: typeof entry.name === 'string' && entry.name.trim() ? entry.name : entry.code,
        href: entry.href,
        ...(isThumbnailPath(entry.thumbnail, entry.code) ? { thumbnail: entry.thumbnail } : {}),
      });
    }
    return entries;
  } catch {
    return [];
  }
}
