// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * Field groups of the property inspector (plan-2396). A schema property may name a `group`
 * (rv-odt.json, informative presentation hint): the inspector then shows the editable rows of one
 * group under a collapsible heading. A component without any `group` renders exactly as before.
 * Presentation only: grouping never changes data.
 */

import { getFieldDescriptor, getRegisteredSchema, type FieldDescriptor } from '../engine/rv-component-registry';
import { createElement, type ReactNode } from 'react';
import { FieldGroup, isGroupOpen, toggleGroup } from './rv-field-group';
import type { FieldGroupPresentation } from './rv-field-renderer-types';
import { uiMetaOf } from '../engine/rv-ui-meta';
export { ensureUiMeta, subscribeUiMeta } from '../engine/rv-ui-meta';
export { isVisible, fieldRejection } from './rv-field-visibility';
export { ruleCheckFor, rulesReady } from './rv-inspector-rules';
export { RuleLoadNotice, BlendUnavailableNotice } from './rv-inspector-rule-status';

import { ADVANCED_GROUP, type FieldGroupKey } from './rv-advanced-group';
export { ADVANCED_GROUP } from './rv-advanced-group';

// Section-local overrides never write persistence during metadata hydration.
const sections = new WeakMap<HTMLElement, { scope: string; groups: Map<FieldGroupKey, boolean> }>();

/** The group a schema field belongs to, or null. */
export function fieldGroupOf(type: string, field: string, descriptor?: Pick<FieldDescriptor, 'group'>): FieldGroupKey | null {
  if (uiMetaOf(type, field)?.advanced) return ADVANCED_GROUP;
  const group = descriptor?.group ?? uiMetaOf(type, field)?.group;
  return typeof group === 'string' && group ? group : null;
}

export interface FieldChunk<T> {
  /** Group heading, or null for rows outside any group. */
  group: FieldGroupKey | null;
  entries: T[];
}

/**
 * Splits rows into chunks: a group collects all its rows at the position of its first row; rows
 * without a group stay in order and consecutive ones share a chunk. With no grouped row the
 * result is one ungrouped chunk, so a component without `group` is unchanged.
 */
export function chunkByGroup<T extends readonly [string, unknown]>(type: string, entries: readonly T[], presentation?: FieldGroupPresentation): FieldChunk<T>[] {
  const chunks: FieldChunk<T>[] = [];
  const byGroup = new Map<FieldGroupKey, FieldChunk<T>>();
  for (const entry of entries) {
    const group = presentation?.fields.includes(entry[0]) ? presentation.group
      : fieldGroupOf(type, entry[0], getFieldDescriptor(type, entry[0]));
    if (group === null) {
      const last = chunks[chunks.length - 1];
      if (last && last.group === null) last.entries.push(entry);
      else chunks.push({ group: null, entries: [entry] });
      continue;
    }
    let chunk = byGroup.get(group);
    if (!chunk) {
      chunk = { group, entries: [] };
      byGroup.set(group, chunk);
      chunks.push(chunk);
    }
    chunk.entries.push(entry);
  }
  const advanced = byGroup.get(ADVANCED_GROUP);
  return advanced ? [...chunks.filter(chunk => chunk !== advanced), advanced] : chunks;
}

/** Flat keyed siblings preserve editor identity across metadata loading and toggles. */
export function renderFieldGroups<T extends readonly [string, unknown]>(
  type: string, componentType: string, entries: readonly T[], renderEntry: (entry: T) => ReactNode,
  onToggle: () => void,
  root: HTMLElement | null = null, scope = componentType,
  editState?: (field: string) => unknown,
  presentation?: FieldGroupPresentation,
): ReactNode {
  const rows: ReactNode[] = [];
  let state = root ? sections.get(root) : undefined;
  if (root && state?.scope !== scope) {
    state = { scope, groups: new Map() };
    sections.set(root, state);
  }
  // Registered schemas preserve schema-property order. Only grouped components reorder rows.
  const fields = Object.keys(getRegisteredSchema(type) ?? {});
  const rank = (name: string) => { const index = fields.indexOf(name); return index < 0 ? fields.length : index; };
  const ordered = entries.some(entry => fieldGroupOf(type, entry[0]))
    ? [...entries].sort((a, b) => {
      return rank(a[0]) - rank(b[0]);
    }) : entries;
  for (const chunk of chunkByGroup(type, ordered, presentation)) {
    const policy = chunk.group === presentation?.group ? presentation : undefined;
    // Legacy disclosure starts closed independently of the development group's preference.
    const stateKey = policy?.title ?? chunk.group;
    const initiallyOpen = () => policy?.collapsedByDefault ? false : isGroupOpen(componentType, chunk.group!);
    const wrappersIn = (container: HTMLElement | null) => container ? Array.from(container.querySelectorAll<HTMLElement>('[data-field]'))
      .filter(row => chunk.entries.some(entry => entry[0] === row.dataset.field)) : [];
    const containsFocus = (elements: HTMLElement[]) => elements.some(row => row.contains(row.ownerDocument.activeElement));
    if (stateKey !== null && state && !state.groups.has(stateKey)) {
      const wrappers = wrappersIn(root);
      state.groups.set(stateKey, initiallyOpen() || !policy?.readOnly && (
        containsFocus(wrappers) || chunk.entries.some(entry => !!editState?.(entry[0]))
        || wrappers.some(row => row.dataset.groupDraft === 'true')));
    }
    const protectedDraft = !policy?.readOnly && (chunk.entries.some(entry => !!editState?.(entry[0]))
      || wrappersIn(root).some(row => row.dataset.groupDraft === 'true') || containsFocus(wrappersIn(root)));
    const open = chunk.group === null || protectedDraft || (state?.groups.get(stateKey!) ?? initiallyOpen());
    if (chunk.group !== null) {
      const key = chunk.group;
      const title = policy?.title ?? (key === ADVANCED_GROUP ? 'Advanced' : key);
      rows.push(createElement(FieldGroup, {
        key: key === ADVANCED_GROUP ? 'advanced-group' : `group:${title}`, title, open,
        onToggle: event => {
          const container = root ?? event.currentTarget.closest<HTMLElement>('[data-inspector-field-groups]')
            ?? event.currentTarget.parentElement;
          if (open && containsFocus(wrappersIn(container))) event.currentTarget.focus();
          let current = container ? sections.get(container) : undefined;
          if (container && current?.scope !== scope) {
            current = { scope, groups: new Map() };
            sections.set(container, current);
          }
          current?.groups.set(stateKey!, !open);
          if (!policy?.collapsedByDefault) toggleGroup(componentType, key, open);
          onToggle();
        },
      }));
    }
    for (const entry of chunk.entries) {
      rows.push(createElement('div', {
        key: entry[0], 'data-field': entry[0], hidden: !open,
      }, renderEntry(entry)));
    }
  }
  return rows;
}
