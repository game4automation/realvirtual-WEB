// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * rv-field-renderer-registry.ts — Plugin registry for custom field renderers
 * in the Property Inspector.
 *
 * Component types can register custom renderers for specific fields.
 * When the inspector encounters a matching (componentType, fieldName) pair,
 * it renders the custom component instead of the default FieldRow.
 *
 * Follows the same self-registration pattern as TooltipContentRegistry.
 *
 * Usage:
 * ```ts
 * fieldRendererRegistry.register({
 *   componentType: 'RuntimeMetadata',
 *   fieldName: 'content',
 *   component: MetadataContentRenderer,
 * });
 * ```
 */

import type { ComponentType } from 'react';
import type { RVViewer } from '../rv-viewer';
import type { FieldRendererProps, FieldVisibility, FieldRendererEntry, FieldGroupPresentation } from './rv-field-renderer-types';
export type { FieldRendererProps, FieldVisibility, FieldRendererEntry, FieldEditResult } from './rv-field-renderer-types';

/**
 * FieldRendererRegistry — Singleton registry for custom field renderers.
 *
 * Renderers self-register at module load time:
 * ```ts
 * fieldRendererRegistry.register({
 *   componentType: 'RuntimeMetadata',
 *   fieldName: 'content',
 *   component: MetadataContentRenderer,
 * });
 * ```
 */
class FieldRendererRegistry {
  private renderers = new Map<string, ComponentType<FieldRendererProps>>();
  private readOnlyRenderers = new Map<string, ComponentType<FieldRendererProps>>();
  private valueEditors = new Set<string>();
  private visibility = new Map<string, FieldVisibility>();
  private groupPresentations = new Map<string, (data: Readonly<Record<string, unknown>>, boundFields: ReadonlySet<string>) => FieldGroupPresentation | undefined>();

  registerGroupPresentation(type: string, resolve: (data: Readonly<Record<string, unknown>>, boundFields: ReadonlySet<string>) => FieldGroupPresentation | undefined): void {
    this.groupPresentations.set(type, resolve);
  }

  groupPresentationFor(type: string, data: Readonly<Record<string, unknown>>, boundFields: ReadonlySet<string>): FieldGroupPresentation | undefined {
    return this.groupPresentations.get(type)?.(data, boundFields);
  }
  subscribeVisibility(type: string, viewer: RVViewer, refresh: () => void): (() => void) | undefined {
    return this.visibility.get(type)?.subscribe?.(viewer, refresh);
  }
  private defaults = new Map<string, (data: Readonly<Record<string, unknown>>) => Record<string, unknown>>();

  private key(componentType: string, fieldName: string): string {
    return `${componentType}::${fieldName}`;
  }

  /** Register a custom renderer for a component type + field name pair. */
  register(entry: FieldRendererEntry): void {
    const key = this.key(entry.componentType, entry.fieldName);
    this.renderers.set(key, entry.component);
    if (entry.readOnlyComponent) this.readOnlyRenderers.set(key, entry.readOnlyComponent);
    else this.readOnlyRenderers.delete(key);
    if (entry.layout === 'value') this.valueEditors.add(key);
    else this.valueEditors.delete(key);
  }

  getReadOnlyRenderer(type: string, field: string): ComponentType<FieldRendererProps> | null {
    return this.readOnlyRenderers.get(this.key(type, field)) ?? null;
  }

  isValueEditor(type: string, field: string): boolean {
    return this.valueEditors.has(this.key(type, field));
  }

  /** Feeds ComponentSection's existing field visibility filter, also for readonly rows. */
  registerVisibility(type: string, visible: FieldVisibility): void {
    this.visibility.set(type, visible);
  }

  hasVisibility(type: string, field?: string): boolean {
    const visible = this.visibility.get(type);
    return !!visible && (field === undefined || !visible.appliesTo || visible.appliesTo(field));
  }

  isFieldVisible(type: string, field: string, data: Readonly<Record<string, unknown>>, at?: Parameters<FieldVisibility>[2]): boolean {
    return this.visibility.get(type)?.(field, data, at) ?? true;
  }

  /** Effective component defaults for omitted/reset fields; display never writes them. */
  registerDefaults(type: string, defaults: (data: Readonly<Record<string, unknown>>) => Record<string, unknown>): void {
    this.defaults.set(type, defaults);
  }

  defaultsFor(type: string, data: Readonly<Record<string, unknown>>): Record<string, unknown> | null {
    return this.defaults.get(type)?.(data) ?? null;
  }

  /** Get a custom renderer, or null if none registered. */
  getRenderer(componentType: string, fieldName: string): ComponentType<FieldRendererProps> | null {
    return this.renderers.get(this.key(componentType, fieldName)) ?? null;
  }
}

/** Singleton field renderer registry instance. */
export const fieldRendererRegistry = new FieldRendererRegistry();
