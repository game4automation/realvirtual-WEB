// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

// plan-2620 P3: presence display. A ghost per other participant (cone in view direction + name
// tag in the participant colour) on the overlay layer that never picks (bake-picking 15/18,
// plugins 8); other participants' selections as emphasis in their colour through the plugin's
// overlay channels with a label beside the part; several on one part: the outline of the last
// marker, a label with all names; the own selection is untouched; dispose releases all (plugins 4).
import { describe, expect, it, vi } from 'vitest';
import { Group, Mesh, Object3D, Raycaster, Scene, Vector3 } from 'three';
import { DEFAULT_SELECTION_STYLE } from '../src/core/engine/rv-highlight-manager';
import { HIGHLIGHT_OVERLAY_LAYER } from '../src/core/engine/rv-group-registry';
import { isPickableMesh } from '../src/core/engine/rv-pick-utils';
import { labelContractViolations } from '../src/core/engine/rv-label-sprite';
import { MuPresenceView, PRESENCE_CHANNEL_PREFIX, PRESENCE_HOST_COLOR } from '../src/core/multiuser/rv-mu-presence-view';
import type { PresenceParticipant, PresenceSnapshot } from '../src/core/multiuser/rv-mu-presence';

function fixture() {
  const scene = new Scene();
  const root = new Group();
  scene.add(root);
  const emphasized = new Map<string, { nodes: readonly (string | Object3D)[]; color?: number }>();
  const overlay = {
    scene: root,
    emphasize: vi.fn((targets: readonly (string | Object3D)[] | null, channel = 'default', opts?: { color?: number }) => {
      if (targets && targets.length) emphasized.set(channel, { nodes: targets, color: opts?.color }); else emphasized.delete(channel);
    }),
    markDirty: vi.fn(),
  };
  const parts = new Map<string, Object3D>([['#a', new Object3D()], ['#b', new Object3D()]]);
  for (const node of parts.values()) scene.add(node);
  const view = new MuPresenceView(overlay, address => parts.get(address));
  const participants = new Map<string, PresenceParticipant>();
  const snapshot: { participants: Map<string, PresenceParticipant>; poseVersion: number; selectionVersion: number } = {
    participants, poseVersion: 0, selectionVersion: 0,
  };
  const typed: PresenceSnapshot = snapshot; void typed;
  const add = (p: Partial<PresenceParticipant> & { id: string }) => {
    participants.set(p.id, { name: p.id, color: '#e53935', role: 'follower', selection: [], rev: 0, stamp: 0, ...p });
    snapshot.poseVersion++; snapshot.selectionVersion++;
  };
  return { scene, root, overlay, emphasized, parts, view, snapshot, participants, add };
}

describe('presence view (plan-2620 P3)', () => {
  it('the host colour is the existing standard selection blue', () => {
    expect(PRESENCE_HOST_COLOR).toBe('#' + DEFAULT_SELECTION_STYLE.overlayColor.toString(16).padStart(6, '0'));
  });

  it('a ghost appears, follows with lerp, never picks, and disappears on leave', () => {
    const f = fixture();
    f.add({ id: 'self', pose: { pos: [9, 9, 9], dir: [1, 0, 0] } });
    f.add({ id: 'g1', name: 'Vincent', color: '#43a047', pose: { pos: [1, 2, 3], dir: [0, 0, 1] } });
    f.view.update(f.snapshot, 'self', 1 / 60);
    expect(f.view.ghostCount).toBe(1); // never oneself
    const ghost = f.view.ghost('g1')!;
    expect(ghost.group.position.toArray()).toEqual([1, 2, 3]);
    expect(ghost.cone.layers.isEnabled(HIGHLIGHT_OVERLAY_LAYER)).toBe(true);
    expect(ghost.cone.layers.isEnabled(0)).toBe(false);
    expect(isPickableMesh(ghost.cone as Mesh)).toBe(false);
    expect(ghost.material.color.getHexString()).toBe('43a047');
    expect(labelContractViolations(f.root)).toEqual([]);
    // A ray straight through the cone finds nothing.
    f.scene.updateMatrixWorld(true);
    const ray = new Raycaster(new Vector3(1, 2, -5), new Vector3(0, 0, 1));
    ray.layers.enableAll();
    expect(ray.intersectObject(f.root, true)).toHaveLength(0);
    // The cone points along the view direction.
    const tip = new Vector3(0, 0, 1).applyQuaternion(ghost.pivot.quaternion);
    expect(tip.z).toBeCloseTo(1, 5);
    // Follows: moves part of the way per frame, then arrives.
    f.participants.get('g1')!.pose = { pos: [5, 2, 3], dir: [0, 0, 1] }; f.snapshot.poseVersion++;
    expect(f.view.update(f.snapshot, 'self', 1 / 60)).toBe(true);
    const x = ghost.group.position.x;
    expect(x).toBeGreaterThan(1); expect(x).toBeLessThan(5);
    for (let i = 0; i < 200; i++) f.view.update(f.snapshot, 'self', 1 / 60);
    expect(ghost.group.position.x).toBeCloseTo(5, 3);
    // Leave: ghost and its resources go.
    const dispose = vi.spyOn(ghost.material, 'dispose');
    f.participants.delete('g1'); f.snapshot.poseVersion++; f.snapshot.selectionVersion++;
    f.view.update(f.snapshot, 'self', 1 / 60);
    expect(f.view.ghostCount).toBe(0);
    expect(dispose).toHaveBeenCalled();
    expect(ghost.group.parent).toBeNull();
  });

  it('foreign selections in the participant colour with a name label; the last marker owns the outline', () => {
    const f = fixture();
    f.add({ id: 'self', selection: ['#b'], stamp: 9 }); // own selection: never drawn as presence
    f.add({ id: 'g1', name: 'Vincent', color: '#43a047', selection: ['#a'], rev: 1, stamp: 1 });
    f.add({ id: 'g2', name: 'Anna', color: '#fb8c00', selection: ['#a', '#unknown'], rev: 1, stamp: 2 });
    f.view.update(f.snapshot, 'self', 1 / 60);
    // #a: Anna marked last -> her colour; the label lists both, latest first. #unknown: dropped.
    expect([...f.emphasized.keys()]).toEqual([PRESENCE_CHANNEL_PREFIX + 'g2']);
    expect(f.emphasized.get(PRESENCE_CHANNEL_PREFIX + 'g2')).toEqual({ nodes: [f.parts.get('#a')], color: 0xfb8c00 });
    const label = f.view.selectionLabel('#a')!;
    expect(label.label?.sprite.userData.presenceKey).toBe('Anna, Vincent|#fb8c00');
    expect(f.view.selectionLabel('#b')).toBeUndefined();
    expect(f.view.selectionLabel('#unknown')).toBeUndefined();
    expect(labelContractViolations(f.root)).toEqual([]);
    // Vincent re-marks #a later: the outline moves to his colour, Anna's channel is released.
    f.participants.get('g1')!.stamp = 3; f.snapshot.selectionVersion++;
    f.view.update(f.snapshot, 'self', 1 / 60);
    expect(f.emphasized.get(PRESENCE_CHANNEL_PREFIX + 'g1')?.color).toBe(0x43a047);
    expect(f.emphasized.has(PRESENCE_CHANNEL_PREFIX + 'g2')).toBe(false);
    // Highlights are recomputed only when the selection snapshot changed.
    const calls = f.overlay.emphasize.mock.calls.length;
    f.snapshot.poseVersion++;
    f.view.update(f.snapshot, 'self', 1 / 60);
    expect(f.overlay.emphasize.mock.calls.length).toBe(calls);
  });

  it('dispose releases ghosts, labels and every emphasis channel', () => {
    const f = fixture();
    f.add({ id: 'g1', pose: { pos: [0, 0, 0], dir: [0, 1, 0] }, selection: ['#a'], rev: 1, stamp: 1 });
    f.view.update(f.snapshot, undefined, 1 / 60);
    expect(f.root.children.length).toBeGreaterThan(0);
    f.view.dispose();
    expect(f.root.children).toHaveLength(0);
    expect(f.emphasized.size).toBe(0);
    expect(f.view.activeChannels).toEqual([]);
  });
});
