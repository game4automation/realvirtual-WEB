// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import { afterEach, describe, expect, it, vi } from 'vitest';
import { Object3D } from 'three';
import type { PickCandidate } from '../src/core/engine/rv-raycast-manager';
import { ContextMenuStore } from '../src/core/hmi/context-menu-store';
import { FeatureLoader } from '../src/core/rv-feature-loader';
import type { RVViewer } from '../src/core/rv-viewer';
import { activate } from '../src/features/select-other.body';
import { defineSelectOtherFeature } from '../src/features/select-other.register';

const gate = 'selection.selectOther';
const pos = { x: 25, y: 30 };
function candidate(name: string, rank: number): PickCandidate {
  const node = new Object3D();
  node.name = name;
  return { node, path: 'Assembly/' + name, name, types: ['Drive'], distance: rank / 2, rank };
}

function fixture() {
  vi.stubGlobal('__RV_RELEASED_GATES__', [gate]);
  const menu = new ContextMenuStore();
  const picker = { hoverPreviewActive: false, holdHover: true };
  const highlighter = { highlight: vi.fn(), clear: vi.fn() };
  const use = vi.fn();
  const viewer = { contextMenu: menu, getPlugin: () => undefined, use, raycastManager: picker, highlighter } as unknown as RVViewer;
  activate(viewer);
  const front = candidate('Cover', 1), back = candidate('Rod', 2);
  const target = { ...front, extras: {}, pickCandidates: [front, back] };
  return { menu, picker, highlighter, target, back, front, viewer, use };
}

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe('Select other registration and menu lifecycle', () => {
  it('suppresses the feature, enumeration, fallback and menu item behind the same release gate', () => {
    const { menu, target, back, viewer, use } = fixture();
    const loader = new FeatureLoader(null);
    defineSelectOtherFeature(loader);
    expect(loader.statuses().find(s => s.id === 'select-other')?.activation).toEqual(['scene:ready']);
    expect(menu.wantsPickCandidates).toBe(true);
    vi.stubGlobal('__RV_RELEASED_GATES__', []);
    const closed = new FeatureLoader(null);
    defineSelectOtherFeature(closed);
    expect(closed.statuses().some(s => s.id === 'select-other')).toBe(false);
    expect(activate(viewer)).toBe(false);
    expect(use).toHaveBeenCalledTimes(1);
    expect(menu.wantsPickCandidates).toBe(false);
    expect(menu.openCandidates(pos, [back])).toBe(false);
    menu.open(pos, target);
    expect(menu.getSnapshot().open).toBe(false);
  });

  it('drops empty and same-node lists, binds a lone alternative by canonical path', () => {
    const { menu, target, front, back } = fixture();
    for (const pickCandidates of [undefined, [], [front]]) {
      expect(menu.open(pos, { ...target, pickCandidates })).toBe(false);
      expect(menu.getSnapshot().open).toBe(false);
    }
    menu.open(pos, { ...target, pickCandidates: [back] });
    const row = menu.getSnapshot().items[0].children![0];
    expect(row.resolvedLabel).toBe('2 · Rod · Drive · 1.000 m');
    expect(row.command?.id).toBe('selection.select');
    expect(row.command?.args(target)).toEqual({ path: back.path });
    expect(row.action).toBeUndefined();
  });

  it('never evaluates another registration for a blocker, even with one candidate', () => {
    const { menu, back, highlighter, picker } = fixture();
    const condition = vi.fn(() => true);
    menu.register({ pluginId: 'other', items: [{ id: 'other', label: 'Other', condition }] });
    expect(menu.openCandidates(pos, [])).toBe(false);
    expect(menu.openCandidates(pos, [back])).toBe(true);
    const { items, target } = menu.getSnapshot();
    expect(condition).not.toHaveBeenCalled();
    expect(items.map(i => i.id)).toEqual(['select-other']);
    expect(target?.node).toBe(back.node);
    expect(target?.path).toBe(back.path);
    menu.preview(items[0].children![0]);
    menu.endPreview();
    expect(highlighter.clear).toHaveBeenCalledOnce();
    expect(picker.hoverPreviewActive).toBe(false);
  });

  it.each(['candidates', 'other', 'explicit'])('releases an active preview before switching to %s and closing', next => {
    const { menu, picker, highlighter, target, back } = fixture();
    let highlighted: Object3D | null = null;
    highlighter.highlight.mockImplementation((node: Object3D) => { highlighted = node; });
    highlighter.clear.mockImplementation(() => { highlighted = null; });
    const check = (node: Object3D | null) => {
      expect(highlighted).toBe(node);
      expect(picker.holdHover).toBe(!!node);
      expect(picker.hoverPreviewActive).toBe(!!node);
    };
    expect(menu.open(pos, target)).toBe(true);
    const row = menu.getSnapshot().items[0].children![1];
    const onLeave = row.onPreviewLeave!;
    const leave = vi.fn();
    row.onPreviewLeave = () => { leave(menu.getSnapshot().target); onLeave(); };
    menu.preview(row);
    check(back.node);
    const other = { ...back, extras: {} };
    const items = [{ id: 'other', label: 'Other' }];
    menu.register({ pluginId: 'other', items });
    expect(menu.openItems(pos, other, [])).toBe(false);
    check(back.node);
    if (next === 'candidates') expect(menu.openCandidates(pos, [back])).toBe(true);
    else if (next === 'other') expect(menu.open(pos, other)).toBe(true);
    else expect(menu.openItems(pos, other, items)).toBe(true);
    check(null);
    expect(leave).toHaveBeenCalledOnce();
    expect(leave).toHaveBeenCalledWith(target);
    menu.close();
    check(null);
  });

  it('keeps hover unchanged on failed enter and allows retrying the same row', () => {
    const { menu, back, highlighter, picker } = fixture();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    picker.holdHover = false;
    menu.openCandidates(pos, [back]);
    const row = menu.getSnapshot().items[0].children![0];
    highlighter.highlight.mockImplementationOnce(() => { throw new Error('enter'); });
    menu.preview(row);
    expect(picker).toEqual({ holdHover: false, hoverPreviewActive: false });
    expect(warn).toHaveBeenCalledOnce();
    menu.preview(row);
    expect(picker).toEqual({ holdHover: true, hoverPreviewActive: true });
    menu.close();
    expect(picker).toEqual({ holdHover: false, hoverPreviewActive: false });
  });

  it.each(['leave', 'dispose', 'clear'])('isolates a throwing %s callback and still notifies subscribers', exit => {
    const { menu, target, highlighter, picker, use, back } = fixture();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    if (exit === 'dispose') menu.openCandidates(pos, [back]);
    else menu.open(pos, target);
    menu.preview(menu.getSnapshot().items[0].children![0]);
    const notify = vi.fn();
    menu.subscribe(notify);
    const fail = () => { throw new Error(exit); };
    if (exit === 'leave') highlighter.highlight.mockImplementationOnce(fail);
    else highlighter.clear.mockImplementationOnce(fail);
    if (exit === 'dispose') use.mock.calls[0][0].dispose();
    else menu.close();
    expect(notify).toHaveBeenCalledOnce();
    expect(menu.getSnapshot().open).toBe(false);
    expect(picker).toEqual({ holdHover: false, hoverPreviewActive: false });
    expect(warn).toHaveBeenCalledOnce();
    if (exit === 'dispose') expect(menu.wantsPickCandidates).toBe(false);
  });

  it('releases the restored highlight when the model closes after leaving a row', () => {
    const { menu, target, highlighter, picker } = fixture();
    menu.open(pos, target);
    menu.preview(menu.getSnapshot().items[0].children![1]);
    menu.endPreview();
    expect(picker.holdHover).toBe(true);
    menu.close();
    expect(picker.holdHover).toBe(false);
    expect(highlighter.clear).toHaveBeenCalledOnce();
  });

  it('pairs enter/leave across overlapping focus, replacement, close and owner release', () => {
    const { menu, target, front, back, highlighter, picker, use } = fixture();
    menu.open(pos, target);
    const [a, b] = menu.getSnapshot().items[0].children!;
    menu.preview(a);
    menu.preview(a);
    expect(highlighter.highlight).toHaveBeenCalledOnce();
    menu.preview(b);
    menu.endPreview(a);
    expect(picker.hoverPreviewActive).toBe(true);
    expect(highlighter.highlight).toHaveBeenLastCalledWith(back.node, false, expect.objectContaining({ visual: 'overlay' }));
    menu.endPreview(b);
    expect(highlighter.highlight).toHaveBeenLastCalledWith(front.node, false, { includeChildDrives: false });
    expect(picker.hoverPreviewActive).toBe(false);
    menu.preview(b);
    menu.open(pos, { ...target });
    expect(picker.hoverPreviewActive).toBe(false);
    menu.preview(menu.getSnapshot().items[0].children![0]);
    menu.close();
    expect(picker.holdHover).toBe(false);
    expect(highlighter.clear).toHaveBeenCalledOnce();
    const owner = use.mock.calls[0][0];
    owner.onDeactivate();
    expect(menu.wantsPickCandidates).toBe(false);
    owner.onActivate();
    menu.open(pos, target);
    menu.preview(menu.getSnapshot().items[0].children![1]);
    owner.dispose();
    expect(menu.getSnapshot().open).toBe(false);
    expect(menu.wantsPickCandidates).toBe(false);
    expect(picker.hoverPreviewActive).toBe(false);
    expect(highlighter.clear).toHaveBeenCalledTimes(2);
  });
});
