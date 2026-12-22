// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import { describe, it, expect, beforeEach, vi } from 'vitest';
import schema from '../schema/v1/rv-odt.json';
import structure from '../schema/v1/rv-odt.structure.json';
import {
  isOverlayVisible, setOverlayVisible, showAllOverlays,
  registerOverlayProducer, unregisterOverlayProducer,
  resetOverlayProducers, getOverlaySnapshot, subscribeOverlayVisibility,
  OVERLAY_CATEGORIES, resolveStoredHidden, _reloadOverlayVisibilityForTests,
} from '../src/core/overlay-visibility-store';

const STORAGE_KEY = 'rv-overlay-visibility';

describe('overlay-visibility-store', () => {
  beforeEach(() => {
    localStorage.clear();
    resetOverlayProducers();
    showAllOverlays();
  });

  it('defaults to visible for all categories', () => {
    expect(isOverlayVisible('tooltips')).toBe(true);
    expect(isOverlayVisible('gizmos')).toBe(true);
    expect(isOverlayVisible('status')).toBe(true);
  });

  it('hides + persists a category', () => {
    setOverlayVisible('signals', false);
    expect(isOverlayVisible('signals')).toBe(false);
    const stored = JSON.parse(localStorage.getItem(STORAGE_KEY)!);
    expect(stored.hidden).toContain('signals');
  });

  it('lists Robot paths next to Gizmos, defaults ON and preserves explicit OFF', () => {
    const index = OVERLAY_CATEGORIES.findIndex(c => c.id === 'gizmos');
    expect(OVERLAY_CATEGORIES[index + 1]).toEqual({ id: 'robot-paths', label: 'Robot paths' });
    expect(resolveStoredHidden(null)).not.toContain('robot-paths');
    expect(resolveStoredHidden(JSON.stringify({ hidden: ['future-category'] }))).not.toContain('robot-paths');
    setOverlayVisible('robot-paths', false);
    expect(resolveStoredHidden(localStorage.getItem(STORAGE_KEY))).toContain('robot-paths');
    setOverlayVisible('robot-paths', true);
    expect(resolveStoredHidden(localStorage.getItem(STORAGE_KEY))).not.toContain('robot-paths');
  });

  it('lists Selection outline immediately after Highlights and defaults it to visible', () => {
    const index = OVERLAY_CATEGORIES.findIndex(c => c.id === 'highlights');
    expect(OVERLAY_CATEGORIES[index + 1]).toEqual({ id: 'selection-outline', label: 'Selection outline' });
    // Exercise the actual load defaults, independently of showAllOverlays in beforeEach.
    expect(resolveStoredHidden(null)).not.toContain('selection-outline');
    expect(resolveStoredHidden(JSON.stringify({ hidden: ['signals'] }))).not.toContain('selection-outline');
    expect(resolveStoredHidden(JSON.stringify({ hidden: [], shown: ['selection-outline'] }))).not.toContain('selection-outline');
  });

  it('keeps the WebStartLayout overlay enums synchronized with the complete catalog', () => {
    const ids = OVERLAY_CATEGORIES.map(c => c.id);
    expect(schema.$defs.WebStartLayout.properties.Overlays.items.properties.Category.enum).toEqual(ids);
    expect(structure.$defs.WebStartLayout.properties.Overlays.items.properties.Category.enum).toEqual(ids);
  });

  it('toggles Selection outline and restores it through the shared persistence format', () => {
    setOverlayVisible('selection-outline', false);
    expect(isOverlayVisible('selection-outline')).toBe(false);
    expect(resolveStoredHidden(localStorage.getItem(STORAGE_KEY))).toContain('selection-outline');
    setOverlayVisible('selection-outline', true);
    expect(isOverlayVisible('selection-outline')).toBe(true);
    expect(resolveStoredHidden(localStorage.getItem(STORAGE_KEY))).not.toContain('selection-outline');
  });

  it('setOverlayVisible is a no-op when already in the wanted state', () => {
    let notified = 0;
    const off = subscribeOverlayVisibility(() => { notified++; });
    setOverlayVisible('gizmos', true); // already visible → no change
    expect(notified).toBe(0);
    setOverlayVisible('gizmos', false); // change
    expect(notified).toBe(1);
    off();
  });

  it('refcount drives presence and clamps at 0', () => {
    registerOverlayProducer('gizmos');
    registerOverlayProducer('gizmos');
    expect(getOverlaySnapshot().present.map(c => c.id)).toContain('gizmos');
    unregisterOverlayProducer('gizmos');
    unregisterOverlayProducer('gizmos');
    unregisterOverlayProducer('gizmos'); // extra unregister — clamp, no throw
    expect(getOverlaySnapshot().present.map(c => c.id)).not.toContain('gizmos');
  });

  it('multiple producers share a category refcount (double-dispose safe)', () => {
    registerOverlayProducer('status'); // e.g. WebSensor
    registerOverlayProducer('status'); // e.g. WebError
    unregisterOverlayProducer('status'); // one leaves
    expect(getOverlaySnapshot().present.map(c => c.id)).toContain('status'); // still present
  });

  it('present-change bumps version → new snapshot ref (React would rerender)', () => {
    const a = getOverlaySnapshot();
    registerOverlayProducer('markers');
    const b = getOverlaySnapshot();
    expect(b).not.toBe(a);
    expect(b.version).toBeGreaterThan(a.version);
    expect(b.present.map(c => c.id)).toContain('markers');
  });

  it('snapshot reference is STABLE when nothing changes (no infinite rerender)', () => {
    expect(getOverlaySnapshot()).toBe(getOverlaySnapshot());
  });

  it('present list is in catalog order', () => {
    registerOverlayProducer('markers');
    registerOverlayProducer('tooltips');
    const ids = getOverlaySnapshot().present.map(c => c.id);
    // catalog order: tooltips before markers
    expect(ids.indexOf('tooltips')).toBeLessThan(ids.indexOf('markers'));
  });

  it('showAllOverlays clears the hidden set', () => {
    setOverlayVisible('status', false);
    setOverlayVisible('tooltips', false);
    showAllOverlays();
    expect(isOverlayVisible('status')).toBe(true);
    expect(isOverlayVisible('tooltips')).toBe(true);
  });

  it('subscribe/unsubscribe works', () => {
    let n = 0;
    const off = subscribeOverlayVisibility(() => { n++; });
    setOverlayVisible('gizmos', false);
    expect(n).toBe(1);
    off();
    setOverlayVisible('gizmos', true);
    expect(n).toBe(1); // no further notifications after unsubscribe
  });
});

describe('overlay automatic defaults and explicit persistence', () => {
  // Browser ESM keeps the singleton alive across vi.resetModules(). Reload its
  // preferences explicitly, including explicit choices made by the first suite.
  beforeEach(() => { localStorage.clear(); _reloadOverlayVisibilityForTests(); });

  it('exposes the effective automatic state without persisting it and clears it for the next small model', async () => {
    const store = await import('../src/core/overlay-visibility-store');
    expect(store.isOverlayVisible('selection-outline')).toBe(true);
    const changed = vi.fn(); const off = store.subscribeOverlayVisibility(changed);
    store.setOverlayAutomaticDefault('selection-outline', false);
    expect(store.isOverlayVisible('selection-outline')).toBe(false);
    expect(store.getOverlaySnapshot().hidden.has('selection-outline')).toBe(true);
    expect(store.getHiddenOverlays().has('selection-outline')).toBe(true);
    expect(localStorage.getItem(STORAGE_KEY)).toBeNull();
    store.setOverlayAutomaticDefault('selection-outline', null);
    expect(store.isOverlayVisible('selection-outline')).toBe(true);
    expect(changed).toHaveBeenCalledTimes(2); off();
  });

  it.each([true, false])('persists an explicit %s even when it matches the effective state, and restores it on reload', async visible => {
    const store = await import('../src/core/overlay-visibility-store');
    if (!visible) store.setOverlayAutomaticDefault('selection-outline', false);
    store.setOverlayVisible('selection-outline', visible);
    expect(store.hasExplicitOverlayChoice('selection-outline')).toBe(true);
    store.setOverlayAutomaticDefault('selection-outline', !visible);
    expect(store.isOverlayVisible('selection-outline')).toBe(visible);
    const raw = localStorage.getItem(STORAGE_KEY)!;
    expect(JSON.parse(raw).explicit).toContain('selection-outline');
    expect(store.resolveStoredHidden(raw, ['selection-outline']).includes('selection-outline')).toBe(!visible);
    _reloadOverlayVisibilityForTests();
    const reloaded = await import('../src/core/overlay-visibility-store');
    reloaded.setOverlayAutomaticDefault('selection-outline', !visible);
    expect(reloaded.isOverlayVisible('selection-outline')).toBe(visible);
    expect(reloaded.getOverlaySnapshot().hidden.has('selection-outline')).toBe(!visible);
  });

  it('does not turn an automatic OFF into a persisted choice when another category changes', async () => {
    const store = await import('../src/core/overlay-visibility-store');
    store.setOverlayAutomaticDefault('selection-outline', false);
    store.setOverlayVisible('signals', false);
    const saved = JSON.parse(localStorage.getItem(STORAGE_KEY)!);
    expect(saved.hidden).not.toContain('selection-outline');
    expect(saved.explicit).toEqual(['signals']);
    _reloadOverlayVisibilityForTests();
    const reloaded = await import('../src/core/overlay-visibility-store');
    expect(reloaded.isOverlayVisible('selection-outline')).toBe(true);
    expect(reloaded.isOverlayVisible('signals')).toBe(false);
  });

  it('shows Motion targets by default and keeps a stored explicit OFF or ON (plan-2562)', () => {
    expect(OVERLAY_CATEGORIES.find(c => c.id === 'motionTargets')?.defaultHidden).toBeUndefined();
    expect(resolveStoredHidden(null)).not.toContain('motionTargets');
    expect(resolveStoredHidden(JSON.stringify({ hidden: ['signals'] }))).not.toContain('motionTargets');
    expect(resolveStoredHidden(JSON.stringify({ hidden: ['motionTargets'], explicit: ['motionTargets'] }))).toContain('motionTargets');
    expect(resolveStoredHidden(JSON.stringify({ hidden: ['motionTargets'] }))).toContain('motionTargets');
    expect(resolveStoredHidden(JSON.stringify({ hidden: [], explicit: ['motionTargets'] }))).not.toContain('motionTargets');
  });

  it('loads old blobs without explicit records and preserves their hides and shows', async () => {
    const store = await import('../src/core/overlay-visibility-store');
    // A default-hidden category the user showed once (motionTargets is default ON since plan-2562).
    const raw = JSON.stringify({ hidden: ['signals'], shown: ['mu-data-labels'] });
    expect(store.resolveStoredHidden(raw)).toContain('signals');
    expect(store.resolveStoredHidden(raw)).not.toContain('mu-data-labels');
    expect(store.resolveStoredHidden(raw)).not.toContain('selection-outline');
    expect(store.resolveStoredHidden(raw, ['selection-outline'])).toContain('selection-outline');
    expect(store.parseStoredExplicit(raw)).toEqual(['signals', 'mu-data-labels']);
    localStorage.setItem(STORAGE_KEY, JSON.stringify({ hidden: [], shown: ['selection-outline'] }));
    _reloadOverlayVisibilityForTests();
    const reloaded = await import('../src/core/overlay-visibility-store');
    reloaded.setOverlayAutomaticDefault('selection-outline', false);
    expect(reloaded.isOverlayVisible('selection-outline')).toBe(true);
  });
});
