// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * rv-scroll-material-field-renderer.tsx — `TransportSurface.ScrollMaterialName`
 * as a material choice (plan-2279 Phase 1).
 *
 * Offers the names of the TEXTURED materials below the surface node (the only
 * slots that can scroll), plus "All textured" for the empty value. A value that
 * names no material of the node any more is kept in the list and marked, so the
 * user sees why nothing scrolls instead of a silently empty dropdown. Every edit
 * goes through the inspector's undoable write (`onEdit`).
 *
 * Self-registers with the `fieldRendererRegistry`; imported from App.tsx.
 */

import { Typography } from '@mui/material';
import type { Material, Mesh, Object3D } from 'three';
import { fieldRendererRegistry, type FieldRendererProps } from './rv-field-renderer-registry';
import { InspectorRow } from './rv-inspector-row';
import { EnumEditor } from './rv-field-editors';
import { persistFieldOp } from './scene/scene-field-ops';
import { FS, WARN } from './shared-sx';

/** Dropdown entry for the empty value. */
export const ALL_TEXTURED_OPTION = 'All textured';

/** Names of the textured materials under `node`, sorted, without internal materials. */
export function texturedMaterialNames(node: Object3D | null | undefined): string[] {
  const names = new Set<string>();
  node?.traverse((o) => {
    const mesh = o as Mesh;
    if (!mesh.isMesh || !mesh.material) return;
    const mats: Material[] = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
    for (const m of mats) {
      if (!m?.name || m.name.startsWith('__rv')) continue;
      if (!(m as Material & { map?: unknown }).map) continue;
      names.add(m.name);
    }
  });
  return [...names].sort();
}

export function ScrollMaterialFieldRenderer({ value, componentType, fieldName, nodePath, viewer, onEdit }: FieldRendererProps) {
  const current = typeof value === 'string' ? value : '';
  const node = viewer?.registry?.getNode(nodePath) ?? null;
  const names = texturedMaterialNames(node);
  const missing = current !== '' && !names.includes(current);
  const options = [ALL_TEXTURED_OPTION, ...names, ...(missing ? [current] : [])];
  const commit = (next: string): void => {
    const v = next === ALL_TEXTURED_OPTION ? '' : next;
    if (v === current) return;
    if (onEdit) onEdit(v);
    else persistFieldOp(nodePath, componentType, fieldName, v, value);
  };
  return (
    <>
      <InspectorRow label="Scroll Material" labelTitle="Only material slots with this name scroll; All textured = every textured slot below the surface.">
        <EnumEditor
          value={current === '' ? ALL_TEXTURED_OPTION : current}
          options={options}
          ariaLabel="Scroll material"
          onChange={commit}
        />
      </InspectorRow>
      {missing && (
        <InspectorRow label="">
          <Typography data-testid="scroll-material-missing" sx={{ fontSize: FS.label, color: WARN }}>
            No textured material named "{current}" below this node: nothing scrolls.
          </Typography>
        </InspectorRow>
      )}
    </>
  );
}

// -- Self-registration --
fieldRendererRegistry.register({ componentType: 'TransportSurface', fieldName: 'ScrollMaterialName', component: ScrollMaterialFieldRenderer });
