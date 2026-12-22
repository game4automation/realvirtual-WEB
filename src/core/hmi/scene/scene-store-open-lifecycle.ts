// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { assertOwns, owns, OpenSupersededError, type DocumentOpenContext } from '../../engine/rv-document-open';
import { SceneStore } from './scene-store';
import { type RvScene, type SceneDraftDeltaTail, baseLabelOf, baseKeyOf } from './rv-scene-types';
import { getProjectStore } from '../../project/project-store';
import { isFreshLoad } from '../../engine/rv-fresh-load';
import { projectAssetRelPath, isBytesSourceUrl } from '../../project/rv-project-asset-source';
import { markLocalInputBytes } from '../../engine/rv-script-trust';

import { projectLoadTrustIntent } from '../../project/rv-project-open';
import { debug } from '../../engine/rv-debug';
import { describeDocumentRecovery } from '../../ops/rv-document-recovery';
import { componentsInBase } from './scene-component-guard';
import { nativeLifecycleHooks } from '../../project/rv-native-lifecycle-hooks';
import { setActiveSceneId } from './rv-scene-mutations';
import { sceneDocumentBase, setOpenDocumentBase } from '../../editor/active-asset-store';

type SceneGlbIo = typeof import('./rv-scene-glb-io');
type ResolvedAssetSource = NonNullable<Awaited<ReturnType<ReturnType<typeof getProjectStore>['resolveAssetSource']>>>;
function toArrayBuffer(bytes: Uint8Array): ArrayBuffer { return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer; }

export interface SceneOpenCandidate {
  context: DocumentOpenContext;
  workspace: SceneStore['_workspace'];
  slots: { draft: string; saved: string | null };
  bodyUrl?: string;
  release?: () => void;
}

export async function loadSceneOpen(
  this: SceneStore, scene: RvScene, saved: RvScene | null,
  opts: NonNullable<Parameters<SceneStore['_loadIntoWorkspace']>[2]>, candidate: SceneOpenCandidate, io: SceneGlbIo,
): Promise<void> {
  const openContext = candidate.context;
  assertOwns(openContext);
    // Surface a centered loading overlay during scene/GLB swaps. The base
    // GLB parse + scene rebuild blocks the main thread for a few seconds
    // on larger models; without this hint the UI looks frozen. The
    // overlay is `pointerEvents:none` so it doesn't block any background
    // interactions that happen to remain responsive.
    const sceneLabel = scene.name || baseLabelOf(scene.base) || 'scene';
    const overlay = __RV_EMBED__
      ? null
      : await import('../info-overlay-store').catch(() => null);
    assertOwns(openContext);
    overlay?.showInfoOverlay(`Loading ${sceneLabel}…`);
    const perfT0 = performance.now(); // TEMP open-perf instrumentation
    let perfRecoveryMs = 0, perfResolveMs = 0, perfLoadMs = 0; // TEMP open-perf
    let draftStamp: string | undefined;
    try {
      // plan-711 §2.4 — ONE recovery truth. A document that was shared with the
      // editor persists its log in the frame keyspace as well, and after a
      // crash that record is what describes it; the body slot below is the
      // bytes projection of a PREFIX of that same log. Asked before the load so
      // the verdict can decide what the load carries.
      const recovery = opts.transient === true
        ? null
        : await this['_planDocumentRecovery'](scene, saved);
      assertOwns(openContext);
      perfRecoveryMs = performance.now() - perfT0; // TEMP open-perf
      const resolved = await io.resolveSceneOpen.call(this, scene, opts.transient === true, candidate, io);
      assertOwns(openContext);
      if (scene.base.kind === 'empty' && this['_baseComponentKeys'] === null) this['_baseComponentKeys'] = new Map();
      perfResolveMs = performance.now() - perfT0 - perfRecoveryMs; // TEMP open-perf
      this['_draftBacked'] = resolved.draftBacked === true;
      draftStamp = resolved.draftStamp;
      let toLoad = resolved.scene;
      if (resolved.fromGlb) {
        // The body already contains every op — every op the STAMP accounts for,
        // that is. Leaving the legacy array in `_ops` would apply them a SECOND
        // time on the next save (the shape the phase-7 migrator makes
        // reachable); leaving the recovered TAIL out would lose the work made
        // after the last bake, which is the window a bound editor session opens.
        const tail = resolved.tail ?? (recovery?.truth === 'ops' ? recovery.tail : []);
        this['_installOps'](tail, resolved.tail ? tail.slice(0, resolved.baseline ?? 0) : []);
        if (tail.length > 0) {
          toLoad = { ...toLoad, edits: { ...toLoad.edits, ops: [...tail] } };
        }
        const note = recovery ? describeDocumentRecovery(recovery, sceneLabel) : null;
        if (note) console.warn('[scene-store]', note);
      }
      const loadOpts = {
        ...(opts.newEmptyModel === false ? { newEmptyModel: false } : {}),
        ...(opts.openContext ? { openContext: opts.openContext } : {}),
        ...(opts.keepCamera === true || opts.preserveDocumentOpen === true ? { preserveDocumentOpen: true } : {}),
        ...(resolved.identityUrl ? { identityUrl: resolved.identityUrl } : {}),
        ...(resolved.data ? { data: resolved.data } : {}),
      };
      { // TEMP open-perf instrumentation
        const t = performance.now();
        await this['_viewer'].loadScene(
          toLoad,
          opts.transient ? { trusted: false } : projectLoadTrustIntent(),
          Object.keys(loadOpts).length > 0 ? loadOpts : undefined,
        );
        // URL loads need no second fetch: the loader retains the parsed input,
        // independent of the live blocks to which it has already applied ops.
        assertOwns(openContext);
        const source = this['_viewer'].lastLoadResult?.sourceGlb;
        if (this['_baseComponentKeys'] === null && source) this['_baseComponentKeys'] = componentsInBase(source);
        if (opts.document && !resolved.fromGlb && !recovery?.tail.length && scene.edits.ops.length === 0) {
          const openId = this['_viewer'].documentOpenId, root = this['_viewer'].currentModelRoot, backend = getProjectStore().getBackend();
          const actions = nativeLifecycleHooks.document;
          if (openId === this['_viewer'].documentOpenId && root === this['_viewer'].currentModelRoot && backend === getProjectStore().getBackend())
            actions?.completeNewEmptyOpening(backend, opts.document.id, root, openId);
        }
        perfLoadMs = performance.now() - t;
        debug('perf', `[open-perf] scene open "${sceneLabel}"`, {
          recoveryMs: Math.round(perfRecoveryMs),
          resolveMs: Math.round(perfResolveMs),
          loadSceneMs: Math.round(perfLoadMs),
          totalSoFarMs: Math.round(performance.now() - perfT0),
        });
      }
      // A same-origin request may have redirected, or recovery selected new bytes.
      // Correct the workspace before adoption, pointers or any autosave can write.
      assertOwns(openContext);
      if (this['_viewer'].modelProvenance?.originClass === 'foreign-or-unknown') {
        opts = { ...opts, transient: true };
        this['_workspace'] = {
          ...this['_workspace']!, transient: true, documentId: undefined, documentPath: undefined, documentProjectId: undefined,
        };
        this['_saved'] = null;
        saved = null;
      }
      // Adopt for a transient load too. A shared GLB carries its placements as
      // reference nodes exactly like a stored body does (plan-397 phase 6/7), so
      // the planner has to be told about them or an escalated visitor sees parts
      // he cannot select. The camera preset is the one thing NOT taken over:
      // `saveStartPos` writes localStorage, and a link somebody mailed must not
      // change what the visitor's own models look like on open (F7).
      assertOwns(openContext);
      if (resolved.fromGlb || resolved.adopt || opts.transient) {
        this['_adoptFromLoadedGlb']({ persistCamera: opts.transient !== true && opts.keepCamera !== true });
      }
      // A transient workspace does not own the active-scene pointer. Writing it
      // here — even as `null`, which is what `saved` is on this path — is the
      // documented R5 defect: opening a shared link would delete the visitor's
      // own active scene (F7).
      assertOwns(openContext);
      if (opts.transient !== true) setActiveSceneId(saved?.id ?? null);
      // Record WHAT is now on screen for a mode that takes over later. Every
      // open path funnels through here, so the fact can never go stale the way
      // the per-call-site writes did (a builtin opened at boot had no writer,
      // and the editor then opened "Untitled" over a loaded demo). A `builtin`
      // base with a stable URL is identifiable; everything else clears the fact
      // — a MORE specific identity (e.g. the dashboard's `projectDocument`)
      // is written by that caller after this returns, and wins. Not persisted,
      // so a transient open still leaves no trace.
      //
      // plan-711 F1 closes the third case: a SAVED SCENE. It used to fall into
      // the `null` branch, which is why "the editor is about to open the scene
      // that is already on screen" was not a question the code could ask.
      //
      // The condition is deliberately narrower than `isGlbBase(scene.base)`:
      // the identity is the SAVED scene (`saved.id`), not the base's `sceneId`.
      // `forkFromBase` produces a draft that KEEPS the source scene's base
      // while being a different, unsaved document — keying off the base alone
      // would hand a copy the original's identity, which is exactly the false
      // positive `sameDocumentBase` is written to avoid (risk 8).
      //
      // ── plan-716 §9.3: the transient open KEEPS publishing. Decided. ──────
      //
      // This block runs for EVERY open, transient ones included, and a
      // transient open over an http URL satisfies the `builtin` branch below.
      // plan-716 Phase 4 names that as a fork to be taken deliberately rather
      // than inherited, so: it stays. The alternative — guarding the whole
      // block on `opts.transient` — was rejected for three reasons.
      //
      // 1. It does not violate the doctrine; it IS the doctrine. "Sources are
      //    not documents" is a statement about the KIND, and the transient
      //    branch can only ever publish `builtinModel` — a SOURCE kind, which
      //    the Phase-4 collapse deliberately left standing. It never publishes
      //    `document`, and it cannot: `saved` is null on this path, so the
      //    second branch is unreachable for a transient open. The invariant is
      //    asserted rather than asserted-by-comment (see the pin in
      //    open-paths-characterization.test.ts).
      //
      // 2. plan-386 F7 promises transient opens PERSIST nothing. This handle is
      //    explicitly not persisted (`setOpenDocumentBase`'s own doc: "it
      //    describes this tab right now"), and the persistent write on the line
      //    above is already guarded. Guarding an in-memory pointer would buy
      //    nothing the promise asks for.
      //
      // 3. Guarding it would REINTRODUCE a fixed defect. With no handle, a mode
      //    switch during a shared-link session finds nothing on screen and
      //    opens "Untitled" over the visitor's loaded content — the exact
      //    failure the paragraph above records as the reason this block exists.
      //    And `decideSaveVerb` on the published `builtinModel` answers
      //    `save-into-project` with `copies: true`, i.e. "make it mine", which
      //    is precisely the source→document materialisation §2.6 prescribes.
      //    Since plan-719 F2 that materialisation is CONFIRMED in one prompt
      //    instead of happening silently — same routing, announced.
      //
      // `documentIdentity()` still answers null for a transient workspace, and
      // that is not a contradiction with this line — the two answer different
      // questions. `documentIdentity()` says WHICH DOCUMENT this is, for
      // binding, handover and draft frames; a transient workspace has none.
      // This handle says WHAT IS ON SCREEN, and "somebody else's source" is a
      // legitimate answer to that. Phase 4 makes the distinction typed rather
      // than conventional: `documentIdentity()` can only return `document` or
      // null, while this handle may also return a source kind.
      assertOwns(openContext);
      const b = scene.base;
      setOpenDocumentBase(
        b.kind === 'builtin' && !isBytesSourceUrl(b.url)
          ? { kind: 'builtinModel', url: b.url, name: scene.name || b.label }
          : saved && b.kind === 'scene-glb' && b.sceneId === saved.id
            ? sceneDocumentBase(saved.id, scene.name || b.label, candidate.workspace?.documentProjectId)
            : null,
      );
      await this['_settleBases'](openContext);
      assertOwns(openContext);
      this['_openOwner'].commit(this['_captureWorkspace']());
    } catch (error) {
      if (!owns(openContext)) { releaseSceneOpenCandidate(this, candidate); debug('loader', 'Scene open superseded', scene.name); throw new OpenSupersededError(scene.name); }
      throw error;
    } finally {
      if (owns(openContext)) {
        this['_loading'] = false;
        this['_busy'] = false;
        overlay?.hideInfoOverlay();
        this['_notify']();
        // plan-546 — AFTER the load, whether it succeeded or not (AC 2, AC 10):
        // a document with set-aside drafts reports the notice, any other open
        // clears it. Never throws, so it cannot mask the load's own error.
        await this['_reportStaleDraftNotice'](opts.document?.id, opts.transient === true, openContext);
        await import('./scene-stale-draft').then(open => { if (!owns(openContext)) return; return open.reportDraftRestoredNotice(() => ({
          draftBacked: this['_draftBacked'], draftStamp, documentId: this['_workspace']?.documentId, name: this['_workspace']?.name,
          readOnly: getProjectStore().getBackend()?.writable === false,
        }), () => owns(openContext)); }).catch(() => {});
      }
    }
}

  /**
   * Turn a workspace scene into something `viewer.loadScene` can load.
   *
   * A GLB body wins over the op log when one exists, because it *is* the op
   * log — folded in. The scene handed to the viewer therefore carries a
   * transient `builtin` base over an object URL and an empty op array, while
   * the workspace keeps the base it was opened from. Keeping the two apart is
   * what lets a draft body resume without the workspace forgetting that it
   * started life on a built-in.
   */
export async function resolveSceneOpen(this: SceneStore,
    scene: RvScene,
    transient: boolean,
    candidate: SceneOpenCandidate | undefined,
    io: SceneGlbIo,
  ): Promise<{
    scene: RvScene;
    fromGlb: boolean;
    identityUrl?: string;
    data?: ArrayBuffer;
    adopt?: boolean;
    /** A DOCUMENT resumed from its own draft slot: local changes the file does not hold. */
    draftBacked?: boolean;
    draftStamp?: string;
  } & SceneDraftDeltaTail> {
    const check = () => { if (candidate) assertOwns(candidate.context); };
    check();
    const workspace = candidate?.workspace ?? this['_workspace'];
    const slots = candidate?.slots ?? this['_bodySlots']();
    if (!transient) this['_deltaRoot'] = null;
    // The base URL the workspace was opened from, kept for the return below.
    // The resolved base is a blob: object URL — bytes, not identity — and every
    // consumer downstream that asks "which model is this?" (model plugins,
    // camera presets, the model selector) would otherwise read a random UUID.
    // That is what silently stripped the demo scene's whole HMI plugin pack on
    // any reload after the first autosave.
    const identityUrl = scene.base.kind === 'builtin' ? scene.base.url : undefined;
    // A transient scene brings its own body with it and owns no slot. Probing
    // for one would hand it a body belonging to whatever the visitor was doing
    // before — see `openTransient`.
    // plan-2677 F6: `?fresh=1` opens a DOCUMENT from its file; its draft is neither applied nor set aside.
    const skipDraft = !transient && !!workspace?.documentId && isFreshLoad();
    const candidates = transient
      ? (scene.base.kind === 'scene-glb' ? [scene.base.sceneId] : [])
      : [...(skipDraft ? [] : [slots.draft]), ...(slots.saved ? [slots.saved] : [])];
    if (!transient && scene.base.kind === 'scene-glb') candidates.push(scene.base.sceneId);

    // plan-546 — a DOCUMENT's draft is checked against the file before it may
    // shadow it. Transient opens never run the check (AC 11): they own no slot.
    const documentId = transient ? undefined : workspace?.documentId;
    const documentPath = scene.base.kind === 'builtin' ? projectAssetRelPath(scene.base.url) : null;
    // The file source the stale check already resolved, reused by the file
    // path below instead of reading the file a second time.
    let preResolved: ResolvedAssetSource | null = null;

    for (const slot of candidates) {
      let body: Awaited<ReturnType<SceneGlbIo['readSceneGlbBody']>>;
      try {
        body = await io.readSceneGlbBody(slot);
      } catch {
        continue;
      }
      check();
      if (!body) continue;

      // A plain-URL built-in has no document row: the same file-freshness rule lives in rv-url-draft-freshness.
      if (documentPath === null && slot.startsWith('draft/builtin:') && await (await import('./rv-url-draft-freshness')).setAsideStaleUrlDraft(slot, slots.draft, body, scene.base, documentId, transient, workspace, () => !candidate || owns(candidate.context))) break;
      check();
      if (documentId && documentPath !== null && slot === slots.draft) {
        // plan-546, the rule is in `scene-stale-draft.ts`.
        const verdict = await (await import('./scene-stale-draft')).decideDocumentDraft({
          slot, body, documentId, relPath: documentPath, mtimeMs: this['_documentRow'](documentId)?.mtimeMs,
          current: () => !candidate || owns(candidate.context),
        });
        if (candidate && !owns(candidate.context)) { if (verdict.kind === 'set-aside' && verdict.source?.kind === 'url') verdict.source.release?.(); check(); }
        check();
        if (verdict.kind === 'set-aside') {
          this['_noteSlotRevision'](slot, null);
          if (this['_bytesCache']?.slot === slot) this['_bytesCache'] = null;
          preResolved = verdict.source;
          break;
        }
        if (verdict.fileRevision) this['_noteSlotRevision'](SceneStore['_docRevisionKey'](documentPath), verdict.fileRevision);
      }

      // plan-2492: a draft RECORD (JSON, not a GLB) names a stored base and the ops after it.
      // Unusable = set aside and reported there; the document then opens from its file.
      const delta = body.glb[0] !== 0x7b ? null : await (await import('./scene-base-store')).resumeDraftDelta({
        io: io, slot, setAsideKey: documentId ?? slot.slice('draft/'.length), name: scene.name, body,
      });
      check();
      if (!delta && body.glb[0] === 0x7b) {
        this['_noteSlotRevision'](slot, null);
        continue;
      }
      this['_deltaRoot'] = delta?.base ?? null;
      const glb = delta ? new Uint8Array(delta.bytes) : body.glb;
      const bodyBytes = delta?.bytes ?? toArrayBuffer(glb);
      this['_setBaseBytes'](`slot:${delta?.base.slot ?? slot}:${delta?.base.sha256 ?? body.revision}`, bodyBytes);
      this['_noteSlotRevision'](slot, body.revision);
      const url = this['_installBodyUrl'](glb);
      if (candidate) candidate.bodyUrl = url;
      // A document we own has a local read boundary. A legacy URL draft does
      // not prove that its bytes were ever local or same-origin.
      // Transient workspaces never write drafts. A document-id slot therefore
      // holds the user's own edits, including edits to a bundled demo.
      await (await import('./rv-scene-draft-origin')).resumeBodyOrigin(slot, body, bodyBytes, documentId, identityUrl, markLocalInputBytes);
      const data = (await import('../../engine/rv-integration-base-origin')).copyIntegrationInput(bodyBytes);
      check();
      return {
        scene: {
          ...scene,
          base: { kind: 'builtin', url, label: baseLabelOf(scene.base) },
          edits: { ...scene.edits, ops: [] },
        },
        fromGlb: true,
        identityUrl,
        data,
        ...(delta ? { tail: delta.ops, baseline: delta.baseline } : {}),
        // Only a document's own draft: the edits are baked into this body and
        // the op log is empty, so without the flag nothing would call it dirty.
        ...(documentId && slot === slots.draft ? { draftBacked: true, draftStamp: body.revision } : {}),
      };
    }

    // No GLB body: the legacy path, unchanged. A `scene-glb` base with no
    // resolvable body is a scene whose bytes were evicted — reported rather
    // than silently shown as empty.
    if (scene.base.kind === 'scene-glb' && !preResolved) {
      throw new Error(`The scene body for "${scene.name}" is no longer available.`);
    }
    check();
    this['_slotRevisions'].clear();

    // A project asset names itself by path, not by URL (plan-709 §2.5). It is
    // re-resolved HERE, on every load, rather than being handed in once as an
    // object URL by whoever opened it — which is what makes discard, draft
    // restore and reload work on the same base instead of on a dead blob URL,
    // and what lets a self-contained GLB reach the loader as bytes with no
    // object URL minted anywhere.
    const assetPath = scene.base.kind === 'builtin'
      ? projectAssetRelPath(scene.base.url)
      : null;
    if (scene.base.kind === 'builtin' && assetPath !== null) {
      const label = baseLabelOf(scene.base);
      // The sentinel is the identity in both branches below: stable across
      // opens, where the object URL it replaces was a fresh UUID every time.
      const identity = scene.base.url;
      const source = preResolved ?? await getProjectStore().resolveAssetSource(assetPath);
      if (candidate && !owns(candidate.context)) { if (source?.kind === 'url') source.release?.(); check(); }
      check();
      if (!source) {
        this['_installAssetSourceRelease'](null);
        throw new Error(`"${label}" could not be read from this project.`);
      }
      // plan-546 AC 12 — the file revision is noted SYNCHRONOUSLY, from what the
      // backend computed for this very read, for both source kinds: the first
      // autosave after a plain open stamps it as the draft's `baseSha`.
      if (source.revision) {
        this['_noteSlotRevision'](SceneStore['_docRevisionKey'](assetPath), source.revision);
      }
      if (source.kind === 'bytes') {
        this['_installAssetSourceRelease'](null);
        // The bytes we just resolved ARE the bake source and ARE the
        // compare-and-swap basis (plan-716 §2.5). Recording both here is what
        // makes a document save work at all: without the first, `_ensureBaseBytes`
        // would try to `fetch('rvproject:…')`; without the second, every save of
        // an opened document would be an unconditional overwrite of whatever the
        // file holds by then.
        this['_setBaseBytes'](baseKeyOf(scene.base), source.bytes);
        if (!source.revision) await this['_noteDocumentRevisionOf'](assetPath, source.bytes, candidate?.context);
        check();
        // `adopt`, not `fromGlb`: a project document's bytes are a baked scene
        // GLB whose placements are reference nodes the planner must be told
        // about (2026-08-31 — the DemoPlanner deploy showed the gap: composed
        // but never adopted, so nothing was selectable). `fromGlb` would
        // additionally clear the document's own op log, which is wrong here —
        // that flag means "resumed from a stored BODY", and this is not that.
        return { scene, fromGlb: false, adopt: true, identityUrl: identity, data: source.bytes };
      }
      let released = false;
      const release = () => { if (!released) { released = true; source.release(); } };
      if (candidate) candidate.release = release;
      this['_installAssetSourceRelease'](release);
      return {
        scene: { ...scene, base: { kind: 'builtin', url: source.url, label } },
        fromGlb: false,
        adopt: true,
        identityUrl: identity,
      };
    }

    return { scene, fromGlb: false };
  }

/** Only uncommitted resources created by this candidate may be released here. */
function releaseSceneOpenCandidate(store: SceneStore, candidate: SceneOpenCandidate): void {
  if (candidate.bodyUrl) {
    URL.revokeObjectURL(candidate.bodyUrl);
    if (store['_bodyObjectUrl'] === candidate.bodyUrl) store['_bodyObjectUrl'] = null;
  }
  candidate.release?.();
  if (store['_assetSourceRelease'] === candidate.release) store['_assetSourceRelease'] = null;
}

