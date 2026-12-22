// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * rv-reference-display.tsx — Reference display components for the Property Inspector.
 *
 * Shows ComponentReference and ScriptableObject references as clickable badges
 * with live signal values and link status indicators.
 */

import { referenceContextOf } from '../engine/rv-reference-context';
import { useCallback } from 'react';
import {
  Box,
  Typography,
  Tooltip,
  Chip,
} from '@mui/material';
import { Link, LinkOff } from '@mui/icons-material';
import type { RVViewer } from '../rv-viewer';
import { RvExtrasEditorPlugin } from './rv-extras-editor';
import type { SignalStore } from '../engine/rv-signal-store';
import {
  isSignalRefType,
  isSensorRefType,
  signalTypeLabel,
  formatRefSignalValue,
  formatSensorStatus,
  componentColor,
  getRefSignalColor,
  getSensorRefColor,
} from './rv-inspector-helpers';
import { SignalBadge, type SignalDirection } from './rv-signal-badge';
import { storedReferenceLabel, storedReferenceValue } from '../engine/rv-node-path-rewrite.mjs';

// ── navigateToRef ────────────────────────────────────────────────────────

/** Navigate to a referenced node: open hierarchy, expand tree, select + show inspector. */
export function navigateToRef(viewer: RVViewer | null, path: string, ownerPath?: string): void {
  if (!viewer) return;
  const plugin = viewer.getPlugin<RvExtrasEditorPlugin>('rv-extras-editor');
  if (!plugin) return;
  // plan-757 F7: an asset-relative reference (`Mount/Kine`) is resolved
  // relative to the OWNER's asset first, so navigation lands in the right
  // placement; the canonical registry path is what the tree reveals.
  plugin.selectAndReveal(resolveReferenceForDisplay(viewer, path, ownerPath) ?? path, true);
}

/** Canonical registry path of a reference as seen from its owner, or null when unresolved. */
function resolveReferenceForDisplay(viewer: RVViewer | null, path: string, ownerPath?: string): string | null {
  const registry = viewer?.registry;
  if (!registry) return null;
  const owner = ownerPath ? registry.getNode(ownerPath) : null;
  const node = (owner ? registry.resolvePath(path, owner) : null) ?? registry.getNode(path);
  return node ? registry.getPathForNode(node) : null;
}

/** The path a stored reference shows: its path, an address's target path, or its label. */
function displayPathOf(
  viewer: RVViewer | null,
  value: { path?: string; address?: string; unresolvedPath?: string },
  ownerPath?: string,
): string {
  if (typeof value.path === 'string') return value.path;
  const registry = viewer?.registry;
  const owner = registry && ownerPath ? registry.getNode(ownerPath) : null;
  const stored = storedReferenceValue(value);
  if (registry && owner && stored !== null) {
    const context = referenceContextOf(owner, value);
    const r = context ? registry.readStoredRef(owner, stored, { context }) : registry.readStoredRef(owner, stored);
    if (r.status === 'resolved') return registry.getPathForNode(r.node) ?? storedReferenceLabel(value) ?? '';
  }
  return storedReferenceLabel(value) ?? '';
}

// ── ReferenceDisplay ─────────────────────────────────────────────────────

/** Display a ComponentReference — single badge, clickable to navigate. */
export function ReferenceDisplay({ value: stored, viewer, signalStore, ownerPath }: {
  value: { type: string; path?: string; address?: string; unresolvedPath?: string; componentType: string };
  viewer: RVViewer | null;
  signalStore: SignalStore | null;
  /** Registry path of the node carrying the reference — scoped resolution (plan-757 F7). */
  ownerPath?: string;
}) {
  // plan-769 § 2.7: an address-form reference shows its TARGET's registry path (the
  // file stores `{ address }`); a kept `unresolvedPath` shows the path it was written as.
  const value = { ...stored, path: displayPathOf(viewer, stored, ownerPath) };
  const isLinked = resolveReferenceForDisplay(viewer, value.path, ownerPath) !== null;
  const shortName = value.path.split('/').pop() ?? value.path;
  const shortType = value.componentType?.split('.').pop() ?? '';

  const handleClick = useCallback(() => navigateToRef(viewer, value.path, ownerPath), [viewer, value.path, ownerPath]);

  // Signal references -> the unified interactive SignalBadge (plan-246): same
  // hover tooltip (with click-to-navigate on the title), click-to-force,
  // Shift+Drag linking and global chip variant as every other signal chip.
  // Falls back to the legacy static chip only when the store name can't be
  // resolved (e.g. signal not registered) or no viewer is available.
  if (isSignalRefType(value.componentType)) {
    const signalName = signalStore?.nameForPath(value.path) ?? undefined;
    if (viewer && signalName) {
      const direction: SignalDirection = shortType.startsWith('PLCOutput') ? 'output'
        : shortType.startsWith('PLCInput') ? 'input' : 'unknown';
      return (
        <SignalBadge
          viewer={viewer}
          signalName={signalName}
          displayName={shortName}
          direction={direction}
          plcType={shortType}
        />
      );
    }

    // Fallback: legacy static chip (navigate-on-click) when the store name is unresolved.
    const liveColor = isLinked ? getRefSignalColor(shortType, signalStore, value.path) : '#ef5350';
    const typeLabel = signalTypeLabel(shortType);
    const valueStr = formatRefSignalValue(shortType, signalStore, value.path);

    return (
      <Tooltip title={`${isLinked ? 'Linked' : 'Unlinked'} \u2192 ${value.path}\nClick to navigate`} placement="top">
        <Chip
          label={`${shortName} ${typeLabel} ${valueStr}`}
          size="small"
          onClick={handleClick}
          sx={{
            height: 16,
            fontSize: 9,
            fontWeight: 500,
            cursor: 'pointer',
            bgcolor: liveColor + '18',
            color: liveColor,
            border: `1px solid ${liveColor}44`,
            '& .MuiChip-label': { px: 0.5, overflow: 'hidden', textOverflow: 'ellipsis' },
            '&:hover': { bgcolor: liveColor + '28' },
          }}
        />
      </Tooltip>
    );
  }

  // Sensor references -> gray when not occupied, green when occupied
  if (isSensorRefType(value.componentType)) {
    const liveColor = isLinked ? getSensorRefColor(signalStore, value.path) : '#ef5350';
    const statusStr = formatSensorStatus(signalStore, value.path);
    return (
      <Tooltip title={`${isLinked ? 'Linked' : 'Unlinked'} \u2192 ${value.path}\nClick to navigate`} placement="top">
        <Chip
          label={`${shortName} Sensor ${statusStr}`}
          size="small"
          onClick={handleClick}
          sx={{
            height: 16,
            fontSize: 9,
            fontWeight: 500,
            cursor: 'pointer',
            bgcolor: liveColor + '18',
            color: liveColor,
            border: `1px solid ${liveColor}44`,
            '& .MuiChip-label': { px: 0.5, overflow: 'hidden', textOverflow: 'ellipsis' },
            '&:hover': { bgcolor: liveColor + '28' },
          }}
        />
      </Tooltip>
    );
  }

  // Non-signal reference -> link icon badge, clickable to navigate
  return (
    <Tooltip title={`${isLinked ? 'Linked' : 'Unlinked'} \u2192 ${value.path}\nClick to navigate`} placement="top">
      <Chip
        icon={isLinked ? <Link sx={{ fontSize: 11 }} /> : <LinkOff sx={{ fontSize: 11 }} />}
        label={shortName + (shortType ? ` ${shortType}` : '')}
        size="small"
        onClick={handleClick}
        sx={{
          height: 16,
          fontSize: 9,
          fontWeight: 500,
          cursor: 'pointer',
          bgcolor: isLinked ? 'rgba(102,187,106,0.1)' : 'rgba(239,83,80,0.1)',
          color: isLinked ? '#66bb6a' : '#ef5350',
          border: `1px solid ${isLinked ? 'rgba(102,187,106,0.3)' : 'rgba(239,83,80,0.3)'}`,
          '& .MuiChip-label': { px: 0.5, overflow: 'hidden', textOverflow: 'ellipsis' },
          '& .MuiChip-icon': { color: 'inherit', ml: 0.25 },
          '&:hover': { bgcolor: isLinked ? 'rgba(102,187,106,0.18)' : 'rgba(239,83,80,0.15)' },
        }}
      />
    </Tooltip>
  );
}

// ── ScriptableObjectDisplay ──────────────────────────────────────────────

/** Display a ScriptableObject reference (always read-only). */
export function ScriptableObjectDisplay({ value }: { value: Record<string, unknown> }) {
  const name = (value['name'] as string) ?? 'ScriptableObject';
  return (
    <Tooltip title={`ScriptableObject: ${name}`} placement="top">
      <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.375, overflow: 'hidden' }}>
        <Link sx={{ fontSize: 12, color: '#7e57c2', flexShrink: 0 }} />
        <Typography sx={{
          fontSize: 10,
          fontFamily: 'monospace',
          color: '#7e57c2',
          overflow: 'hidden',
          textOverflow: 'ellipsis',
          whiteSpace: 'nowrap',
        }}>
          {name}
        </Typography>
      </Box>
    </Tooltip>
  );
}
