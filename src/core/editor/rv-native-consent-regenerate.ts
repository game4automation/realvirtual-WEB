// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import type { RVViewer } from '../rv-viewer';
import type { Object3D } from 'three';
import { getActiveAssetContext } from './active-asset-store';
import { nativeGrants } from '../project/rv-native-grants';
import { getAssetOverrides, type AssetOverrides } from '../engine/rv-asset-reference';
import { regenerateParametric, relativeFamilyPath } from './rv-parametric-regenerate';
import { recordRootOf } from '../engine/rv-placement-instancer';
import { NATIVE_VIEWER_REGENERATE_MESSAGE, reportParametricGenerationProblem } from '../engine/rv-parametric-problems';
import { savedNativeGeometryMatches } from '../engine/rv-native-saved-geometry';

/** A fresh viewer action for byte-loaded families, never a saved command closure.
 * Command-only definitions are absent from byteKeys and are never replayed here. */
export async function regenerateNativeConsentFamilies(viewer: RVViewer, openId: number, byteKeys: readonly string[]): Promise<void> {
  if (!byteKeys.length) return;
  await viewer.whenSceneReady();
  if (viewer.documentOpenId !== openId) return;
  const root = viewer.currentModelRoot;
  const definitions = nativeGrants.inspectOpening(openId).definitions.filter(d => byteKeys.includes(d.key));
  const nodes: Object3D[] = [];
  root?.traverse(node => {
    const pc = node.userData.realvirtual?.ParametricComponent;
    if (definitions.some(d => d.runtime === pc?.Runtime && d.code === pc?.Code)) nodes.push(node);
  });
  const placements = new Map<string, Object3D>();
  for (const node of nodes) {
    if (viewer.documentOpenId !== openId || viewer.currentModelRoot !== root) return;
    if (!root || relativeFamilyPath(root, node) === null) continue;
    const placement = recordRootOf(node);
    const id: unknown = placement?.userData._layoutId;
    if (typeof id === 'string' && placement) { placements.set(id, placement); continue; }
    const active = getActiveAssetContext(), path = viewer.registry?.getPathForNode(node);
    if (active?.viewer === viewer && path) await regenerateParametric({ viewer, doc: active.doc }, path, undefined, { force: true });
    else {
      const savedMatches = await savedNativeGeometryMatches(node);
      if (viewer.documentOpenId !== openId || viewer.currentModelRoot !== root) return;
      if (!savedMatches) reportParametricGenerationProblem(path ?? node.name,
        new Error(NATIVE_VIEWER_REGENERATE_MESSAGE));
    }
  }
  // Use the host's existing rematerialisation API for placed content. It goes
  // through ModelCache -> buildNativeVariant and owns replacement/disposal.
  const planner = viewer.getPlugin('layout-planner') as unknown as {
    rematerializePlacement?(id: string, overrides: AssetOverrides | null, current?: () => boolean): Promise<unknown>;
  } | undefined;
  for (const [id, placement] of placements) {
    if (viewer.documentOpenId !== openId || viewer.currentModelRoot !== root) return;
    if (planner?.rematerializePlacement) await planner.rematerializePlacement(id, getAssetOverrides(placement),
      () => viewer.documentOpenId === openId && viewer.currentModelRoot === root);
    else reportParametricGenerationProblem(placement.name,
      new Error('No placement regeneration host is available'));
  }
}
