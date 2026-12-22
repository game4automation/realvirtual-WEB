// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2852 D5/D9 — the app profile layer on the visibility side: `hiddenUi` wins before every rule
 * (also for entries without a rule), the store and the slot registry notify on a change, the button
 * panel filter reads `visibilityId`, and nothing changes without a profile. ViewLockPolicy and the
 * document edit lock stay independent of the layer, in both installation orders.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  applyAppProfile, appProfileVersion, hasAppProfile, subscribeAppProfile, _resetAppProfileForTest,
} from '../src/core/rv-app-profile';
import {
  _resetStore, _subscribe, evaluateVisibilityRule, isUIElementVisible, registerUIElement, setContext,
} from '../src/core/hmi/ui-context-store';
import { isToolEntryVisible } from '../src/core/hmi/button-panel-sections';
import { UIPluginRegistry } from '../src/core/rv-ui-registry';
import {
  documentEditLockRefusal, setDocumentEditLock, setViewLockPolicy,
} from '../src/core/rv-view-lock-policy';
import type { UISlotEntry } from '../src/core/rv-ui-plugin';

const identity = { projectId: 'p', documentId: 'd' };
const none = () => null;
const entry = (extra: Partial<UISlotEntry>): UISlotEntry => ({ slot: 'button-group', component: none, ...extra }) as UISlotEntry;

afterEach(() => { _resetAppProfileForTest(); _resetStore(); setViewLockPolicy({})(); setDocumentEditLock(null); });

describe('hiddenUi in the store', () => {
  it('hides before any rule and also an element without a rule', () => {
    const contexts = new Set(['mode:editor']);
    registerUIElement('shown-in-editor', { shownOnlyIn: ['mode:editor'] });
    expect(isUIElementVisible('shown-in-editor', contexts)).toBe(true);
    expect(isUIElementVisible('no-rule', contexts)).toBe(true);
    const off = applyAppProfile('app', { hiddenUi: ['shown-in-editor', 'no-rule'] }, identity);
    expect(isUIElementVisible('shown-in-editor', contexts)).toBe(false);
    expect(isUIElementVisible('no-rule', contexts)).toBe(false);
    expect(evaluateVisibilityRule({}, contexts, 'no-rule')).toBe(false);
    expect(evaluateVisibilityRule({}, contexts)).toBe(true);
    off();
    expect(isUIElementVisible('shown-in-editor', contexts)).toBe(true);
    expect(isUIElementVisible('no-rule', contexts)).toBe(true);
  });

  it('notifies store subscribers on installation and on release', () => {
    const listener = vi.fn();
    const stop = _subscribe(listener);
    const off = applyAppProfile('app', { hiddenUi: ['x'] }, identity);
    expect(listener).toHaveBeenCalledTimes(1);
    off(); off();
    expect(listener).toHaveBeenCalledTimes(2);
    stop();
  });

  it('keeps ViewLockPolicy and the app layer independent, in both orders', () => {
    const contexts = new Set<string>();
    for (const appFirst of [true, false]) {
      const install = () => applyAppProfile('app', { hiddenUi: ['a'] }, identity);
      let off = appFirst ? install() : () => {};
      const release = setViewLockPolicy({ panels: { b: false } });
      if (!appFirst) off = install();
      expect(isUIElementVisible('a', contexts)).toBe(false);
      expect(isUIElementVisible('b', contexts)).toBe(false);
      off();
      expect(isUIElementVisible('a', contexts)).toBe(true);
      expect(isUIElementVisible('b', contexts)).toBe(false); // the policy is still its owner's
      release();
      expect(isUIElementVisible('b', contexts)).toBe(true);
    }
  });

  it('leaves the document edit lock alone, in both orders', () => {
    for (const appFirst of [true, false]) {
      let off = appFirst ? applyAppProfile('app', { hiddenUi: ['a'] }, identity) : () => {};
      setDocumentEditLock('receiver locked');
      if (!appFirst) off = applyAppProfile('app', { hiddenUi: ['a'] }, identity);
      expect(documentEditLockRefusal()).toBe('receiver locked');
      off();
      expect(documentEditLockRefusal()).toBe('receiver locked');
      setDocumentEditLock(null);
      expect(documentEditLockRefusal()).toBeNull();
    }
  });
});

describe('without a profile nothing changes', () => {
  it('reports no layer and answers every query as before', () => {
    expect(hasAppProfile()).toBe(false);
    const contexts = new Set(['mode:planner']);
    registerUIElement('rule', { hiddenIn: ['mode:planner'] });
    expect(isUIElementVisible('rule', contexts)).toBe(false);
    expect(isUIElementVisible('other', contexts)).toBe(true);
    setContext('mode:planner', true);
    expect(isToolEntryVisible(entry({ visibilityId: 'x' }), contexts, 'planner')).toBe(false);
    expect(isToolEntryVisible(entry({ visibilityId: 'x' }), contexts, 'hmi')).toBe(true);
  });
});

describe('button panel filter', () => {
  it('reads visibilityId before the rule and before the mode fallback', () => {
    const contexts = new Set(['mode:editor']);
    const withRule = entry({ visibilityId: 'editor-kinematics', visibilityRule: { shownOnlyIn: ['mode:editor'] } });
    const noRule = entry({ visibilityId: 'editor-undo' });
    expect(isToolEntryVisible(withRule, contexts, 'editor')).toBe(true);
    const off = applyAppProfile('app', { hiddenUi: ['editor-kinematics', 'editor-undo'] }, identity);
    expect(isToolEntryVisible(withRule, contexts, 'editor')).toBe(false);
    expect(isToolEntryVisible(noRule, contexts, 'hmi')).toBe(false);
    expect(isToolEntryVisible(entry({ visibilityId: 'kept' }), contexts, 'hmi')).toBe(true);
    off();
    expect(isToolEntryVisible(withRule, contexts, 'editor')).toBe(true);
  });
});

describe('slot registry', () => {
  it('drops hidden entries from every slot and moves its snapshot with the layer', () => {
    const registry = new UIPluginRegistry();
    registry.register({ id: 'host', slots: [
      { slot: 'activity-bar', component: none, visibilityId: 'activity-projects' },
      { slot: 'activity-bar', component: none, visibilityId: 'activity-kept' },
      { slot: 'overlay', component: none },
    ] });
    const seen = vi.fn();
    const stop = registry.subscribe(seen);
    const before = registry.getSnapshot();
    expect(registry.getSlotComponents('activity-bar')).toHaveLength(2);
    const off = applyAppProfile('app', { hiddenUi: ['activity-projects'] }, identity);
    expect(registry.getSnapshot()).toBeGreaterThan(before);
    expect(seen).toHaveBeenCalled();
    expect(registry.getSlotComponents('activity-bar').map((e) => e.visibilityId)).toEqual(['activity-kept']);
    expect(registry.getSlotComponents('overlay')).toHaveLength(1);
    off();
    expect(registry.getSlotComponents('activity-bar')).toHaveLength(2);
    stop();
  });

  it('stops listening to the layer when its last subscriber leaves', () => {
    const registry = new UIPluginRegistry();
    const stop = registry.subscribe(() => {});
    stop();
    const version = registry.getSnapshot();
    applyAppProfile('app', { hiddenUi: ['x'] }, identity);
    expect(registry.getSnapshot()).toBe(version);
  });
});

describe('layer lifecycle', () => {
  it('versions and notifies once per installation and release; release is idempotent', () => {
    const listener = vi.fn();
    const stop = subscribeAppProfile(listener);
    const v0 = appProfileVersion();
    const off = applyAppProfile('app', {}, identity);
    expect(appProfileVersion()).toBe(v0 + 1);
    off(); off();
    expect(appProfileVersion()).toBe(v0 + 2);
    expect(listener).toHaveBeenCalledTimes(2);
    stop();
  });
});
