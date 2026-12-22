// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { ComponentType } from 'react';
import type { RVViewer } from '../rv-viewer';
import type { SignalStore } from '../engine/rv-signal-store';
import type { FieldDescriptor } from '../engine/rv-component-registry';

/** Optional outcome: existing editors may ignore it and existing callbacks may return void. */
export type FieldEditResult = void | boolean | { ok: boolean; reason?: string; confirmRequired?: boolean; done?: Promise<void> };

/** Props passed to custom field renderer components. */
export interface FieldRendererProps {
  /** Shared candidate-rule validation; renderers retain their standard editor composition. */
  ruleCheck?: import('./rv-inspector-rules').InspectorRuleCheck;
  /** The field value from rv_extras. */
  value: unknown;
  /** The field name. */
  fieldName: string;
  /** Optional label supplied by a filtered inspector view. */
  displayLabel?: string;
  /** A row-supplied command writer owns this callback, including refusal and target guards. */
  writeCommand?: string;
  /** The component type (e.g. 'RuntimeMetadata'). */
  componentType: string;
  /** Full node path in the scene hierarchy. */
  nodePath: string;
  /** Viewer instance for accessing scene/signals. */
  viewer: RVViewer | null;
  /** Signal store for live signal values. */
  signalStore: SignalStore | null;
  /** Commit through the inspector's normal field-write/undo path. */
  // Only callers requesting completion consume a FieldEditResult; legacy return values stay ignored.
  onEdit?: (value: unknown, awaitCompletion?: boolean) => unknown;
  /** Effective section data, including schema defaults. Never mutate it. */
  data?: Readonly<Record<string, unknown>>;
}

export type FieldVisibility = ((field: string, data: Readonly<Record<string, unknown>>, at?: { nodePath: string; viewer: RVViewer | null }) => boolean) & {
  subscribe?: (viewer: RVViewer, refresh: () => void) => () => void;
  /** Fields governed by this predicate, for schema introspection without a scene. */
  appliesTo?: (field: string) => boolean;
};

/** Presentation only: a withheld group may retain authored values as read-only rows. */
export interface FieldGroupPresentation {
  group: string;
  fields: readonly string[];
  visible: boolean;
  readOnly?: boolean;
  title?: string;
  collapsedByDefault?: boolean;
}

/** Registration entry for a custom field renderer. */
export interface FieldRendererEntry {
  /** Component type to match (e.g. 'RuntimeMetadata'). */
  componentType: string;
  /** Field name to match (e.g. 'content'). */
  fieldName: string;
  /** React component that renders the field. */
  component: ComponentType<FieldRendererProps>;
  /** Compose only the value editor; the standard row owns reset, errors and readonly gates. */
  layout?: 'value';
  /** Read-only value presentation with reading actions; receives no commit callback. */
  readOnlyComponent?: ComponentType<FieldRendererProps>;
  /** Value semantics of a composed standard editor, including absent/null values.
   * Inventory checks schema agreement; browser tests verify the composition. */
  standardEditor?: FieldDescriptor['type'] | 'hex-color' | 'multiline-string';
}

