// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { RVTransportManager } from './rv-transport-manager';
import type { RVMovingUnit } from './rv-mu';

/** Capture before a follower resets transport, or before its first pose apply.
 * Restore without the authored reset API: resetting disposes spawned loads and
 * releases grip, physics, sensor and component references. */
export function capturePreplacedState(tm: RVTransportManager): () => void {
  const mus = new Set<RVMovingUnit>();
  const collect = (mu: RVMovingUnit): void => {
    if (mus.has(mu)) return;
    mus.add(mu);
    for (const load of mu.loadedMus) collect(load);
  };
  for (const mu of tm.preplacedMUs) collect(mu);
  const states = [...mus].map(mu => {
    const node = mu.node;
    return {
      mu, parent: node.parent, position: node.position.clone(), quaternion: node.quaternion.clone(),
      scale: node.scale.clone(), matrix: node.matrix.clone(), matrixWorld: node.matrixWorld.clone(), matrixAutoUpdate: node.matrixAutoUpdate,
      matrixWorldAutoUpdate: node.matrixWorldAutoUpdate, visible: node.visible,
      marked: mu.markedForRemoval, member: tm.hasMU(mu), heldBy: mu.heldBy,
      parentBeforeGrip: mu.parentBeforeGrip, loadedOn: mu.loadedOn, loadedMus: [...mu.loadedMus],
    };
  });
  return () => {
    for (const s of states) {
      const { mu } = s, node = mu.node;
      if (s.parent) s.parent.add(node); else node.removeFromParent();
      node.position.copy(s.position); node.quaternion.copy(s.quaternion); node.scale.copy(s.scale);
      node.matrix.copy(s.matrix); node.matrixWorld.copy(s.matrixWorld); node.matrixAutoUpdate = s.matrixAutoUpdate;
      node.matrixWorldAutoUpdate = s.matrixWorldAutoUpdate; node.visible = s.visible;
      node.matrixWorldNeedsUpdate = true;
      mu.markedForRemoval = s.marked; mu.heldBy = s.heldBy; mu.parentBeforeGrip = s.parentBeforeGrip;
      mu.loadedOn = s.loadedOn; mu.loadedMus.splice(0, mu.loadedMus.length, ...s.loadedMus);
      if (s.member) tm.activateMU(mu); else tm.deactivateMU(mu);
      node.updateWorldMatrix(true, true); mu.updateAABB();
    }
  };
}
