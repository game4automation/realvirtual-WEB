// SPDX-License-Identifier: AGPL-3.0-only
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { useOptionalViewer } from '../../hooks/use-viewer';
import { collectModelPlcSignals } from '../import/rv-plc-automap';
import type { GvlExportResult } from '../import/codesys-gvl-export';
import { getOpenDocumentBase } from '../editor/active-asset-store';
import { getConnectSnapshot, subscribeConnectStore, gatewaySupportsNvl, holdConnectConfigEditing } from './connect-store';
import { ensureConnectCommandsRegistered } from './connect-commands';
import { commandRegistry } from './rv-command-registry';
import { downloadTextFile } from './rv-download-text-file';
import type { ConnectNvlExportArgs } from './connect-nvl-export-command';
import type { ConnectNvlImportArgs } from './connect-nvl-command';
import type { ConnectInterfaceCreateResult } from './connect-file-sync';
import { isNvlLoopback, nvlExportCollisions, nvlExportNetwork, nvlExportRejections } from './connect-nvl-export-state';

type Decision = Extract<ConnectInterfaceCreateResult, { decision: string }>;
type Operation = { result: GvlExportResult; next: number; downloaded: number; apply: boolean; network: string; choice: Partial<ConnectNvlImportArgs> };

export function useNvlExport(targetInterfaceId: string, onClose: () => void) {
  const viewer = useOptionalViewer();
  const snapshot = useSyncExternalStore(subscribeConnectStore, getConnectSnapshot);
  const target = snapshot.interfaces.find(i => i.id === targetInterfaceId);
  const baseAtOpen = useRef(getOpenDocumentBase());
  const model = useMemo(() => viewer ? collectModelPlcSignals(viewer) : [], [viewer]);
  const [options, setOptions] = useState<ConnectNvlExportArgs>(() => ({ interfaceId: targetInterfaceId,
    senderAddress: isNvlLoopback(target?.udp?.remoteHost ?? '') ? '127.0.0.1' : '', floatType: 'REAL' }));
  const [exclude, setExclude] = useState<string[]>([]);
  const [apply, setApply] = useState(true);
  const [preview, setPreview] = useState<GvlExportResult | null>(null);
  const previewNetwork = useRef('');
  const [problem, setProblem] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(true);
  const [decision, setDecision] = useState<Decision | null>(null);
  const operation = useRef<Operation | null>(null);
  const running = useRef(false);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    const release = holdConnectConfigEditing();
    return () => { alive.current = false; release(); };
  }, []);
  const rejected = useMemo(() => nvlExportRejections(model, snapshot.interfaces, targetInterfaceId, exclude), [model, snapshot.interfaces, targetInterfaceId, exclude]);
  const args = useMemo(() => ({ ...options, exclude: [...new Set([...exclude, ...rejected.keys()])] }), [options, exclude, rejected]);
  useEffect(() => {
    if (operation.current) return;
    let current = true;
    const network = nvlExportNetwork(snapshot.interfaces.find(i => i.id === targetInterfaceId)?.udp);
    setLoading(true); setPreview(null); setProblem('');
    ensureConnectCommandsRegistered();
    void commandRegistry.execute<GvlExportResult>('connect.nvlExport', args, { origin: 'ui', ...(viewer ? { viewer } : {}) })
      .then(result => {
        if (!current) return;
        if (result.ok) { previewNetwork.current = network; setPreview(result.value); }
        else setProblem(result.reason);
      }).catch(e => { if (current) setProblem(String(e)); }).finally(() => { if (current) setLoading(false); });
    return () => { current = false; };
  }, [args, viewer, snapshot.interfaces]);

  const checkDocument = () => {
    if (!alive.current) throw new Error('The export dialog closed.');
    const base = getOpenDocumentBase(), initial = baseAtOpen.current;
    if (!(base === initial || (base?.kind === 'document' && initial?.kind === 'document' && base.documentId === initial.documentId && base.path === initial.path))) throw new Error('The open CONNECT document changed.');
    return base?.kind === 'document' ? base.documentId ?? base.path : undefined;
  };
  const submit = async (answer: Partial<ConnectNvlImportArgs> = {}) => {
    if (running.current || (!operation.current && (!preview || loading || !options.senderAddress?.trim()))) return;
    running.current = true; setBusy(true); setError('');
    try {
      checkDocument();
      if (!operation.current) {
        const result = structuredClone(preview!);
        const reasons = nvlExportCollisions(result.files, getConnectSnapshot().interfaces, targetInterfaceId);
        if (reasons.length) throw new Error(reasons.join('\n'));
        operation.current = { result, next: 0, downloaded: 0, apply: apply && gatewaySupportsNvl(), network: previewNetwork.current, choice: {} };
      }
      const op = operation.current;
      Object.assign(op.choice, answer);
      const check = (files = op.result.files) => {
        checkDocument();
        const current = getConnectSnapshot().interfaces;
        if (nvlExportNetwork(current.find(i => i.id === targetInterfaceId)?.udp) !== op.network) throw new Error('The saved interface settings changed. Close and export again.');
        const reasons = nvlExportCollisions(files, current, targetInterfaceId);
        if (reasons.length) throw new Error(reasons.join('\n'));
      };
      check();
      while (op.downloaded < op.result.files.length) {
        const file = op.result.files[op.downloaded];
        downloadTextFile(file.content, file.fileName); op.downloaded++;
      }
      if (op.apply) while (op.next < op.result.files.length) {
        const file = op.result.files[op.next];
        check([file]);
        const current = getConnectSnapshot().interfaces.find(i => i.id === targetInterfaceId)!;
        const result = await commandRegistry.execute<Decision | { imported: true; conflicts: string[] }>('connect.nvlImport', {
          ...op.choice, targetInterfaceId, direction: file.direction, list: structuredClone(file.list), signals: structuredClone(file.signals),
          allowWebToPlc: current.allowWebToPlc ?? false, document: checkDocument(),
        }, { origin: 'ui', ...(viewer ? { viewer } : {}) });
        checkDocument();
        if (!result.ok) throw new Error(result.reason);
        if ('decision' in result.value) { setDecision(result.value); return; }
        op.next++; setDecision(null);
        if (result.value.conflicts.length) throw new Error(`Imported with conflicts: ${result.value.conflicts.join('; ')}`);
      }
      onClose();
    } catch (e) { setDecision(null); setError(String(e)); }
    finally { running.current = false; if (alive.current) setBusy(false); }
  };
  return { target, capable: gatewaySupportsNvl(snapshot), model, options, setOptions, exclude, setExclude, rejected, apply, setApply,
    preview: operation.current?.result ?? preview, problem, error, busy, loading, decision, submit,
    frozen: !!operation.current, completed: operation.current?.next ?? 0 };
}
