// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { Box, MenuItem, MenuList, Typography } from '@mui/material';
import type { RVViewer } from '../rv-viewer';
import { robotTools } from '../engine/rv-robot-tools-port';
import { formatDecimal } from './rv-number-format';
import { commandRegistry } from './rv-command-registry';
import { hoverMenuFor } from './hover-menu-registry';
import { resolveRobotPoint } from './robot-path-command-resolution';
import { ikEditStore } from './ik-edit-store';
import { popoverStore } from './popover-store';
import { ERROR, FS, INK_HIGH, INK_MID, NUMERIC_SX, WARN } from './shared-sx';
import type { ArmConfigurationLabels } from '../engine/rv-ik-arm-flags';

function configurationLabel(labels: ArmConfigurationLabels): string {
  return [labels.shoulder === 'undetermined' ? 'Undetermined shoulder' : labels.shoulder === 'front' ? 'Front' : 'Back',
    labels.elbow === 'undetermined' ? 'Undetermined elbow' : `Elbow ${labels.elbow}`,
    labels.wrist === 'undetermined' ? 'Undetermined wrist' : labels.wrist === 'flip' ? 'Wrist flip' : 'Wrist no flip'].join(' \u00b7 ');
}

/** Registered by the lazy body. Scene resources belong to its runtime, not this view. */
export function RobotSolutionMenu({ viewer }: { viewer: RVViewer }) {
  const active = useSyncExternalStore(ikEditStore.subscribe, ikEditStore.getSnapshot);
  const registry = hoverMenuFor(viewer);
  const revision = useSyncExternalStore(registry.subscribe, registry.getSnapshot);
  const [targetPath] = useState(() => active?.path);
  const menu = useSyncExternalStore(popoverStore.subscribe, popoverStore.getSnapshot);
  const pathPath = menu?.id === 'ik-solutions' && 'pathPath' in menu && typeof menu.pathPath === 'string'
    ? menu.pathPath : undefined;
  const [error, setError] = useState('');
  const hidePreview = useRef<(() => void) | null>(null);
  const hoveredIndex = useRef<number | null>(null);
  const stopPreview = useCallback(() => {
    hoveredIndex.current = null; hidePreview.current?.(); hidePreview.current = null;
  }, []);
  // Read once per opening and registry revision. Live movement alone never solves per frame.
  const inspected = useMemo(() => {
    const found = targetPath ? resolveRobotPoint(viewer.registry, targetPath, pathPath) : undefined;
    return found && !('error' in found) ? { found, set: robotTools.current?.pointConfigurations(found.robot, found.target, found.ikPath) } : null;
  }, [viewer, targetPath, pathPath, revision]);
  const previewSolution = useCallback((index: number) => {
    const angles = inspected?.set?.solutions[index];
    if (!angles || !inspected) { stopPreview(); return; }
    const previous = hidePreview.current;
    hoveredIndex.current = index;
    hidePreview.current = robotTools.current?.previewPointSolution?.(inspected.found.robot, angles,
      inspected.set?.details?.[index]?.railMm) ?? null;
    // The controller's token prevents the old row/revision from hiding its replacement.
    previous?.();
  }, [inspected, stopPreview]);
  useEffect(() => () => stopPreview(), [stopPreview]);
  useEffect(() => {
    if (!targetPath || active?.path !== targetPath || !ikEditStore.isActiveFor(viewer, targetPath) || !inspected) {
      stopPreview(); popoverStore.hide('ik-solutions');
    } else if (hoveredIndex.current !== null) previewSolution(hoveredIndex.current);
  }, [viewer, targetPath, active?.path, inspected, previewSolution, stopPreview]);
  if (!inspected?.set || !targetPath) return null;
  const { set } = inspected;
  return <Box>
    <MenuList autoFocusItem variant="selectedMenu" aria-label="Point solutions" onMouseLeave={stopPreview}>
      {set.solutions.map((_angles, index) => {
        const details = set.details?.[index], current = index === set.selectedIndex, closest = index === set.closestIndex;
        const warnings = details?.nearLimit?.filter(axis => axis.nearLimit) ?? [];
        return <MenuItem key={index} role="menuitemradio" aria-checked={current} selected={current}
          onMouseLeave={stopPreview} onMouseEnter={() => previewSolution(index)} onClick={async () => {
            stopPreview();
            const result = await commandRegistry.execute('ik.target.solve', { targetPath, pathPath: inspected.found.ikPathPath, solutionIndex: index }, { viewer, origin: 'ui' });
            if (result.ok) popoverStore.hide('ik-solutions');
            else setError(result.reason);
          }} sx={{ display: 'flex', alignItems: 'flex-start', flexDirection: 'column', gap: 0.25 }}>
          <Typography sx={{ fontSize: FS.body, color: INK_HIGH }}>
            {`Solution ${index + 1}`}{details?.labels ? ` \u00b7 ${configurationLabel(details.labels)}` : ''}
          </Typography>
          {(current || closest) && <Typography sx={{ fontSize: FS.label, color: INK_MID }}>
            {[current ? 'Current' : '', closest ? 'Closest to live pose' : ''].filter(Boolean).join(' \u00b7 ')}
          </Typography>}
          {details?.railMm !== undefined && <Typography sx={{ ...NUMERIC_SX, fontSize: FS.label, color: INK_MID }}>
            {`Rail: ${formatDecimal(details.railMm)} mm`}
          </Typography>}
          {warnings.map(axis => <Typography key={axis.axisIndex} sx={{ ...NUMERIC_SX, fontSize: FS.label, color: WARN }}>
            {`Near limit A${axis.axisIndex + 1}: ${formatDecimal(Math.min(axis.lowerDistance ?? Infinity, axis.upperDistance ?? Infinity))} ${axis.unit}`}
          </Typography>)}
        </MenuItem>;
      })}
    </MenuList>
    {!set.solutions.length && <Typography sx={{ fontSize: FS.body, color: INK_MID }}>No reachable solutions</Typography>}
    {error && <Typography role="alert" sx={{ fontSize: FS.label, color: ERROR }}>{error}</Typography>}
  </Box>;
}
