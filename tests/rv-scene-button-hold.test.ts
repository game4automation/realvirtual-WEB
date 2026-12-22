// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, describe, expect, it, vi } from 'vitest';
import { Object3D } from 'three';
import { RVSceneButtonBase } from '../src/core/engine/rv-scene-button-base';
import { RVPushButton3D } from '../src/core/engine/rv-push-button3d';
import { claimBound, makeSignalChannelId, makeSlotId, registerSlotChannel, resetSlotAuthority } from '../src/core/engine/rv-slot-authority';
import { buildButtonScene, PATHS } from './scene-button-fixture';

afterEach(() => resetSlotAuthority());

function setup() {
  const h = buildButtonScene({ pushButton: { timer: 0.5 }, withLightSignal: false });
  const base = h.base(PATHS.pushBase);
  const value = () => h.signalStore.getByPath(PATHS.automaticButtonSignal);
  return { ...h, base, value };
}

describe('SceneButton momentary hold', () => {
  it('holds signal and cap beyond the minimum pulse, then releases once', () => {
    const h = setup();
    expect(h.base.press()).toBe(true);
    expect(h.base.held).toBe(true);
    expect(h.value()).toBe(true);
    h.sceneButtonManager.update(2);
    expect(h.base.active).toBe(true);
    expect(h.base.cap!.isLit).toBe(true);
    expect(h.base.cap!.currentOffset).toBeCloseTo(h.base.cap!.activeOffset + h.base.cap!.hoverOffset);
    expect(h.value()).toBe(true);
    expect(h.base.pulseDeadline(2)).toBeNull();
    const writes = vi.fn(); h.signalStore.observeWrites(writes);
    h.base.release(); h.base.release();
    expect(h.base.held).toBe(false);
    expect(h.base.active).toBe(false);
    expect(h.value()).toBe(false);
    expect(writes).toHaveBeenCalledOnce();
  });

  it('defers a short release until the minimum pulse and writes one falling edge', () => {
    const h = setup(); h.base.press();
    h.sceneButtonManager.update(0.1); h.base.release(); h.base.release();
    const writes = vi.fn(); h.signalStore.observeWrites(writes);
    h.sceneButtonManager.update(0.39); expect(h.value()).toBe(true);
    h.sceneButtonManager.update(0.02); expect(h.value()).toBe(false);
    h.sceneButtonManager.update(2); h.base.release();
    expect(writes).toHaveBeenCalledOnce();
  });

  it('does not restart the timer or write again on a repeated press', () => {
    const h = setup(); h.base.press(); h.sceneButtonManager.update(0.2);
    const remaining = h.base.timerRemaining;
    const writes = vi.fn(); h.signalStore.observeWrites(writes);
    expect(h.base.press()).toBe(true);
    expect(h.base.timerRemaining).toBe(remaining);
    expect(writes).not.toHaveBeenCalled();
    h.base.release(); h.sceneButtonManager.update(0.31);
    expect(h.value()).toBe(false);
  });

  it('takes operator ownership of an auto pulse before live control arrives', () => {
    const h = setup(); h.base.click('auto'); h.sceneButtonManager.update(0.2);
    const remaining = h.base.timerRemaining;
    h.base.press(); h.base.liveControlled = true;
    expect(h.base.timerRemaining).toBe(remaining);
    h.base.release(); h.sceneButtonManager.update(0.31);
    expect(h.value()).toBe(false);
  });

  it('exposes press hooks on a standalone base and shares wrapper identity', () => {
    const base = new RVSceneButtonBase(new Object3D());
    expect(base.pressKey).toBe(base);
    expect(base.onPress(true)).toBe(true); base.updateButton(2);
    expect(base.held).toBe(true); expect(base.active).toBe(true);
    expect(base.onPress(false)).toBe(true); expect(base.active).toBe(false);
    const h = setup();
    const wrapper = h.get<RVPushButton3D>('PushButton3D', PATHS.pushWrapper);
    expect(wrapper.pressKey).toBe(h.base.pressKey);
    expect(wrapper.onPress(true)).toBe(true); expect(h.base.held).toBe(true);
    wrapper.onPress(false); expect(h.base.held).toBe(false);
    const unwired = new RVPushButton3D(new Object3D());
    expect(unwired.pressKey).toBeUndefined(); expect(unwired.onPress(true)).toBe(false);
  });

  it.each([0.1, 2])('teardown releases immediately after %s seconds even under live control', seconds => {
    const h = setup(); h.base.click('auto'); h.base.press();
    h.sceneButtonManager.update(seconds); h.base.liveControlled = true;
    h.base.releaseForTeardown();
    expect(h.value()).toBe(false); expect(h.base.active).toBe(false);
    expect(h.base.held).toBe(false); expect(h.base.timerRemaining).toBe(0);
    expect(h.base.pulseDeadline(seconds)).toBeNull();
    expect(h.base.cap!.isLit).toBe(false);
    const writes = vi.fn(); h.signalStore.observeWrites(writes);
    h.base.releaseForTeardown(); h.base.release(); h.sceneButtonManager.update(2);
    expect(writes).not.toHaveBeenCalled();
  });

  it('teardown also releases an already released press with a pending minimum pulse', () => {
    const h = setup(); h.base.press(); h.sceneButtonManager.update(0.1);
    h.base.release(); expect(h.base.held).toBe(false); expect(h.value()).toBe(true);
    h.base.liveControlled = true; h.base.releaseForTeardown();
    expect(h.value()).toBe(false); expect(h.base.timerRemaining).toBe(0);
    expect(h.base.pulseDeadline(0.1)).toBeNull();
  });

  it('leaves toggles on the click path', () => {
    const h = setup(); h.base.isToggle = true;
    expect(h.base.press()).toBe(false); expect(h.base.held).toBe(false);
    expect(h.value()).toBe(false); h.base.click(); expect(h.value()).toBe(true);
    expect(h.base.press()).toBe(false); h.base.release(); expect(h.value()).toBe(true);
    h.base.click(); expect(h.value()).toBe(false);
  });

  it.each([false, true])('preserves a latched toggle on teardown (NC=%s)', inverted => {
    const h = setup();
    h.base.isToggle = true;
    h.base.invertSignal = inverted;
    h.base.setStateSignal(PATHS.automaticButtonSignal);
    h.base.click();
    expect(h.base.active).toBe(true);
    expect(h.value()).toBe(!inverted);
    const writes = vi.fn(); h.signalStore.observeWrites(writes);
    h.base.releaseForTeardown();
    expect(h.base.active).toBe(true);
    expect(h.value()).toBe(!inverted);
    expect(writes).not.toHaveBeenCalled();
  });

  it('respects a synchronous signal release during press', () => {
    const h = setup();
    h.signalStore.subscribeByPath(PATHS.automaticButtonSignal, value => {
      if (value) h.signalStore.setByPath(PATHS.automaticButtonSignal, false);
    });
    expect(h.base.press()).toBe(true);
    expect(h.base.held).toBe(false);
    expect(h.base.active).toBe(false);
    expect(h.base.timerRemaining).toBe(0);
    expect(h.base.pulseDeadline(0)).toBeNull();
    expect(h.value()).toBe(false);
  });

  it('inverts both momentary edges for NC signals', () => {
    const h = setup(); h.base.invertSignal = true;
    h.base.setStateSignal(PATHS.automaticButtonSignal);
    expect(h.value()).toBe(true);
    h.base.press(); expect(h.value()).toBe(false);
    h.sceneButtonManager.update(2); h.base.release(); expect(h.value()).toBe(true);
  });

  it('writes both operator edges through a bound slot while live controlled', () => {
    const h = setup();
    const channel = h.signalStore.nameForPath(PATHS.automaticButtonSignal)!;
    const slot = makeSlotId('demo', PATHS.pushWrapper, 'PushButton3D', 'stateSignal');
    registerSlotChannel(slot, makeSignalChannelId(channel)); claimBound(slot);
    h.base.liveControlled = true;
    h.base.press(); expect(h.value()).toBe(true);
    h.sceneButtonManager.update(2); h.base.release(); expect(h.value()).toBe(false);
  });

  it('clears held on a remote release without a later redundant write', () => {
    const h = setup(); h.base.press();
    h.signalStore.setByPath(PATHS.automaticButtonSignal, false);
    expect(h.base.held).toBe(false); expect(h.base.active).toBe(false);
    expect(h.base.pulseDeadline(0)).toBeNull();
    const writes = vi.fn(); h.signalStore.observeWrites(writes);
    h.base.release(); h.sceneButtonManager.update(2);
    expect(writes).not.toHaveBeenCalled();
  });

  it.each(['resetButton', 'dispose'] as const)('clears held and timers on %s', action => {
    const h = setup(); h.base.press(); h.base[action]();
    expect(h.base.held).toBe(false); expect(h.base.timerRemaining).toBe(0);
    expect(h.base.pulseDeadline(0)).toBeNull();
  });

  it('keeps programmatic and onClick interactions as timed pulses', () => {
    const h = setup();
    for (const click of [() => h.base.click(), () => h.base.onClick()]) {
      click(); expect(h.base.held).toBe(false); expect(h.value()).toBe(true);
      h.sceneButtonManager.update(0.6); expect(h.value()).toBe(false);
    }
  });
});
