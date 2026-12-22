// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  reserveUsageGate, settleUsageGate, isUsageLocked, whenUsageGranted,
  attachUsageViewer, USAGE_GATE_ROOT_ATTR, showUsageGateError,
  releaseInteraction, whenInteractionReleased, isInteractionLocked,
} from '../src/core/hmi/usage-gate';

const nodes: Element[] = [];
function node(gate = false): HTMLDivElement {
  const el = document.createElement('div');
  if (gate) el.setAttribute(USAGE_GATE_ROOT_ATTR, '');
  document.body.append(el);
  nodes.push(el);
  return el;
}
function lock(): void {
  Object.defineProperty(navigator, 'webdriver', { configurable: true, value: false });
  reserveUsageGate();
}
function key(type: string, value: string, repeat = false, shiftKey = false): KeyboardEvent {
  const event = new KeyboardEvent(type, { key: value, repeat, shiftKey, bubbles: true, cancelable: true });
  (document.activeElement ?? window).dispatchEvent(event);
  return event;
}
afterEach(() => {
  settleUsageGate();
  attachUsageViewer({ setSimulationPaused: () => {} });
  nodes.splice(0).forEach(el => el.remove());
  delete (navigator as unknown as Record<string, unknown>).webdriver;
  vi.restoreAllMocks();
});

describe('usage enforcement (plan-2299)', () => {
  it('webdriver stays idle: no inert, pause reason or storage writes', async () => {
    const background = node();
    const pause = vi.fn();
    const local = vi.spyOn(Storage.prototype, 'setItem');
    Object.defineProperty(navigator, 'webdriver', { configurable: true, value: true });
    reserveUsageGate();
    attachUsageViewer({ setSimulationPaused: pause });
    await whenUsageGranted();
    expect(isUsageLocked()).toBe(false);
    expect((window as unknown as { __rvUsageGate: { state: string } }).__rvUsageGate.state).toBe('idle');
    expect(background.hasAttribute('inert')).toBe(false);
    expect(pause).not.toHaveBeenCalled();
    expect(local).not.toHaveBeenCalled();
  });

  it('unreserved usage resolves immediately', async () => {
    await whenUsageGranted();
    expect(isUsageLocked()).toBe(false);
  });

  it('blocks later capture handlers and all background input, but permits gate clicks', async () => {
    const background = node();
    const root = node(true);
    const button = document.createElement('button');
    root.append(button);
    lock();
    const capture = vi.fn();
    window.addEventListener('keydown', capture, true);
    try {
      expect(key('keydown', ' ').defaultPrevented).toBe(true);
      expect(capture).not.toHaveBeenCalled();
      for (const type of ['pointerdown', 'click', 'wheel', 'touchstart', 'contextmenu', 'change', 'paste', 'copy', 'cut', 'drop']) {
        const cb = vi.fn();
        background.addEventListener(type, cb);
        const event = new Event(type, { bubbles: true, cancelable: true });
        background.dispatchEvent(event);
        expect(event.defaultPrevented, type).toBe(true);
        expect(cb, type).not.toHaveBeenCalled();
      }
      const clicked = vi.fn();
      button.onclick = clicked;
      button.click();
      expect(clicked).toHaveBeenCalledTimes(1);
    } finally { window.removeEventListener('keydown', capture, true); }
  });

  it.each(['Enter', ' '])('activates %s only on matching keyup, ignores repeat and never activates the next dialog', async value => {
    const root = node(true);
    const button = document.createElement('button');
    root.append(button);
    lock();
    button.focus();
    const clicked = vi.fn(() => {
      const nextRoot = node(true);
      const nextButton = document.createElement('button');
      nextRoot.append(nextButton);
      nextButton.onclick = nextClicked;
      nextButton.focus();
    });
    const nextClicked = vi.fn();
    button.onclick = clicked;
    key('keydown', value);
    key('keydown', value, true);
    key('keypress', value);
    expect(clicked).not.toHaveBeenCalled();
    key('keyup', value);
    key('keyup', value);
    key('keydown', value, true);
    key('keyup', value);
    expect(clicked).toHaveBeenCalledTimes(1);
    expect(nextClicked).not.toHaveBeenCalled();
    key('keydown', value);
    key('keyup', value);
    expect(nextClicked).toHaveBeenCalledTimes(1);
  });

  it('traps Tab in the top root; Escape and root changes cannot accept', () => {
    const root = node(true);
    root.innerHTML = '<button>A</button><button>B</button>';
    lock();
    const [a, b] = root.querySelectorAll('button');
    b.focus();
    key('keydown', 'Tab');
    expect(document.activeElement).toBe(a);
    key('keydown', 'Tab', false, true);
    expect(document.activeElement).toBe(b);
    const click = vi.fn();
    b.onclick = click;
    key('keydown', 'Escape'); key('keyup', 'Escape');
    expect(click).not.toHaveBeenCalled();
    key('keydown', 'Enter');
    const next = node(true);
    next.innerHTML = '<button>Next</button>';
    const nextButton = next.querySelector('button')!;
    nextButton.onclick = click;
    nextButton.focus();
    key('keyup', 'Enter');
    expect(click).not.toHaveBeenCalled();
  });

  it('makes later body children inert and restores exactly its own attributes', async () => {
    const existing = node(); existing.setAttribute('inert', '');
    const background = node();
    const root = node(true);
    lock();
    const late = node();
    await Promise.resolve();
    expect(late.hasAttribute('inert')).toBe(true);
    expect(root.hasAttribute('inert')).toBe(false);
    settleUsageGate();
    expect(existing.hasAttribute('inert')).toBe(true);
    expect(background.hasAttribute('inert')).toBe(false);
    expect(late.hasAttribute('inert')).toBe(false);
  });

  it('holds the viewer and promise until release and never writes storage', async () => {
    const write = vi.spyOn(Storage.prototype, 'setItem');
    const pause = vi.fn();
    lock();
    attachUsageViewer({ setSimulationPaused: pause });
    const probe = (window as unknown as { __rvUsageGate: { readonly state: string } }).__rvUsageGate;
    expect(Reflect.set(probe, 'state', 'granted')).toBe(false);
    expect(isUsageLocked()).toBe(true);
    let ready = false;
    void whenUsageGranted().then(() => { ready = true; });
    await Promise.resolve();
    expect(ready).toBe(false);
    expect(pause).toHaveBeenCalledWith('usage-gate', true);
    settleUsageGate();
    await whenUsageGranted();
    expect(ready).toBe(true);
    expect(pause).toHaveBeenLastCalledWith('usage-gate', false);
    expect(write).not.toHaveBeenCalled();
  });

  it('fails closed with an accessible reload control', () => {
    lock();
    showUsageGateError();
    const root = document.querySelector(`[${USAGE_GATE_ROOT_ATTR}]`)!;
    nodes.push(root);
    expect(isUsageLocked()).toBe(true);
    expect(root.textContent).toContain('Please reload.');
    expect(root.querySelector('button')?.textContent).toBe('Reload');
  });
});

it('releases interaction without granting terms, including input, inert and simulation pause', async () => {
  const background = node();
  const pause = vi.fn();
  lock();
  attachUsageViewer({ setSimulationPaused: pause });
  let accepted = false;
  void whenUsageGranted().then(() => { accepted = true; });
  releaseInteraction();
  await whenInteractionReleased();
  expect(isInteractionLocked()).toBe(false);
  expect(isUsageLocked()).toBe(true);
  expect(accepted).toBe(false);
  expect(background.hasAttribute('inert')).toBe(false);
  expect(key('keydown', 'x').defaultPrevented).toBe(false);
  expect(pause).toHaveBeenLastCalledWith('usage-gate', false);
  expect(document.querySelector('[data-rv-usage-gate]')).toBeNull();
});
