// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

// plan-2299: arrival preferences never decide consent.
const presets = ['iso', 'top', 'front', 'back', 'left', 'right', 'home'] as const;
// main.ts imports this module statically, before bootViewer scrubs secret
// fragments or boot writes the opened document into history. Keep only the
// decision after evaluation so secret values are not retained here.
const entryDeepLinked = hasDeepLink(
  typeof location === 'undefined' ? '' : location.search,
  typeof location === 'undefined' ? '' : location.hash,
);
export function hadDeepLinkAtEntry(): boolean {
  return entryDeepLinked;
}
function searchParams(search?: string): URLSearchParams {
  return new URLSearchParams(search ?? (typeof location === 'undefined' ? '' : location.search));
}
/** An addressed document, connection or entry should open without the startup chooser. */
export function hasDeepLink(search = '', hash = ''): boolean {
  const params = searchParams(search);
  if (['doc', 'project', 'projectUrl', 'connect', 'mode', 'model', 'scene', 'glb',
    'library', 'part', 'entry', 'service', 'scenario', 'kiosk', 'joinCode', 'code']
    .some(key => params.has(key))) return true;
  const fragment = new URLSearchParams(hash.replace(/^#/, ''));
  return ['k', 'pw', 'tk'].some(key => fragment.has(key));
}
export function isUseCaseEntry(search?: string): boolean {
  return searchParams(search).get('entry')?.toLowerCase() === 'usecase';
}
export function entryViewPreset(search?: string): typeof presets[number] | undefined {
  const value = searchParams(search).get('view');
  return presets.find(preset => preset === value);
}

export function isPlannerEntry(search?: string): boolean {
  return searchParams(search).get('entry')?.toLowerCase() === 'planner';
}
export function isGuidedEntry(search?: string): boolean {
  return isUseCaseEntry(search) || isPlannerEntry(search);
}
