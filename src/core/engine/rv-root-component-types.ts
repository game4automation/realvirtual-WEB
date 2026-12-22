// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/** Component metadata: these types can store fields in the document's scene extras.
 * Other types still require an authored node/placement write destination.
 */
export const ROOT_COMPONENT_TYPES = ['WebStartLayout', 'SceneSettings', 'Showcase'] as const;
export type RootComponentType = typeof ROOT_COMPONENT_TYPES[number];

export function isRootComponentType(type: string): type is RootComponentType {
  return (ROOT_COMPONENT_TYPES as readonly string[]).includes(type);
}
