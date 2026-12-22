// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * SharePlugin — mounts the shared-link info card (plan-386 §2.10), the
 * "Sharing" settings tab and the one host of the Share dialog.
 *
 * ## Why the `'overlay'` slot
 *
 * The two analysis agents disagreed here and the plan settled it: the
 * alternative was the hierarchy-header registry, which was mode-keyed and
 * single-component, so putting the card there would have *displaced* whatever
 * header the mode already showed. `'overlay'` composes instead of replacing.
 * (That registry is gone — plan-709 §2.1.2 replaced it with one DocumentCard
 * mounted directly — which leaves `'overlay'` as the only right answer.)
 *
 * ## One rule, one dialog host
 *
 * Whether sharing may start is the `share.open` command's rule: the
 * "Enable model sharing" setting and the operator's `settings.json`
 * `share.allowed`. The TopBar button, the document card's "Share…" entry and
 * an MCP `web_execute('share.open')` are views of it: they dispatch, and the
 * command only requests the dialog that `ShareDialogHost` renders. The upload
 * itself stays inside the dialog, behind the e-mail and the Part E consent.
 *
 * ## Registering it is a step of its own
 *
 * R13 is the failure this file is shaped around: a plugin that is written,
 * reviewed and never passed to `.use(...)` looks finished and shows nothing.
 * The registration in `main.ts` is therefore an explicit roadmap item with its
 * own test, and `registerSharePlugin()` exists so that one call site is a named
 * function rather than a line that can silently go missing in a merge.
 */

import { lazy, Suspense, useSyncExternalStore, useCallback, useState, useEffect } from 'react';
import type { RVViewerPlugin } from '../rv-plugin';
import type { RVViewer } from '../rv-viewer';
import type { UISlotEntry } from '../rv-ui-plugin';
import { SharedGlbInfoCard } from './SharedGlbInfoCard';
import type { SharedGlbInfo } from './rv-share-meta';
import { shareTierPolicy } from './rv-share-policy';
import { ShareButton } from './ShareButton';
import type { UISlotProps } from '../rv-ui-plugin';
import { SharingSettingsTab } from './SharingSettingsTab';
import { ensureShareCommandsRegistered } from './share-commands';
import { shareSettingState, subscribeShareSetting } from './rv-share-setting';
import { shareDialogRequested, subscribeShareDialog, clearShareDialog } from './share-dialog-store';

import { useWorkspaceChrome } from '../hmi/ui-context-store';
import { useViewportInsets } from '../../hooks/use-viewport-insets';
import { useMobileLayout } from '../../hooks/use-mobile-layout';
import {
  subscribeSharedGlb,
  getSharedGlbSnapshot,
  clearSharedGlb,
  failSharedGlb,
} from './rv-share-store';
import { escalateSharedGlb, type PluginProbe } from './rv-share-escalate';
import {
  addSharedAssetBookmark,
  hasSharedAssetBookmark,
  listSharedAssetBookmarks,
  publishSharedBookmarks,
  subscribeSharedBookmarks,
  type BookmarkCatalogHost,
} from './shared-asset-bookmarks';

const CurrentModelDialog = lazy(() => import('./ShareCurrentModelDialog')
  .then(module => ({ default: module.ShareCurrentModelDialog })));

export function ShareDialogHost({ viewer }: UISlotProps) {
  const requested = useSyncExternalStore(subscribeShareDialog, shareDialogRequested, shareDialogRequested);
  const { enabled } = useSyncExternalStore(subscribeShareSetting, shareSettingState, shareSettingState);
  useEffect(() => { if (!enabled) clearShareDialog(); }, [enabled]);
  if (!requested || !enabled) return null;
  return <Suspense fallback={null}>
    <CurrentModelDialog viewer={viewer} onClose={clearShareDialog} />
  </Suspense>;
}

/**
 * Where the bookmark tab is installed.
 *
 * Injected rather than imported so this plugin does not pull the library store
 * into the consumer path — a visitor who never clicks "add to my library" pays
 * for nothing. `main.ts` supplies the real store.
 */
let bookmarkHost: BookmarkCatalogHost | null = null;

const ReportShareDialog = lazy(() => import('./ReportShareDialog').then(module => ({ default: module.ReportShareDialog })));

/**
 * The viewer, captured at `init`, so the escalation can ask whether the Layout
 * Planner exists **before** it replaces the workspace. `applyOp` swallows a
 * failing executor by design, so asking afterwards is too late.
 */
let pluginProbe: PluginProbe | null = null;

export function setSharedBookmarkHost(host: BookmarkCatalogHost | null): () => void {
  const previous = bookmarkHost;
  bookmarkHost = host;
  // Publish only when there is something to show. `addCatalogDirect` makes the
  // first catalogue it is given the active tab, so an unconditional call would
  // greet every visitor with an empty "Shared with me" as their default view.
  if (host && listSharedAssetBookmarks().length > 0) publishSharedBookmarks(host);
  return () => { bookmarkHost = previous; };
}

/**
 * Slot entry: reads the HMI layout (viewport insets, compact layout) and hands
 * it to the host, so the card clears the activity bar, docked windows and the
 * mobile dock. Kept apart from the host because those hooks need a viewer
 * context, and the host is rendered without one in tests.
 */
export function SharedGlbInfoCardSlot() {
  const insets = useViewportInsets();
  const compact = useMobileLayout();
  return <SharedGlbInfoCardHost viewportLeft={insets.left} compact={compact} />;
}

/** Slot host: reads the store and renders nothing at all when there is no share. */
export function SharedGlbInfoCardHost(
  { viewportLeft, compact }: { viewportLeft?: number; compact?: boolean } = {},
) {
  const showWorkspace = useWorkspaceChrome();
  const snap = useSyncExternalStore(subscribeSharedGlb, getSharedGlbSnapshot, getSharedGlbSnapshot);
  const bookmarks = useSyncExternalStore(subscribeSharedBookmarks, bookmarkVersion, bookmarkVersion);
  const [escalating, setEscalating] = useState(false);
  const [dismissedInfo, setDismissedInfo] = useState<SharedGlbInfo | null>(null);
  const [reportInfo, setReportInfo] = useState<SharedGlbInfo | null>(null);

  // A share snapshot can outlive its document (export policy). Switching back
  // to the normal workspace must not open details for the previous document.
  const [hiddenInfo, setHiddenInfo] = useState<SharedGlbInfo | null>(null);
  useEffect(() => {
    if (!showWorkspace || !snap.info) setHiddenInfo(snap.info);
  }, [showWorkspace, snap.info]);

  const onOpenInApp = useCallback(async () => {
    const { info } = getSharedGlbSnapshot();
    if (!info) return;
    setEscalating(true);
    try {
      await escalateSharedGlb(info, { viewer: pluginProbe });
    } catch (e) {
      // The card is already the visitor's error surface — reuse it rather than
      // inventing a second one he might not be looking at.
      failSharedGlb(e instanceof Error ? e.message : String(e));
    } finally {
      setEscalating(false);
    }
  }, []);

  const onAddToLibrary = useCallback(() => {
    const { info } = getSharedGlbSnapshot();
    if (!info) return;
    addSharedAssetBookmark(info);
    if (bookmarkHost) publishSharedBookmarks(bookmarkHost);
  }, []);

  // Fetch starts before the document context exists. Only failures need a card then.
  if (!snap.error && (!showWorkspace || !snap.info || snap.info === hiddenInfo)) return null;

  const policy = shareTierPolicy(snap.info?.tier);
  // Viewer-locked receivers cannot escalate, including own-URL loads.
  // Encrypted follow-ups would also re-fetch ciphertext without its key.
  const followUps = Boolean(snap.info && !snap.info.encrypted && !policy.viewerLock);

  return (
    <>
      <SharedGlbInfoCard
        info={snap.info}
        error={snap.error}
        loading={snap.loading || escalating}
        collapsed={Boolean(snap.info && snap.info === dismissedInfo)}
        onExpand={() => setDismissedInfo(null)}
        onOpenInApp={followUps ? () => void onOpenInApp() : undefined}
        onAddToLibrary={followUps ? onAddToLibrary : undefined}
        // The bookmark revision keeps the label up to date.
        bookmarked={snap.info && followUps ? hasSharedAssetBookmark(snap.info.url) && bookmarks >= 0 : false}
        onDismiss={() => {
          setReportInfo(null);
          if (snap.info) setDismissedInfo(snap.info);
          else clearSharedGlb();
        }}
        onReport={snap.info?.shareId ? () => setReportInfo(snap.info) : undefined}
        viewportLeft={viewportLeft}
        compact={compact}
      />
      {reportInfo && reportInfo === snap.info && reportInfo.shareId && (
        <Suspense fallback={null}>
          <ReportShareDialog key={reportInfo.shareId} shareId={reportInfo.shareId} onClose={() => setReportInfo(null)} />
        </Suspense>
      )}
    </>
  );
}

/**
 * `useSyncExternalStore` needs a stable, comparable snapshot; the bookmark list
 * is rebuilt on every read, so a counter is what makes "did it change" cheap
 * and correct. Bumped by the subscription callback below.
 */
let bookmarkRevision = 0;
subscribeSharedBookmarks(() => { bookmarkRevision++; });
function bookmarkVersion(): number { return bookmarkRevision; }

export class SharePlugin implements RVViewerPlugin {
  readonly id = 'share';
  readonly order = 70;

  init(viewer: RVViewer): void {
    ensureShareCommandsRegistered();
    // Narrowed to `PluginProbe` on the way out: the escalation asks one
    // question of the viewer, and a wider type there would invite a second.
    pluginProbe = viewer as unknown as PluginProbe;
  }

  readonly slots: UISlotEntry[] = [
    { slot: 'toolbar-button', component: ShareButton, order: 70,
      visibilityId: 'share-button', visibilityRule: { hiddenIn: ['connect-embed'] } },
    // The host gates details separately so a failed link can always explain the error.
    { slot: 'overlay', component: SharedGlbInfoCardSlot, order: 95 },
    { slot: 'overlay', component: ShareDialogHost, order: 96 },
    { slot: 'settings-tab', component: SharingSettingsTab, label: 'Sharing', order: 230, group: 'connectivity', settingsSearch: [{"label": "Sharing", "anchor": "sharing", "keywords": ["sharing", "share", "share link"]}] },
  ];
}

/** The single, named registration call site (see R13 above). */
export function registerSharePlugin(viewer: { use: (p: RVViewerPlugin, group?: string) => unknown }): void {
  viewer.use(new SharePlugin(), 'core');
}
