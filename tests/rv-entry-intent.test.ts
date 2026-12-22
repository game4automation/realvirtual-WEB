// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, describe, expect, it } from 'vitest';
import { hadDeepLinkAtEntry, hasDeepLink, isUseCaseEntry, isPlannerEntry, isGuidedEntry, entryViewPreset } from '../src/core/rv-entry-intent';
import { plannerEntryIntent } from '../src/core/entry/planner-entry-intent';
import { mayShowStartupModal } from '../src/core/hmi/startup-modal-coordinator';
import { reserveUsageGate, settleUsageGate } from '../src/core/hmi/usage-gate';
import termsSource from '../src/core/hmi/terms-gate.tsx?raw';
import { CAMERA_PRESETS } from '../src/plugins/mcp-bridge/rv-camera-presets-math';

const original = location.href;
const originalDeepLinked = hasDeepLink(location.search, location.hash);
describe('chooser deep links', () => {
  it('keeps the module entry decision after history is rewritten', () => {
    expect(hadDeepLinkAtEntry()).toBe(originalDeepLinked);
    history.replaceState(null, '', '?doc=x');
    expect(hadDeepLinkAtEntry()).toBe(originalDeepLinked);
    history.replaceState(null, '', location.pathname);
    expect(hadDeepLinkAtEntry()).toBe(originalDeepLinked);
  });
  it.each(['doc', 'project', 'projectUrl', 'connect', 'mode', 'model', 'scene', 'glb', 'library', 'part', 'entry', 'service', 'scenario', 'kiosk', 'joinCode', 'code'])('recognises %s even with an empty value', key => {
    expect(hasDeepLink(`?${key}=`, '')).toBe(true);
  });
  it.each(['#k=x', '#pw=x', '#tk=x', '#other=x&tk='])('recognises the fragment %s', hash => {
    expect(hasDeepLink('', hash)).toBe(true);
  });
  it.each(['', '?consent=decline', '?view=iso', '?welcome=1'])('does not treat preferences %s as a deep link', search => {
    expect(hasDeepLink(search, '#other=x')).toBe(false);
  });
});
afterEach(() => {
  settleUsageGate();
  history.replaceState(null, '', original);
  delete (navigator as unknown as Record<string, unknown>).webdriver;
});
describe('entry preferences (plan-2299)', () => {
  it.each(['usecase', 'USECASE', 'UseCase'])('accepts entry=%s', value => {
    expect(isUseCaseEntry(`?entry=${value}`)).toBe(true);
  });
  it.each(['', '?entry=true', '?entry=', '?usecase=1', '?entry=usecase-other'])('ignores %s', search => {
    expect(isUseCaseEntry(search)).toBe(false);
  });
  it('accepts exactly the shared camera presets', () => {
    for (const preset of CAMERA_PRESETS) expect(entryViewPreset(`?view=${preset}`)).toBe(preset);
    expect(entryViewPreset('?view=nope')).toBeUndefined();
    expect(entryViewPreset()).toBeUndefined();
  });
  it.each(['demo-welcome', 'opener', 'autoquality', 'news'] as const)('suppresses automatic %s on entry or while locked', id => {
    history.replaceState(null, '', location.pathname);
    expect(mayShowStartupModal(id)).toBe(true);
    history.replaceState(null, '', '?entry=usecase');
    expect(mayShowStartupModal(id)).toBe(false);
    history.replaceState(null, '', location.pathname);
    Object.defineProperty(navigator, 'webdriver', { configurable: true, value: false });
    reserveUsageGate();
    expect(mayShowStartupModal(id)).toBe(false);
    settleUsageGate();
    expect(mayShowStartupModal(id)).toBe(true);
  });
  it('has no role in the consent decision', () => {
    expect(termsSource).not.toContain('rv-entry-intent');
    expect(termsSource).not.toMatch(/params\.get|URLSearchParams/);
  });
});

describe('planner entry', () => {
  it.each(['planner', 'Planner', 'PLANNER'])('accepts %s', value => {
    expect(isPlannerEntry(`?entry=${value}`)).toBe(true);
    expect(isGuidedEntry(`?entry=${value}`)).toBe(true);
  });
  it.each(['Part_A', 'a b', '..', 'publisher/id%value'])('keeps opaque ids: %s', part => {
    expect(plannerEntryIntent(`?entry=planner&library=realvirtual&part=${encodeURIComponent(part)}`)).toEqual({ library: 'realvirtual', part, invalid: [] });
  });
  it.each(['../x', 'https://evil', 'A', 'a', 'a'.repeat(64)])('rejects slug %s', slug => {
    expect(plannerEntryIntent(`?entry=planner&library=${encodeURIComponent(slug)}`)?.invalid).toEqual(['library']);
  });
  it.each(['x'.repeat(257), '\u0000', '\u007f', '\u0085'])('rejects invalid opaque ids', part => {
    expect(plannerEntryIntent(`?entry=planner&library=realvirtual&part=${encodeURIComponent(part)}`)?.invalid).toEqual(['part']);
  });
  it('requires a library and preserves other entries', () => {
    expect(plannerEntryIntent('?entry=planner&part=x')?.invalid).toEqual(['part']);
    expect(plannerEntryIntent('?entry=usecase')).toBeNull();
    expect(isGuidedEntry('?entry=usecase')).toBe(true);
    expect(isGuidedEntry('?entry=other')).toBe(false);
  });
  it('suppresses startup modals', () => {
    history.replaceState(null, '', '?entry=planner');
    for (const id of ['welcome', 'projects', 'news', 'demo-welcome'] as const) expect(mayShowStartupModal(id)).toBe(false);
  });
});
