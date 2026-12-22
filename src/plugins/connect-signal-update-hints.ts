// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { RVViewer } from '../core/rv-viewer';
import type { ConnectInterface } from '../core/hmi/connect-types';
import { signalCommentPrefix, signalCommentRefusal } from '../core/engine/rv-signal-comment';
import { updateSignalCommentHint } from '../core/engine/rv-signal-construction';
import { clearProblemsWhere, reportProblem, type ProblemInput } from '../core/hmi/problems-store';

const code = 'signal-update';
export function clearSignalUpdateHints(): void {
  clearProblemsWhere(p => p.code === code);
}

// Legacy Browse sanitized the whole S7 display name, including "(address) — comment".
// Require the actual PLC address and both separators before suggesting a shorter symbol.
function legacySymbol(symbol: string, address?: string) {
  const token = address?.trim().replace(/^%/, '').replaceAll('.', '_');
  if (!token || !/^(?:[IQMEA](?:X?\d+_[0-7]|[BWD]\d+)|DB\d+_DB(?:X\d+_[0-7]|[BWD]\d+))$/i.test(token)) return;
  const match = new RegExp('^(.+?)_{2,}' + token + '(?:_{2,}.*|_?)$', 'i').exec(symbol);
  return match?.[1];
}

/** Re-evaluate the open document against the accepted PLC projection. Each action
 * is a preview only. The command owns validation, source choice and any later edit. */
export function reportSignalUpdateHints(viewer: RVViewer, interfaces: readonly ConnectInterface[]): void {
  const { registry, signalStore: store, signalBindingManager: manager } = viewer;
  if (!registry || !store) return clearSignalUpdateHints();
  const live = new Set<string>();
  const s7 = interfaces.filter(i => i.type === 'S7');
  // Include text signals as well as the six kinds supported by address reconciliation.
  // Use exact model paths, excluding CONNECT-only channels and ambiguous symbols.
  for (const name of store.getAll().keys()) {
    const model = store.modelMeta(name);
    if (!model || !model.symbol) continue;
    const paths = store.registeredPaths(name);
    if (paths.length !== 1) continue;
    const path = paths[0];
    const node = registry.getNodeExact(path);
    const address = node && registry.getAddressForNode(node);
    if (!address || store.exactNameForPath(path) !== name) continue;
    const { symbol: localName, comment } = model;
    const offer = (kind: string, title: string, detail: string, action?: ProblemInput['action']) => {
      const id = [code, kind, address].join(':');
      live.add(id);
      reportProblem({ id, code: 'signal-update', severity: 'info', quiet: true, nodePath: path, title, detail, action });
    };

    const links = manager?.connectMappingsForTarget(name) ?? [];
    const sources = links.length ? [...new Set(links.flatMap(link => store.plcSources(link.signal).filter(row =>
      (!link.interfaceId || row.interfaceId === link.interfaceId)
      && ((!link.interfaceId && !link.topic) || (link.topic ?? '') === (row.topic ?? '')))))] : store.plcSources(name);
    if (links.length) {
      offer('mapping', name + ' binds through a mapping',
        'The mapping selects ' + links.map(link => link.signal).join(', ') +
        '. Review the signal slot in the Inspector before changing its symbol.');
    }
    const source = sources.length === 1 ? sources[0] : undefined;
    const controller = source && s7.find(i => i.id === source.interfaceId);
    if (signalCommentPrefix(comment)) {
      // Enrich P3's one finding only when there is an unambiguous interface.
      const iface = controller ?? (s7.length === 1 ? s7[0] : undefined);
      updateSignalCommentHint(path, comment, iface && { address, interfaceId: iface.id });
    }
    if (!comment?.trim() && sources.some(s => s.comment?.trim() && !signalCommentRefusal(s.comment))) {
      offer('adopt', 'Use a PLC comment for ' + name,
        'The model comment is empty. Preview the available PLC text before adopting it.',
        { label: 'Preview PLC comment', showPreview: true, commandId: 'editor.signalAdoptPlcCommentsCheck', args: { targets: [{ address }] } });
    }
    const suggestion = controller && !links.length && legacySymbol(localName, source?.address);
    if (suggestion) {
      offer('rename', 'Review the S7 symbol ' + localName,
        'The name includes the controller address. Preview renaming it to ' + suggestion + ' across the model and CONNECT.',
        { label: 'Preview rename', showPreview: true, commandId: 'editor.signalRename', args: { path, newName: suggestion, dryRun: true } });
    }
  }
  clearProblemsWhere(p => p.code === code && !live.has(p.id));
}
