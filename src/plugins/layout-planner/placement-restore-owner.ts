// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { Object3D } from 'three';
import type { LayoutPlannerPlugin } from './index';
import type { PlacementsSnapshot } from '../../core/rv-shared-types';
import { isGitHubCatalogUrl, type PlacedComponent } from './rv-layout-store';
import type { PlacementRef } from '../../core/engine/rv-placement-instancer';
import { OpenSupersededError } from '../../core/engine/rv-document-open';
import { LoadAbortedError } from '../../core/engine/rv-scene-loader';
import { refOfRecord } from './placement-restore-identity';
import { waitForCloudReady as plWaitForCloudReady, isProjectDocumentId } from './planner-persistence';
import { isQualifiedRef } from '../../core/library/library-origin';

/** Release only the losing attempt's materialised instance through its owner. */
export function assertPlacementOwner(
  current?: () => boolean, instancer?: { release(root: Object3D): boolean }, node?: Object3D | null,
): void {
  if (!current || current()) return;
  if (node) { instancer?.release(node); node.removeFromParent(); }
  throw new OpenSupersededError('placement restoration');
}

  /** Internal: shared restore path for placements (called by both the
   *  legacy applyLayoutFile and the new applyPlacements entry points).
   *
   *  Resolution order per placement:
   *   1. saved glbUrl, IF it's still a stable URL (not blob:)
   *   2. current catalog entry's glbUrl (looked up by catalogId), IF non-blob
   *   3. for `unity-cloud:` assets — re-download fresh via cloud extension
   *   4. anything else (the saved URL even if blob:) — almost certainly fails
   *      and we log a clear warning.
   */
export async function restoreOwnedPlacements(this: LayoutPlannerPlugin, snap: PlacementsSnapshot, current?: () => boolean): Promise<void> {
    const check = () => assertPlacementOwner(current);
    check();
    this['_clearPlaced']();

    // Add referenced catalogs to the planner — addCatalog is idempotent on
    // the same URL so this is safe even if some are already loaded. GitHub
    // catalogs are opt-in only: a restored scene must NOT auto-scan GitHub
    // (placements that referenced it stay unresolved until the user re-adds
    // the GitHub library manually via the GitHub tab).
    for (const url of snap.catalogUrls) {
      if (isGitHubCatalogUrl(url)) continue;
      if (!this.store.getSnapshot().catalogUrls.includes(url)) {
        // Read-compat only (§2.6.3): a legacy scene's list is applied
        // additively with a non-persisting origin and never written back.
        this.store.addCatalog(url, 'config').catch(() => {});
      }
    }

    // Wait for the boot-time catalog load to finish (or fail). After this,
    // per-placement re-resolution has the freshest in-memory catalog state.
    await this['_catalogsLoaded'];
    check();

    // Wait for any in-flight Asset Manager connections too if our placements
    // include cloud assets. The cloud connection populates `assets[]` async
    // after auth + listing complete; without this wait the cloud-download
    // fallback in `_resolvePlacementUrl` returns null on first call.
    const cloud = this['_extension']?.cloudStore ?? null;
    const hasCloudAssets = snap.placements.some(c => c.catalogId.startsWith('unity-cloud:'));
    if (cloud && hasCloudAssets) {
      await plWaitForCloudReady(cloud);
      check();
    }

    // Resolve each placement to its best-available URL. Cloud download
    // is async so this is a sequenced loop, not a map.
    const resolved: { comp: PlacedComponent; url: string | null; isSplat: boolean }[] = [];
    for (const comp of snap.placements) {
      const url = await this['_resolvePlacementUrl'](comp);
      check();
      resolved.push({ comp, url, isSplat: !!comp.splatUrl });
    }

    // Pre-fetch distinct GLBs in parallel (skip splats), then place sequentially.
    //
    // The partition is by PLACEMENT KIND, not by URL (plan-723 F5): a project
    // document has no stable URL to key on, so it warms under its stable cache
    // key instead. Warming it under the volatile blob URL would be worse than
    // not warming it at all — the sequential pass below would miss the cache
    // and decode the same asset a second time.
    const warmable = resolved.filter(r => !r.isSplat && r.url != null);
    const warmRefs = new Map<string, PlacementRef>();
    const warmScope = this['_documentScope']();
    for (const r of warmable) {
      const ref: PlacementRef = refOfRecord(r.comp, r.url as string);
      const source = this['_placements'].sourceOf(ref, warmScope);
      if (source && !warmRefs.has(source.key)) warmRefs.set(source.key, ref);
    }
    // Warms the BASE bake; a parametric record bakes its variant in `_loadPlacementGeometry`.
    await Promise.all([...warmRefs.values()].map(ref => this['_placements'].resolveBaked(ref, { scope: warmScope }).catch(() => null)));
    check();
    // Per-item `try/catch` is FAILURE ISOLATION, not placement code: without
    // it a single rejected promise aborts the whole restore loop and every
    // later placement silently disappears. It stays here even though the
    // placement body itself moved into `_buildPlacementFromRecord`.
    for (const { comp, url, isSplat } of resolved) {
      try {
        // Dedup: SceneStore op replay (loadScene Phase 4) and the planner's
        // own legacy autosave restore (_loadCatalogs) can both run on a
        // single boot. _addPlacedToScene overwrites _objectMap but leaves
        // the prior clone in the scene tree — without this guard the same
        // component would render twice.
        if (this['_objectMap'].has(comp.id)) continue;
        // Virtual DES placements have no source url and never will:
        // `resolvePlacementUrl` has no virtual branch, so it returns null for
        // them. Let those through to the helper (which builds the gizmo from
        // the catalog entry); everything else keeps the warn-and-skip.
        // Without this, a duplicated virtual component vanished on the next
        // reload — see plan-376 F7c.
        const isVirtual = this['_findCatalogEntryById'](comp.catalogId)?.virtual === true;
        if (!url && !isVirtual) {
          console.warn(
            `[LayoutPlanner] Cannot restore "${comp.label}" (${comp.catalogId}): ` +
            'no source URL could be resolved. ' +
            'Re-add the source catalog (or sign in to Asset Manager) to recover.',
          );
          continue;
        }

        const node = await this['_buildPlacementFromRecord'](comp, url ?? undefined, undefined, undefined, undefined, current);
        assertPlacementOwner(current, this['_placements'], node);
        if (!node) continue;

        // Mirror a rebased / re-downloaded url back onto the record. Only for
        // GLB placements, exactly as before — the splat branch never did this.
        // (Its effect is overwritten by the `setComponents` below; kept as a
        // deliberate non-change rather than a silent omission.)
        //
        // Project placements are excluded: their `url` is the liveness marker,
        // not an address, and writing it into `glbUrl` would persist a string
        // no loader can read.
        if (!isSplat && url && url !== comp.glbUrl
            && !isProjectDocumentId(comp.catalogId) && !isQualifiedRef(comp)) {
          this.store.updateGlbUrl(comp.id, url);
        }
      } catch (e) {
        if (e instanceof LoadAbortedError) throw e;
        check();
        console.warn(`[LayoutPlanner] Failed to restore ${comp.label}: ${e}`);
      }
    }

    check();
    this.store.setComponents(snap.placements);
    check();
    if (snap.gridSizeMm !== undefined && snap.gridSizeMm > 0) this.setGridSize(snap.gridSizeMm);

    // All placements are now in the scene with their saved transforms and their
    // snap points re-scanned — reconstruct the snap-point connection graph from
    // geometry so chained assemblies survive reload.
    check();
    this['_rebuildSnapPairings']();

    check();
    this.store.autoSave();
    // Hierarchy browser caches the editable-node list; bulk restore mutates
    // the scene without going through any of the per-placement code paths
    // that emit the refresh, so we have to do it ourselves here. Without
    // this, the planner objects render in the 3D view but stay invisible
    // in the hierarchy until any other action triggers a refresh.
    check();
    this['_refreshHierarchy']();
    if (this['_viewer']) this['_viewer'].markRenderDirty();
  }

