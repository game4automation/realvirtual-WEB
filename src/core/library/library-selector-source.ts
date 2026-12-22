// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import type { Object3D } from 'three';
import { getAssetReference } from '../engine/rv-asset-reference';
import { getSchemaDefaults } from '../engine/rv-component-registry';
import { REALVIRTUAL_HOSTED_LIBRARY_HINT, REALVIRTUAL_HOSTED_LIBRARY_PROJECT_REF } from '../project/rv-project-types';
import { LIBRARY_PROJECTS_PROVIDER_ID } from './library-origin';
import { ensureLibrarySource, getLibrarySource, librarySourceDemandEpoch, whenLibrarySourceSettled } from './library-source-registry';
import { libraryBackendOf } from './library-save-target';
import { resolveThumbnailUrl } from './resolve-document-thumbnail';

export const LIBRARY_SELECTOR_SOURCE = REALVIRTUAL_HOSTED_LIBRARY_HINT;
export const LIBRARY_SELECTOR_SOURCE_ID = REALVIRTUAL_HOSTED_LIBRARY_PROJECT_REF;
export const LIBRARY_SELECTOR_PROVIDER = LIBRARY_PROJECTS_PROVIDER_ID;
export interface LibrarySelectorConfig { Source: string; Collection: string; Search: string }
export interface PartOption { id: string; name: string; thumbnailUrl?: string; selected: boolean }
export interface LibrarySelectorOptions {
  state: 'ready' | 'unavailable' | 'unsupported' | 'superseded';
  collections: string[];
  options: PartOption[];
}

export function librarySelectorConfig(node: Object3D): LibrarySelectorConfig | null {
  const value = node.userData.realvirtual?.LibrarySelector;
  if (!value || typeof value !== 'object') return null;
  return { ...getSchemaDefaults('LibrarySelector'), ...value } as LibrarySelectorConfig;
}

/** Validates input without normalizing or rewriting a stored URL. */
export function librarySelectorSourceRefusal(value: string): string | null {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && url.pathname.endsWith('/project.json') && !url.search && !url.hash
      && !url.username && !url.password ? null : 'Enter an HTTPS URL ending in /project.json.';
  } catch { return 'Enter an HTTPS URL ending in /project.json.'; }
}

/** Uses the existing plan-2535 provider and demand lifecycle. Never reads a second catalog or writes a manifest. */
export async function librarySelectorOptions(node: Object3D, config: LibrarySelectorConfig): Promise<LibrarySelectorOptions> {
  const empty = (state: LibrarySelectorOptions['state']): LibrarySelectorOptions => ({ state, collections: [], options: [] });
  if (config.Source !== LIBRARY_SELECTOR_SOURCE) return empty('unsupported');
  const source = () => getLibrarySource(LIBRARY_SELECTOR_PROVIDER, LIBRARY_SELECTOR_SOURCE_ID);
  const offered = source();
  if (!offered || offered.hidden || (offered.hint && offered.hint !== config.Source)) return empty('unavailable');
  const epoch = librarySourceDemandEpoch(LIBRARY_SELECTOR_PROVIDER, LIBRARY_SELECTOR_SOURCE_ID);
  ensureLibrarySource(LIBRARY_SELECTOR_PROVIDER, LIBRARY_SELECTOR_SOURCE_ID, 'browse');
  await whenLibrarySourceSettled(LIBRARY_SELECTOR_PROVIDER, LIBRARY_SELECTOR_SOURCE_ID);
  if (epoch !== librarySourceDemandEpoch(LIBRARY_SELECTOR_PROVIDER, LIBRARY_SELECTOR_SOURCE_ID)) return empty('superseded');
  const ready = source();
  // A user's plan-2535 switch can hide an already loaded source during this wait.
  if (!ready?.loaded || ready.hidden) return empty('unavailable');
  const entries = ready.listEntries();
  const search = config.Search.trim().toLocaleLowerCase();
  const filtered = entries.filter(entry => (!config.Collection || entry.collections?.includes(config.Collection))
    && (!search || [entry.name, ...(entry.tags ?? [])].some(text => text.toLocaleLowerCase().includes(search))));
  const options = await Promise.all(filtered.map(async entry => {
    // Hosted manifests carry thumbnail pointers, just like the existing library cards.
    // The shared resolver owns path validation. v1's canonical hosted backend returns HTTP URLs;
    // a transient blob from an unexpected backend is released, never returned as a durable query result.
    const picture = entry.thumbnailUrl ? null : await resolveThumbnailUrl(libraryBackendOf(entry), entry.thumbnailPointer);
    const thumbnailUrl = entry.thumbnailUrl || (picture && !picture.url.startsWith('blob:') ? picture.url : undefined);
    picture?.release?.();
    return { id: entry.documentId ?? entry.id, name: entry.name, thumbnailUrl };
  }));
  if (source() !== ready || epoch !== librarySourceDemandEpoch(LIBRARY_SELECTOR_PROVIDER, LIBRARY_SELECTOR_SOURCE_ID)) return empty('superseded');
  if (ready.hidden) return empty('unavailable');
  // Read the relation once after asynchronous previews, so a concurrent edit cannot mix selections.
  const ref = getAssetReference(node);
  return {
    state: 'ready', collections: [...new Set(entries.flatMap(entry => entry.collections ?? []))].sort(),
    options: options.map(option => ({ ...option, selected: ref?.assetId === option.id
      && ref.providerId === LIBRARY_SELECTOR_PROVIDER && ref.sourceId === LIBRARY_SELECTOR_SOURCE_ID })),
  };
}
