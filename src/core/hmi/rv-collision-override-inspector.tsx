// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { useId, useState, useSyncExternalStore } from 'react';
import { Box, Button, Typography } from '@mui/material';
import { getFieldDescriptor } from '../engine/rv-component-registry';
import { fieldRendererRegistry, type FieldRendererProps, type FieldVisibility } from './rv-field-renderer-registry';
import { EnumEditor } from './rv-field-editors';
import { InspectorRow } from './rv-inspector-row';
import { InspectorActionRow } from './rv-inspector-blocks';
import { CommercialFeatureNotice } from './CommercialFeatureNotice';
import { collisionDerivationDeclared } from './scene-settings-commands';
import { FS, INK_LOW } from './shared-sx';
import { getViewLockPolicy, subscribeViewLockPolicy } from '../rv-view-lock-policy';

export function CollisionOverrideField({ value, viewer, onEdit }: FieldRendererProps) {
  const hintId = useId(), [notice, setNotice] = useState(false);
  const readOnly = useSyncExternalStore(subscribeViewLockPolicy, getViewLockPolicy).readOnlyInspector;
  const declared = collisionDerivationDeclared(viewer);
  const editable = declared && !!viewer?.collisionManager?.candidateProvider && !!onEdit && !readOnly;
  const shown = String(value ?? 'None');
  const options = Object.keys(getFieldDescriptor('CollisionRole', 'Override')?.enumMap ?? {});
  if (!options.includes(shown)) options.push(shown);
  return <Box>
    <InspectorRow label="Override">
      <EnumEditor value={shown} options={options} ariaLabel="Collision override" describedBy={hintId}
        disabled={!editable} onChange={next => { if (editable) onEdit?.(next); }} />
    </InspectorRow>
    <Typography id={hintId} sx={{ px: 1, fontSize: FS.micro, color: INK_LOW }}>
      {declared ? 'Takes effect at the next collision tick.' : 'Collision overrides are available in realvirtual Commercial.'}
    </Typography>
    {!declared && <InspectorActionRow><Button size="small" onClick={() => setNotice(true)}>Compare editions</Button></InspectorActionRow>}
    <CommercialFeatureNotice open={notice} onClose={() => setNotice(false)} feature="Collision overrides"
      summary="Automatic collision pairs support subtree collision overrides." />
  </Box>;
}

let installed = false;
export function ensureCollisionOverrideInspector(): void {
  if (installed) return;
  installed = true;
  const visible: FieldVisibility = (field, data, at) => {
    if (field !== 'Override') return true;
    const viewer = at?.viewer;
    if (viewer?.collisionManager?.candidateProvider) return true;
    const stored = at && viewer?.registry?.getNode(at.nodePath)?.userData.realvirtual?.CollisionRole;
    return !collisionDerivationDeclared(viewer) && (stored
      ? Object.hasOwn(stored, 'Override') : data.Override != null && data.Override !== 'None');
  };
  visible.subscribe = (viewer, refresh) => {
    const offs = [viewer.on('simulation-reset-complete', refresh), viewer.on('model-cleared', refresh),
      viewer.on('placements-materialized', refresh)];
    return () => offs.forEach(off => off());
  };
  fieldRendererRegistry.registerVisibility('CollisionRole', visible);
  fieldRendererRegistry.register({ componentType: 'CollisionRole', fieldName: 'Override', component: CollisionOverrideField });
}
