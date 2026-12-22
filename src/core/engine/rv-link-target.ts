// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

// Link resolution and ownership shared by the engine and React hosts.

import { openExternal } from './rv-external-url';

/** The slice of `ProjectBackend` this module needs. */
export interface LinkFileSource {
  readDocumentUrl(relPath: string): Promise<{ url: string; release(): void } | null>;
}

export type MetadataLinkTarget =
  | { kind: 'web'; href: string }
  /** `path`: the project-relative path — the document's stable identity (the object URL is per resolve). */
  | { kind: 'project'; url: string; isPdf: boolean; release(): void; path?: string }
  | { kind: 'doc'; href: string };

const handedOver = new WeakSet<MetadataLinkTarget>();

/** Ownership belongs to the target, never to the tooltip/component currently showing it. */
export function releaseResolvedLink(target: MetadataLinkTarget | null): void {
  if (target?.kind === 'project' && !handedOver.has(target)) target.release();
}

/** Synchronous new-tab opener for hosts without a PDF viewer. Ownership stays with the target. */
export function openPlainResolvedLink(target: MetadataLinkTarget): boolean {
  openExternal(target.kind === 'project' ? target.url : target.href);
  return false;
}

/** Transfer URL ownership only after the receiving host accepted the target. */
export function handOverResolvedLink(target: MetadataLinkTarget, open: () => void): boolean {
  if (!handedOver.has(target)) {
    open();
    handedOver.add(target);
  }
  return true;
}

/** Documentation site a relative, non-project link resolves against. */
export const DOC_BASE_URL = 'https://doc.realvirtual.io/';

export function isAbsoluteHttpUrl(url: string): boolean {
  return /^https?:\/\//i.test(url);
}

/** Normalise an authored relative path to what a backend expects. */
function normaliseRelPath(url: string): string {
  return url.trim().replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '');
}

export async function resolveMetadataLink(
  url: string,
  source: LinkFileSource | null | undefined,
): Promise<MetadataLinkTarget> {
  if (isAbsoluteHttpUrl(url)) return { kind: 'web', href: url };
  const relPath = normaliseRelPath(url);
  if (source && relPath) {
    let resolved: { url: string; release(): void } | null = null;
    try {
      resolved = await source.readDocumentUrl(relPath);
    } catch {
      resolved = null;
    }
    if (resolved) {
      return { kind: 'project', url: resolved.url, isPdf: /\.pdf$/i.test(relPath), release: resolved.release, path: relPath };
    }
  }
  return { kind: 'doc', href: `${DOC_BASE_URL}${url}` };
}
