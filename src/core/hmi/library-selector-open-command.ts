// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import { parseNodeAddress } from '../engine/rv-node-id';
import { isAssetSocket } from '../engine/rv-asset-socket';
import { socketOfferRefusal } from '../engine/rv-socket-service';
import { isReleased } from '../rv-release-gate';
import { componentMutationRefusal } from '../rv-view-lock-policy';
import { librarySelectorConfig } from '../library/library-selector-source';
import { librarySelectorDialogFor } from '../library/library-selector-dialog-store';
import type { RVViewer } from '../rv-viewer';
import { CommandError, type CommandImpl } from './rv-command-registry';

export function selectorSocket(viewer: RVViewer, address: string) {
  if (typeof address !== 'string' || !address.includes('#')) return null;
  const { nodeId, occurrence } = parseNodeAddress(address);
  const node = viewer.registry?.getNodeByAddress(nodeId, occurrence);
  return node && isAssetSocket(node) && librarySelectorConfig(node) ? node : null;
}

export function selectorOfferRefusal(viewer: RVViewer, address: string) {
  if (!isReleased('library.selector') || !isReleased('socket.replace')) return 'Library selection is not available in this build.';
  const socket = selectorSocket(viewer, address);
  if (!socket) return 'This node has no library selector on an asset socket.';
  return componentMutationRefusal() ?? socketOfferRefusal({ viewer }, socket);
}

function refusal(viewer: RVViewer, address: string) {
  const reason = selectorOfferRefusal(viewer, address);
  if (reason) return reason;
  if (librarySelectorDialogFor(viewer).getSnapshot().open) return 'The library selector is already open.';
}

export const librarySelectorOpenCommand: CommandImpl<{ node: string }> = {
  enabled: ({ viewer }, args) => {
    const reason = refusal(viewer, args?.node);
    return reason ? { reason } : true;
  },
  async run({ viewer, isCurrent, origin }, { node }) {
    await viewer.features.ensure('library-selector', 'command:librarySelector.open');
    if (isCurrent?.() === false) throw new CommandError('The document changed.', undefined, 'stale');
    const reason = refusal(viewer, node);
    if (reason) throw new CommandError(reason, undefined, 'disabled');
    const dialog = librarySelectorDialogFor(viewer);
    if (!dialog.hasHost()) throw new CommandError('The library selector dialog is not available in this view.', undefined, 'disabled');
    dialog.open(node, origin ?? 'mcp');
    return { opened: true, node };
  },
};
