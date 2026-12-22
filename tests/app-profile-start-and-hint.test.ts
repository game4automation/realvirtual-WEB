// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * plan-2852 D19/D18 — the three generic extensions of the app profile layer: a start window that replaces the
 * Welcome/About window (logo and first start), the refusal hint a person gets for something the app does not
 * have, and the Inspector that only reads. Without a profile nothing changes.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RVViewer } from '../src/core/rv-viewer';
import {
  appProfileReadOnlyInspector, appRefusalHint, appStartWindow, applyAppProfile, isAppRefusal, _resetAppProfileForTest,
  type AppProfile,
} from '../src/core/rv-app-profile';
import { getViewLockPolicy, setViewLockPolicy, subscribeViewLockPolicy, componentMutationRefusal } from '../src/core/rv-view-lock-policy';
import { CommandRegistry, commandRegistry } from '../src/core/hmi/rv-command-registry';
import { getInstructions, hideInstruction } from '../src/core/hmi/instruction-store';
import { APP_REFUSAL_HINT_ID, refusalHintLink, refusedActionName } from '../src/core/rv-app-refusal-hint';
import { registerPanelOpener } from '../src/core/hmi/panel-registry';
import { requestWindow } from '../src/core/hmi/register-window';
import { ensureUiPanelCommandsRegistered } from '../src/core/hmi/ui-panel-commands';
import { _resetWelcomeModalForTests, requestWelcomeModal, welcomeAutoOpenAllowed, welcomeWillShow } from '../src/core/hmi/welcome-modal-store';

const identity = { projectId: 'p', documentId: 'd' };
const REASON = 'Not part of Robot Planner. Available in realvirtual.';
const HINT = {
  text: '{action} works in realvirtual', linkLabel: 'Check out realvirtual', url: 'https://realvirtual.io/?utm_content=x',
  actions: { 'probe.kinematize': 'Make it move' },
};
const profile = (extra: Partial<AppProfile> = {}): AppProfile => ({
  commands: { allow: ['ui.panel.*', 'probe.allowed'], reason: REASON, args: { 'ui.panel.toggle': { panelId: ['app-window'] } } },
  refusalHint: HINT, ...extra,
});
const settle = () => new Promise((resolve) => setTimeout(resolve, 30));
/** Poll until the check holds (the note and the start window load their modules on demand). */
async function until(check: () => boolean, ms = 4000): Promise<void> {
  const end = Date.now() + ms;
  while (!check() && Date.now() < end) await new Promise((resolve) => setTimeout(resolve, 20));
}
const shown = () => getInstructions().find((i) => i.id === APP_REFUSAL_HINT_ID);
const viewer = {} as RVViewer;

afterEach(() => {
  _resetAppProfileForTest();
  hideInstruction(APP_REFUSAL_HINT_ID);
  hideInstruction('window-request-refused');
});

describe('combination of the new fields', () => {
  it('answers null and false without a profile', () => {
    expect(appStartWindow()).toBeNull();
    expect(appRefusalHint()).toBeNull();
    expect(appProfileReadOnlyInspector()).toBe(false);
    expect(isAppRefusal(REASON)).toBe(false);
  });

  it('reads the start window, the hint and the read-only Inspector of an installed owner', () => {
    applyAppProfile('a', { startWindow: { panelId: 'app-info' }, refusalHint: HINT, readOnlyInspector: true, commands: { allow: [], reason: REASON } }, identity);
    expect(appStartWindow()).toBe('app-info');
    expect(appRefusalHint()).toEqual(HINT);
    expect(appProfileReadOnlyInspector()).toBe(true);
    expect(isAppRefusal(REASON)).toBe(true);
    expect(isAppRefusal('another text')).toBe(false);
  });

  it('throws on a second owner with a different start window or hint, like a different lockMode', () => {
    const off = applyAppProfile('a', { startWindow: { panelId: 'one' }, refusalHint: HINT }, identity);
    expect(() => applyAppProfile('b', { startWindow: { panelId: 'two' } }, identity)).toThrow(/start windows/);
    expect(() => applyAppProfile('b', { refusalHint: { ...HINT, url: 'https://elsewhere' } }, identity)).toThrow(/refusal hints/);
    // the same values are no conflict, and a failed install leaves nothing behind
    applyAppProfile('b', { startWindow: { panelId: 'one' }, refusalHint: { ...HINT } }, identity)();
    expect(appStartWindow()).toBe('one');
    off();
    expect(appStartWindow()).toBeNull();
  });

  it('read-only Inspector is a restriction: any owner is enough, release of the owner ends it', () => {
    const a = applyAppProfile('a', {}, identity);
    const b = applyAppProfile('b', { readOnlyInspector: true }, identity);
    expect(appProfileReadOnlyInspector()).toBe(true);
    b();
    expect(appProfileReadOnlyInspector()).toBe(false);
    a();
  });
});

describe('the view lock policy overlay (D18)', () => {
  it('overlays readOnlyInspector without taking the slot of the restricted view and releases with the profile', () => {
    const seen = vi.fn();
    const off = subscribeViewLockPolicy(seen);
    expect(getViewLockPolicy().readOnlyInspector).toBeUndefined();
    const release = applyAppProfile('app', { readOnlyInspector: true }, identity);
    expect(getViewLockPolicy().readOnlyInspector).toBe(true);
    expect(seen).toHaveBeenCalled();
    const restricted = setViewLockPolicy({ disableForce: true });
    expect(getViewLockPolicy()).toMatchObject({ disableForce: true, readOnlyInspector: true });
    restricted();
    expect(getViewLockPolicy().readOnlyInspector).toBe(true);
    release();
    expect(getViewLockPolicy().readOnlyInspector).toBeUndefined();
    off();
  });

  it('keeps the mutation gate of the domain commands open (it reads the owned base policy only)', () => {
    applyAppProfile('app', { readOnlyInspector: true }, identity);
    expect(componentMutationRefusal()).toBeNull();
    const base = setViewLockPolicy({ readOnlyInspector: true });
    expect(componentMutationRefusal()).toBe('restricted-view');
    base();
  });

  it('a profile without the field changes nothing', () => {
    applyAppProfile('app', { hiddenUi: ['x'] }, identity);
    expect(getViewLockPolicy().readOnlyInspector).toBeUndefined();
  });
});

describe('the refusal hint', () => {
  const registry = () => {
    const r = new CommandRegistry();
    for (const id of ['probe.kinematize', 'probe.allowed']) {
      r.register({
        id, label: id === 'probe.kinematize' ? 'Kinematize' : 'Allowed', scope: 'none', readOnly: false, macro: false, available: true,
        unavailableReason: 'nope', argsSchema: {}, impl: async () => ({ enabled: () => true, run: () => 'ran' }),
      });
    }
    return r;
  };

  it('shows "<action> works in realvirtual" with the link for a refused UI or shortcut trigger', async () => {
    applyAppProfile('app', profile(), identity);
    const r = registry();
    for (const origin of ['ui', 'shortcut'] as const) {
      hideInstruction(APP_REFUSAL_HINT_ID);
      const result = await r.execute('probe.kinematize', {}, { origin, viewer });
      expect(result).toMatchObject({ ok: false, kind: 'unavailable', reason: REASON });
      await until(() => !!shown());
      expect(shown(), origin).toMatchObject({ text: 'Make it move works in realvirtual', style: 'toast', dismissible: true });
      expect(shown()?.actions?.[0].label).toBe('Check out realvirtual');
    }
  });

  it('the link opens the page of the hint', async () => {
    applyAppProfile('app', profile(), identity);
    const open = vi.spyOn(refusalHintLink, 'open').mockImplementation(() => {});
    await registry().execute('probe.kinematize', {}, { origin: 'ui', viewer });
    await until(() => !!shown());
    shown()!.actions![0].onClick();
    expect(open).toHaveBeenCalledExactlyOnceWith('https://realvirtual.io/?utm_content=x');
    open.mockRestore();
  });

  it('names an action by the profile, else by its label, and a panel by its id', () => {
    applyAppProfile('app', profile(), identity);
    expect(refusedActionName('probe.other', {}, 'Add component')).toBe('Add component');
    expect(refusedActionName('probe.kinematize', {}, 'Kinematize')).toBe('Make it move');
    expect(refusedActionName('ui.panel.toggle', { panelId: 'settings' }, 'Toggle panel')).toBe('Settings');
    expect(refusedActionName('ui.panel.open', { panelId: 'property-inspector' }, 'Open panel')).toBe('Property inspector');
  });

  it('gives MCP, batch, macro and project code the bare refusal: same result, no note', async () => {
    applyAppProfile('app', profile(), identity);
    const r = registry();
    for (const origin of ['mcp', 'signal'] as const) {
      expect(await r.execute('probe.kinematize', {}, { origin, viewer })).toMatchObject({ ok: false, kind: 'unavailable', reason: REASON });
    }
    await settle();
    expect(shown()).toBeUndefined();
  });

  it('shows nothing for an allowed command, another failure, or a profile without a hint', async () => {
    applyAppProfile('app', profile(), identity);
    const r = registry();
    await r.execute('probe.allowed', {}, { origin: 'ui', viewer });
    await settle();
    expect(shown()).toBeUndefined();
    _resetAppProfileForTest();
    applyAppProfile('app', { commands: { allow: [], reason: REASON } }, identity);
    await r.execute('probe.kinematize', {}, { origin: 'ui', viewer });
    await settle();
    expect(shown()).toBeUndefined();
  });

  it('replaces the note of a second refusal and says nothing without any profile', async () => {
    const r = registry();
    await r.execute('probe.kinematize', {}, { origin: 'ui', viewer });
    await settle();
    expect(shown()).toBeUndefined();
    applyAppProfile('app', profile(), identity);
    await r.execute('probe.kinematize', {}, { origin: 'ui', viewer });
    await r.execute('probe.kinematize', {}, { origin: 'ui', viewer });
    await until(() => !!shown());
    await settle();
    expect(getInstructions().filter((i) => i.id === APP_REFUSAL_HINT_ID)).toHaveLength(1);
  });

  it('a window refused by the argument rule shows the note once, not the window toast as well', async () => {
    applyAppProfile('app', profile(), identity);
    ensureUiPanelCommandsRegistered(commandRegistry);
    commandRegistry.attachViewer(viewer);
    const off = registerPanelOpener('settings', { title: 'Settings', setOpen: () => {} });
    const result = await requestWindow('toggle', 'settings', undefined, viewer);
    await until(() => !!shown());
    expect(result).toMatchObject({ ok: false, kind: 'unavailable' });
    expect(shown()?.text).toBe('Settings works in realvirtual');
    expect(getInstructions().some((i) => i.id === 'window-request-refused')).toBe(false);
    off();
    commandRegistry.attachViewer(undefined);
  });

  it('keeps the window toast when the profile has no hint', async () => {
    applyAppProfile('app', { commands: { allow: ['ui.panel.*'], reason: REASON, args: { 'ui.panel.toggle': { panelId: ['app-window'] } } } }, identity);
    ensureUiPanelCommandsRegistered(commandRegistry);
    commandRegistry.attachViewer(viewer);
    const off = registerPanelOpener('settings', { title: 'Settings', setOpen: () => {} });
    await requestWindow('toggle', 'settings', undefined, viewer);
    expect(getInstructions().some((i) => i.id === 'window-request-refused')).toBe(true);
    off();
    commandRegistry.attachViewer(undefined);
  });
});

describe('the start window (replaces Welcome/About)', () => {
  beforeEach(() => { _resetWelcomeModalForTests(); localStorage.removeItem('rv-welcome-dismissed'); });
  afterEach(() => { _resetWelcomeModalForTests(); });

  it('sends the logo request to the start window through ui.panel.open', async () => {
    const opened: boolean[] = [];
    const off = registerPanelOpener('app-info', { title: 'App info', kind: 'tool', setOpen: (open) => { opened.push(open); } });
    applyAppProfile('app', { startWindow: { panelId: 'app-info' }, commands: { allow: ['ui.panel.*'], reason: REASON } }, identity);
    ensureUiPanelCommandsRegistered(commandRegistry);
    commandRegistry.attachViewer(viewer);
    requestWelcomeModal();
    await until(() => opened.length > 0);
    expect(opened).toEqual([true]);
    off();
    commandRegistry.attachViewer(undefined);
  });

  it('predicts no Welcome opening while a start window is installed; the raw conditions stay readable', () => {
    const raw = welcomeAutoOpenAllowed();
    expect(welcomeWillShow()).toBe(raw);
    const off = applyAppProfile('app', { startWindow: { panelId: 'app-info' } }, identity);
    expect(welcomeWillShow()).toBe(false);
    expect(welcomeAutoOpenAllowed()).toBe(raw);
    off();
    expect(welcomeWillShow()).toBe(raw);
  });
});
