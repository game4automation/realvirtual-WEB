// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { PluginContext } from '../rv-plugin-context';
import type { RvDocument } from '../ops/rv-document';
import { getActiveAssetContext, subscribeActiveAsset } from '../editor/active-asset-store';
import { viewerSceneStores } from '../rv-viewer-scene-stores';

type History = Pick<RvDocument, 'subscribe'> | undefined;

/** The event emitter identifies a viewer across its plugin contexts. A standalone
 * editor owns a different history while a projection shares its scene history. */
export function observeDocumentHistory(ctx: PluginContext, bind: (history: History) => (() => void) | undefined) {
  let current: History | null = null;
  let off: (() => void) | undefined;
  const refresh = () => {
    const active = getActiveAssetContext();
    const history = ctx.modes.active === 'editor'
      ? (active?.viewer === ctx.events ? active.doc.document : undefined)
      : viewerSceneStores.get(ctx.events)?.document;
    if (history === current) return;
    off?.();
    current = history;
    off = bind(history);
  };
  refresh();
  const asset = subscribeActiveAsset(refresh);
  const mode = ctx.events.on('mode-changed', refresh);
  return () => { asset(); mode(); off?.(); };
}
