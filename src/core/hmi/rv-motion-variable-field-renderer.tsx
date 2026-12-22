// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { useSyncExternalStore } from 'react';
import { Box, Typography } from '@mui/material';
import { getViewLockPolicy, subscribeViewLockPolicy } from '../rv-view-lock-policy';
import { EnumEditor } from './rv-field-editors';
import type { FieldRendererProps } from './rv-field-renderer-registry';
import { FS, INK_LOW, WARN } from './shared-sx';

export interface MotionVariableFieldRendererProps extends FieldRendererProps {
  /** Supplied by the owning feature; the public presentation never loads the compiler. */
  candidates: readonly string[];
  pendingRedeploy: boolean;
  availability?: 'ready' | 'pending' | 'unavailable';
}

/** Value-only renderer: the standard FieldRow owns reset, refusals and readonly gates. */
export function MotionVariableFieldRenderer({ value, componentType, onEdit, candidates, pendingRedeploy, availability = 'ready' }: MotionVariableFieldRendererProps) {
  const readOnly = useSyncExternalStore(subscribeViewLockPolicy, getViewLockPolicy).readOnlyInspector;
  const current = value == null ? '' : String(value);
  const axis = componentType.replace(/_\d+$/, '') === 'MotionAxis';
  const missing = current !== '' && !candidates.some(name => name.toUpperCase() === current.toUpperCase());
  // Neither spelling is an IEC identifier; preserve even an invalid stored placeholder verbatim.
  const empty = current === '(unbound)' ? '(empty)' : '(unbound)';
  const options = [empty, ...candidates.map(name => name.toUpperCase() === current.toUpperCase() ? current : name)];
  if (missing) options.push(current);
  return <Box>
    <EnumEditor value={current || empty} options={options}
      labels={{ [empty]: '(unbound)', ...(missing ? { [current]: `${current} (${availability === 'ready' ? 'not declared' : availability})` } : {}) }}
      ariaLabel={`${axis ? 'Motion axis' : 'Motion group'} variable`} disabled={!onEdit || readOnly}
      onChange={next => {
        if (!onEdit || readOnly) return;
        const authored = next === empty ? '' : next;
        if (authored !== current) onEdit(authored);
      }} />
    {missing && availability === 'ready' && <Typography role="status" data-testid="motion-variable-missing"
      sx={{ fontSize: FS.micro, color: WARN, overflowWrap: 'anywhere' }}>
      Not declared as {axis ? 'AXIS_REF' : 'AXES_GROUP_REF'} in the bound program: {current}.
    </Typography>}
    {availability !== 'ready' && <Typography role="status" sx={{ fontSize: FS.micro, color: INK_LOW }}>
      {availability === 'pending' ? 'Waiting for the bound program to load.' : 'Program handles are unavailable until the bound program compiles.'}
    </Typography>}
    <Typography sx={{ fontSize: FS.micro, color: INK_LOW }}>
      {axis ? 'Takes effect on the next PLC deploy.' : 'Stops the running motion task.'}
    </Typography>
    {axis && pendingRedeploy && <Typography role="status" sx={{ fontSize: FS.micro, color: WARN }}>
      Pending PLC deploy.
    </Typography>}
  </Box>;
}
