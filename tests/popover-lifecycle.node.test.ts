// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { afterEach, expect, it, vi } from 'vitest';
import { popoverContentRegistry, popoverStore } from '../src/core/hmi/popover-store';
const releases: Array<() => void> = [];
afterEach(() => { releases.splice(0).reverse().forEach(off => off()); popoverStore.hide(); });

it('releases an open owner registration, closes exactly once, and can reactivate', () => {
  const owner = {}, Content = () => null, onClose = vi.fn();
  const off = popoverContentRegistry.register('lifecycle', Content, { owner }); releases.push(off);
  popoverStore.show({ id: 'lifecycle', anchor: 'toolbar', onClose });
  expect(popoverContentRegistry.get('lifecycle')).toBe(Content);
  off(); off();
  expect(popoverStore.getSnapshot()).toBeNull();
  expect(popoverContentRegistry.get('lifecycle')).toBeNull(); expect(onClose).toHaveBeenCalledOnce();
  const next = popoverContentRegistry.register('lifecycle', Content, { owner }); releases.push(next);
  expect(popoverContentRegistry.get('lifecycle')).toBe(Content);
  next(); expect(popoverContentRegistry.get('lifecycle')).toBeNull();
});
it('does not let an old owner tear down its replacement or another open popover', () => {
  const old = popoverContentRegistry.register('lifecycle', () => null, { owner: {} }); releases.push(old);
  const Content = () => null;
  releases.push(popoverContentRegistry.register('lifecycle', Content, { owner: {} }));
  popoverStore.show({ id: 'unrelated', anchor: 'toolbar' });
  old(); expect(popoverContentRegistry.get('lifecycle')).toBe(Content);
  expect(popoverStore.getSnapshot()?.id).toBe('unrelated');
});
