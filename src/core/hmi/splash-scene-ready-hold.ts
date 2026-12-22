// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

interface SceneHost {
  whenSceneReady(): Promise<void>;
  readonly placements: {
    readonly progress: { total: number; materialized: number; missing: number };
  };
  on(event: string, listener: () => void): () => void;
}

interface HoldUI {
  isStale(): boolean;
  setStatus(text: string): void;
  hide(afterHidden?: () => void): void;
  notice(text: string): void;
}

/** Placement events drive the counter only. Regeneration may still be running at the last event. */
export async function holdUntilSceneReady(
  host: SceneHost, ui: HoldUI, budgetMs = 60_000, sceneReady = host.whenSceneReady(),
): Promise<void> {
  if (ui.isStale()) return;
  let ready = false;
  const scene = sceneReady.then(() => { ready = true; });
  // The scene can finish while the lazy chunk is loading.
  await Promise.resolve();
  if (ui.isStale()) return;
  if (ready) return ui.hide();

  const update = () => {
    if (ui.isStale()) return;
    const { total, materialized, missing } = host.placements.progress;
    // Missing references have settled too, and won't generate another update.
    ui.setStatus('Creating layout…' + (total ? ` ${materialized + missing} / ${total}` : ''));
  };
  const offs = ['layout-content-added', 'placements-state-changed', 'placements-materialized']
    .map(event => host.on(event, update));
  let timer: ReturnType<typeof setTimeout>;
  const timeout = new Promise<void>(resolve => { timer = setTimeout(resolve, budgetMs); });
  try {
    update();
    await Promise.race([scene, timeout]);
  } finally {
    clearTimeout(timer!);
    for (const off of offs) off();
  }
  if (ui.isStale()) return;
  if (ready) ui.hide();
  else ui.hide(() => ui.notice('Layout is still loading — some parts may appear later.'));
}

interface LoadingUI {
  scene: Promise<void>;
  isStale: HoldUI['isStale'];
  hideNow: HoldUI['hide'];
  setLoadingStep(fraction: number, step: number, text: string): void;
  showInfoOverlay(text: string, options: { autoHideMs: number; showSpinner: boolean }): void;
  relabel: ((label: string) => Promise<void>) | null;
}

/** Keep at most one token waiting for paint. A batch of placements can arrive in a single frame. */
export function hold(host: SceneHost, ui: LoadingUI): Promise<void> {
  let painting = false;
  let latest = '';
  async function setStatus(text: string) {
    if (!ui.relabel) return ui.setLoadingStep(0.95, 5, text);
    latest = text;
    if (painting) return;
    painting = true;
    do {
      text = latest;
      await ui.relabel(text);
    } while (text !== latest && !ui.isStale());
    painting = false;
  }
  return holdUntilSceneReady(host, {
    isStale: ui.isStale,
    hide: ui.hideNow,
    setStatus,
    notice: text => ui.showInfoOverlay(text, { autoHideMs: 6000, showSpinner: false }),
  }, 60_000, ui.scene);
}
