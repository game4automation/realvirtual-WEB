// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>
import { useEffect, useState, useSyncExternalStore } from 'react';
import { Box, Button, Tooltip, Typography } from '@mui/material';
import type { RVRobotIK } from '../engine/rv-robot-ik';
import { getViewLockPolicy, subscribeViewLockPolicy } from '../rv-view-lock-policy';
import { commandRegistry } from './rv-command-registry';
import { getActiveEditTarget, getEditTargetVersion, subscribeEditTarget } from './rv-edit-target';
import { NumberTupleEditor } from './rv-number-tuple-editor';
import type { FieldEditResult, FieldRendererProps } from './rv-field-renderer-registry';
import { ERROR, FS, INK_LOW, WARN } from './shared-sx';

const SET_HOME = 'ik.robot.setHomeJoints';

/** Value presentation only: the inspector row owns persistence, reset and field refusals. */
export function RobotHomeJointsField({ value, nodePath, viewer, onEdit }: FieldRendererProps) {
  useSyncExternalStore(subscribeEditTarget, getEditTargetVersion);
  const policy = useSyncExternalStore(subscribeViewLockPolicy, getViewLockPolicy);
  useSyncExternalStore(commandRegistry.subscribe, commandRegistry.getSnapshot);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const readOnly = !onEdit || !getActiveEditTarget().available || policy.readOnlyInspector === true;
  const registry = viewer?.registry, node = registry?.getNode(nodePath);
  const robot = node && registry?.getAll<RVRobotIK>('RobotIK').find(({ instance }) => instance.node === node)?.instance;
  const drives = robot?.getAxisDrives() ?? [];
  const robotPath = (robot ? registry?.getPathForNode(robot.node) : undefined) ?? nodePath;
  // inspector-editors 4: an invalid stored value stays visible and unchanged until it is replaced.
  const unset = value === undefined || value === null || (Array.isArray(value) && value.length === 0);
  const valid = Array.isArray(value) && value.every(v => typeof v === 'number' && Number.isFinite(v));
  const positions: number[] = valid ? value as number[] : [];
  const invalidText = unset || valid ? null : (() => { try { return JSON.stringify(value); } catch { return String(value); } })();
  const mismatched = !!robot && positions.length > 0 && positions.length !== drives.length;
  const labels = positions.map((_, index) => `J${index + 1}`);
  const units = positions.map((_, index) => drives[index]?.isRotary === false ? 'mm' : '°');

  useEffect(() => {
    setError(null);
    if (readOnly || !viewer) return;
    let current = true;
    // Load only this command's descriptor (the same one the IK family registers;
    // the family skips ids that are already present), not the robot MCP module.
    void import('./robot-home-command').then(module => {
      if (current && !commandRegistry.get(SET_HOME)) {
        commandRegistry.register(module.robotHomeJointsDescriptor());
      }
    }).catch(reason => { if (current) setError(String(reason)); });
    return () => { current = false; };
  }, [viewer, nodePath, readOnly]);

  const enabled = viewer && commandRegistry.get(SET_HOME)
    ? commandRegistry.enabled(SET_HOME, { robotPath }, viewer) : { reason: 'Loading robot commands' };
  const buttonReason = busy ? 'Setting robot home' : enabled === true ? '' : enabled.reason;
  const commit = async (next: number[]) => {
    if (readOnly || next.length !== drives.length) return;
    setError(null);
    try {
      const result = await onEdit!(next, true) as FieldEditResult;
      if (result === false || result && typeof result === 'object' && !result.ok) {
        setError(result && typeof result === 'object' ? result.reason ?? 'The field edit was refused' : 'The field edit was refused');
      } else if (result && typeof result === 'object') await result.done;
    } catch (reason) { setError(reason instanceof Error ? reason.message : String(reason)); }
  };
  const useCurrentPose = async () => {
    if (readOnly || buttonReason || !viewer) return;
    setBusy(true); setError(null);
    try {
      const result = await commandRegistry.execute(SET_HOME, { robotPath }, { origin: 'ui', viewer });
      if (!result.ok) setError(result.reason);
    } catch (reason) { setError(reason instanceof Error ? reason.message : String(reason)); }
    finally { setBusy(false); }
  };

  return <Box sx={{ display: 'flex', flexDirection: 'column', gap: 0.5, minWidth: 0 }}>
    {invalidText !== null
      ? <Typography role="alert" sx={{ fontSize: FS.micro, color: WARN }}>
        Stored home is not a list of finite numbers: {invalidText}. Replace it with the current pose.
      </Typography>
      : positions.length === 0
      ? <Typography sx={{ fontSize: FS.body, color: INK_LOW }}>Not set</Typography>
      : <NumberTupleEditor value={positions} labels={labels} units={units} disabled={readOnly || mismatched || !robot}
        onError={setError} onChange={next => { void commit(next); }} />}
    {!robot && positions.length > 0 && <Typography role="alert" sx={{ fontSize: FS.micro, color: WARN }}>
      The robot of this component is not resolved; its axes are unknown.
    </Typography>}
    {mismatched && <Typography role="alert" sx={{ fontSize: FS.micro, color: WARN }}>
      Stored home has {positions.length} values; this robot has {drives.length} axes. Replace the home with the current pose.
    </Typography>}
    {!readOnly && <Tooltip title={buttonReason}>
      <span><Button size="small" variant="outlined" disabled={!!buttonReason} onClick={() => { void useCurrentPose(); }}>
        Use current pose
      </Button></span>
    </Tooltip>}
    {error && <Typography role="alert" sx={{ fontSize: FS.micro, color: ERROR }}>{error}</Typography>}
  </Box>;
}
