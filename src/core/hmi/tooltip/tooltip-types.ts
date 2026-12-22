// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import type { ComponentType } from 'react';
import type { Object3D } from 'three';
import type { RVViewer } from '../../rv-viewer';
import type { TooltipData } from './tooltip-store';

/**
 * Data resolver function for a tooltip content type.
 * Called by GenericTooltipController when an rv_extras key matches a registered tooltipType.
 * Returns the data object for tooltipStore.show(), or null to skip this section.
 */
export type TooltipDataResolver = (
  node: Object3D,
  viewer: RVViewer,
) => Record<string, unknown> | null;

/**
 * Search resolver function for a component type.
 * Called by the hierarchy browser search to extract searchable text from a node.
 * Each component type decides what fields are searchable (e.g., AAS: values only, not field names).
 * Returns an array of searchable strings, or empty array if nothing to search.
 */
export type SearchResolver = (
  node: Object3D,
) => string[];

/**
 * Search display resolver function for a component type.
 * Called when a search result matched via this component — returns a human-readable
 * display label to show in the dropdown instead of the raw node name.
 * For example, AASLink returns the English product name, RuntimeMetadata returns the header.
 * Return null to fall back to the default node name.
 */
export type SearchDisplayResolver = (
  node: Object3D,
) => string | null;

/** Props passed to tooltip content provider components. */
export interface TooltipContentProps<T extends TooltipData = TooltipData> {
  /** The typed data from TooltipEntry.data. */
  data: T;
  /** Viewer instance for accessing scene/drives/events. */
  viewer: RVViewer;
  /** True when this content is inside a pinned (selected) tooltip, false for hover. */
  isPinned?: boolean;
}

/** Registration entry for a tooltip content provider. */
export interface TooltipProviderEntry {
  /** Content type to match (e.g. 'drive', 'sensor', 'mu'). */
  contentType: string;
  /** React component that renders the tooltip content. */
  component: ComponentType<TooltipContentProps>;
  /** Lower number = higher priority when multiple providers for same type. Default: 100. */
  priority?: number;
}

/** Entry for a tooltip controller (headless React component). */
export interface TooltipControllerEntry {
  /** Component types this controller handles (e.g. ['Drive'], ['Pipe','Tank','Pump','ProcessingUnit']). */
  types: string[];
  /** Headless React component that bridges hover/selection to tooltip store. */
  component: ComponentType;
}

