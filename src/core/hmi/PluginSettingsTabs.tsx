// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * Helpers for plugin-registered settings-tab entries, reactive to UIPluginRegistry.
 *
 * `usePluginSettingsTabs` / `usePluginSettingsSections` list the VISIBLE entries
 * (the latter with their stable section id, `pluginSectionId`);
 * `PluginSettingsTabContent` renders the visible entry with `sectionId`, else null.
 *
 * Visibility (plan-387): all filter through the SAME helper, so navigation and
 * content see the identical list. Entries without a `visibilityId` are always
 * visible (SlotRenderer's invariant); `modes` compile into an id + rule.
 *
 * Addressing (plan-2320 2.5): content is looked up by stable id computed on the
 * UNFILTERED list — an index into the filtered list opened the wrong body when a
 * hidden tab sorted before the requested one.
 */

import { useSyncExternalStore } from 'react';
import type { RVViewer } from '../rv-viewer';
import type { UISlotEntry } from '../rv-ui-plugin';
import { useActiveContexts, isUIElementVisible, registerUIElement, ensureUIElementRule, getUIElementRule } from './ui-context-store';
import { pluginSectionId } from './settings-sections';

/** Shared filter — see the visibility note in the module doc. */
function visibleTabs(tabs: UISlotEntry[], contexts: ReadonlySet<string>): UISlotEntry[] {
  return tabs.filter((entry) => {
    // This runs while Settings renders. A notify here updated every SlotRenderer
    // in the middle of that render (React: "Cannot update a component while
    // rendering a different component", plan-2578 fix 5 D2). A rule nobody has
    // evaluated yet is registered without a notify; a CHANGED rule notifies
    // right after this render.
    if (entry.visibilityId && entry.visibilityRule) {
      const id = entry.visibilityId, rule = entry.visibilityRule, current = getUIElementRule(id);
      if (current === undefined) ensureUIElementRule(id, rule);
      else if (current !== rule) queueMicrotask(() => registerUIElement(id, rule));
    }
    if (!entry.visibilityId) return true;
    return isUIElementVisible(entry.visibilityId, contexts);
  });
}

/** Hook: reactive list of the visible settings-tab entries. */
export function usePluginSettingsTabs(viewer: RVViewer): UISlotEntry[] {
  const registry = viewer.uiRegistry;
  useSyncExternalStore(registry.subscribe, registry.getSnapshot, registry.getSnapshot);
  const contexts = useActiveContexts();
  return visibleTabs(registry.getSettingsTabs(), contexts);
}

/** A visible plugin settings tab and its stable section id. */
export interface PluginSettingsSection {
  readonly id: string;
  readonly entry: UISlotEntry;
}

/** Hook: the visible settings-tab entries with their stable section ids. */
export function usePluginSettingsSections(viewer: RVViewer): PluginSettingsSection[] {
  const registry = viewer.uiRegistry;
  useSyncExternalStore(registry.subscribe, registry.getSnapshot, registry.getSnapshot);
  const contexts = useActiveContexts();
  const all = registry.getSettingsTabs();
  return visibleTabs(all, contexts).map(entry => ({ id: pluginSectionId(entry, all), entry }));
}

export function PluginSettingsTabContent({
  viewer, sectionId,
}: { viewer: RVViewer; sectionId: string }) {
  const registry = viewer.uiRegistry;
  useSyncExternalStore(registry.subscribe, registry.getSnapshot, registry.getSnapshot);
  const contexts = useActiveContexts();
  const all = registry.getSettingsTabs();
  const entry = visibleTabs(all, contexts).find(e => pluginSectionId(e, all) === sectionId);
  if (!entry) return null;
  const Component = entry.component;
  return <Component key={entry.slotKey ?? sectionId} viewer={viewer} />;
}
