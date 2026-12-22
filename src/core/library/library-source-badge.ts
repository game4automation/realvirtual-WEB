// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { REALVIRTUAL_LIBRARY_PROJECT_REF, REALVIRTUAL_HOSTED_LIBRARY_PROJECT_REF } from '../project/rv-project-types';

export interface LibrarySourceFacts {
  id?: string;
  kind?: string;
  location?: string;
  hint?: string;
  providerId?: string;
}

export type LibrarySourceCategory = 'bundled' | 'hosted' | 'folder' | 'browser' | 'source';

/** Shared presentation and policy classification; no private provider imports. */
export function librarySourceCategory(source: LibrarySourceFacts): LibrarySourceCategory {
  if (source.providerId === 'simready' || source.id === 'simready-central' || source.location === 'source' || source.kind === 'source') return 'source';
  if (source.id === REALVIRTUAL_LIBRARY_PROJECT_REF || source.kind === 'bundled' || source.location === 'bundled' || source.location === 'builtin') return 'bundled';
  if (source.location === 'browser' || source.kind === 'browser') return 'browser';
  if (source.location === 'folder' || source.kind === 'local') return 'folder';
  if (source.id === REALVIRTUAL_HOSTED_LIBRARY_PROJECT_REF || source.location === 'hosted' || source.location === 'remote' || source.kind === 'hosted'
    || source.kind === 'url' || source.kind === 'cloud' || source.kind === 'github'
    || /^https?:\/\/library\.realvirtual\.io(?:\/|$)/i.test(source.hint ?? '')) return 'hosted';
  return 'folder';
}

export const LIBRARY_SOURCE_BADGES = {
  bundled: { word: 'Built-in', icon: 'Inventory2', tooltip: 'Ships with realvirtual and works offline.' },
  hosted: { word: 'Online · Beta', icon: 'Cloud', tooltip: 'Curated online library on library.realvirtual.io. Needs a network connection and grows over time. It is in beta.' },
  folder: { word: 'Folder', icon: 'Folder', tooltip: 'Library linked from a local folder.' },
  browser: { word: 'Browser', icon: 'Storage', tooltip: 'Library stored in this browser.' },
  source: { word: 'Source', icon: 'CloudDownload', tooltip: 'Raw NVIDIA SimReady assets. Placing imports them into your project.' },
} as const;

export function librarySourceBadge(source: LibrarySourceFacts) {
  return LIBRARY_SOURCE_BADGES[librarySourceCategory(source)];
}

/** Display only: stored manifest labels remain untouched. */
export function libraryDisplayLabel(source: LibrarySourceFacts, label: string): string {
  if (source.id === REALVIRTUAL_LIBRARY_PROJECT_REF) return 'realvirtual Library (built-in)';
  if (source.id === REALVIRTUAL_HOSTED_LIBRARY_PROJECT_REF) return 'realvirtual Online Library';
  return label;
}

export const SIMREADY_IMPORT_NOTICE = 'Placing imports the raw asset into your project (library/simready/) - large textures, no kinematics. Open it in the editor to add kinematics and reduce textures.';
let simReadyNoticeShown = false;

/** Module state intentionally lasts only for this app session. */
export function notifySimReadyPlacement(source: LibrarySourceFacts, notify: (message: string) => void): void {
  if (librarySourceCategory(source) !== 'source' || simReadyNoticeShown) return;
  simReadyNoticeShown = true;
  notify(SIMREADY_IMPORT_NOTICE);
}

export function resetSimReadyNoticeForTests(): void { simReadyNoticeShown = false; }
