// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/** CONNECT addresses for a model signal. Only bound places get their own block.
 * Unbound targets share a single Bind action, including from the closed disclosure. */
import { lazy, Suspense, useEffect, useId, useMemo, useState, useSyncExternalStore } from 'react';
import { Box, Chip, IconButton, Link, Menu, MenuItem, Tooltip, Typography } from '@mui/material';
import { Clear, Edit } from '@mui/icons-material';
import type { RVViewer } from '../rv-viewer';
import { addressRuleFor } from '../import/rv-iface-signal-slots';
import { collectModelPlcSignals } from '../import/rv-model-plc-signals';
import {
  _configTarget, _isConfigTarget, findSignalInContainer, getConnectSnapshot, getSignalSchema,
  isModelManagedInterfaceType, subscribeConnectStore, getConnectBridges, reloadConnectBridges, subscribeConnectBridges,
} from './connect-state';
import type { ConnectInterface } from './connect-types';
import { InspectorRow, INSPECTOR_ROW_PX } from './rv-inspector-row';
import { DetailsDisclosure, InspectorSubheader } from './rv-inspector-blocks';
import { FieldMessage } from './rv-inspector-hint';
import { compareBrowse } from './signal-browse-status';
import { needsAddress, summarizeBinding, type BindingPlace, type BindingWarning } from './signal-inspector';
import { commandRegistry } from './rv-command-registry';
import type { SignalSetBindingArgs } from './editor-command-descriptors';
import { ACCENT, DIVIDER, FS, ICON_SIZE, INK_LOW, INK_MID, MONO, NEUTRAL, SUCCESS, WARN } from './shared-sx';

const SignalEditDialog = lazy(() => import('./SignalEditDialog').then(m => ({ default: m.SignalEditDialog })));

export function showInProblems(viewer: RVViewer | null) {
  return {
    label: 'Show in Problems',
    onClick: () => { void commandRegistry.execute('ui.panel.open', { panelId: 'problems' }, {
      origin: 'ui', ...(viewer ? { viewer } : {}),
    }); },
  };
}

/**
 * Every place the symbol `name` could be bound in, across all connected interfaces.
 *
 * Model-managed interfaces (FMI, provisioned by the FMU plugin from the scene) are left out: their
 * signals ARE the model's FMU children, and a hand-made entry would fight the plugin.
 */
export function collectBindingPlaces(interfaces: readonly ConnectInterface[], name: string): BindingPlace[] {
  const out: BindingPlace[] = [];
  for (const iface of interfaces) {
    if (isModelManagedInterfaceType(iface.type)) continue;
    const schema = getSignalSchema(iface.type);
    out.push({
      key: iface.id,
      label: iface.topics?.length ? iface.id + ' (signals)' : iface.id,
      iface,
      signal: findSignalInContainer(iface, name),
      rule: addressRuleFor({}, schema),
    });
    for (const topic of iface.topics ?? []) {
      out.push({
        key: `${iface.id}#${topic.topic}`,
        label: `${iface.id} · ${topic.topic}`,
        iface,
        topic: topic.topic,
        mode: topic.mode,
        signal: findSignalInContainer(iface, name, topic.topic),
        rule: addressRuleFor({ topic: topic.topic, mode: topic.mode }, schema),
      });
    }
  }
  return out;
}

function StatusDot({ color }: { color: string }) {
  return <Box aria-hidden sx={{ width: ICON_SIZE.dot, height: ICON_SIZE.dot, borderRadius: '50%',
    flexShrink: 0, bgcolor: color }} />;
}

function WarningChip({ label }: { label: string }) {
  return <Chip size="small" variant="outlined" label={label}
    sx={{ color: WARN, borderColor: WARN, fontSize: FS.micro, maxWidth: '100%' }} />;
}

interface BindingProps {
  viewer: RVViewer | null;
  componentType: string;
  runtimeName: string;
  data: Record<string, unknown>;
  duplicate: boolean;
}

export function PlcBindingSection(props: BindingProps) {
  const { viewer, runtimeName, data, componentType } = props;
  const snap = useSyncExternalStore(subscribeConnectStore, getConnectSnapshot);
  const connected = snap.state === 'connected';
  const cache = connected && snap.browseCache && _isConfigTarget(snap.browseCache.target)
    && snap.browseCache.profile === snap.activeProfile ? snap.browseCache : undefined;
  const changes = useMemo(() => {
    const changed = new Map<string, string>();
    if (!cache) return changed;
    const comparisons = compareBrowse(snap.interfaces, cache, {
      ...collectModelPlcSignals(viewer).find(s => s.name === runtimeName),
      name: runtimeName, localName: String(data.Name ?? ''), type: componentType,
    });
    for (const { interfaceId, row, group } of comparisons) {
      if (row.status === 'already') continue;
      // Say what the controller reports when it differs from the configured address (design 18.12.).
      const reported = row.protocolAddress && row.protocolAddress !== row.existingAddress ? `PLC has ${row.protocolAddress}` : '';
      changed.set(interfaceId, reported || row.suggestion || row.reason || group);
    }
    return changed;
  }, [snap.interfaces, cache, viewer, runtimeName, data.Name, componentType]);
  const places = useMemo(() => connected ? collectBindingPlaces(snap.interfaces, runtimeName) : null,
    [connected, snap.interfaces, runtimeName]);
  if (!places?.length) {
    return <InspectorSubheader data-testid="rv-plc-binding-disabled" trailing={
      <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.5 }}>
        <StatusDot color={NEUTRAL} />
        <Typography data-testid="rv-plc-binding-hint" sx={{ fontSize: FS.label, color: INK_LOW }}>
          {summarizeBinding(places).text}
        </Typography>
      </Box>
    }>PLC binding</InspectorSubheader>;
  }
  return <PlcBindingDisclosure key={JSON.stringify([snap.serverUrl, snap.activeProfile, runtimeName])}
    {...props} places={places} changes={changes} />;
}

function PlcBindingDisclosure({ places, runtimeName, viewer, componentType, data, duplicate, changes }: BindingProps & {
  places: BindingPlace[]; changes: ReadonlyMap<string, string>;
}) {
  const [dialog, setDialog] = useState<BindingPlace | null>(null);
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  const [bindingError, setBindingError] = useState<{ key: string; reason: string } | null>(null);
  const originDataType = typeof data.OriginDataType === 'string' ? data.OriginDataType : '';
  const bridges = useSyncExternalStore(subscribeConnectBridges, getConnectBridges);
  useEffect(() => {
    if (!bridges.loaded) void reloadConnectBridges();
  }, [bridges.loaded]);

  const bound = places.filter(p => p.signal);
  const unbound = places.filter(p => !p.signal);
  const warnings: BindingWarning[] = [];
  if (duplicate) warnings.push('Duplicate symbol');
  if (bound.some(p => changes.has(p.iface.id))) warnings.push('Changed since last browse');
  const summary = summarizeBinding(places, warnings);
  const bind = viewer && unbound.length > 0 && (
    <Link component="button" type="button" variant="inherit" sx={{ color: ACCENT, verticalAlign: 'baseline' }}
      aria-haspopup={unbound.length > 1 ? 'menu' : undefined} aria-expanded={unbound.length > 1 ? !!anchor : undefined}
      onClick={e => unbound.length === 1 ? setDialog(unbound[0]) : setAnchor(e.currentTarget)}>
      Bind…
    </Link>
  );

  async function writeBinding(place: BindingPlace, draft?: SignalSetBindingArgs['dialog']) {
    if (!viewer) throw new Error('PLC binding is read-only');
    setBindingError(null);
    const args: SignalSetBindingArgs = {
      interfaceId: place.iface.id,
      ...(place.topic !== undefined ? { topic: place.topic } : {}),
      name: runtimeName,
      ...(draft ? { dialog: draft } : { remove: true }),
    };
    const target = _configTarget();
    const result = await commandRegistry.execute('editor.signalSetBinding', args, {
      viewer, origin: 'ui',
      isCurrent: () => _isConfigTarget(target) && getConnectSnapshot().interfaces.includes(place.iface),
    });
    if (!result.ok) throw new Error(result.reason);
  }

  return <Box sx={{ borderTop: 1, borderColor: DIVIDER }}>
    <DetailsDisclosure title="PLC binding" defaultOpen={false} data-testid="rv-plc-binding-section"
      trailing={summary.warnings.length > 0 && <WarningChip label={`⚠ ${summary.warnings.length}`} />}
      summaryWrap summary={<Box sx={{ pl: 2, pb: 0.5 }}>
        <Box sx={{ display: 'flex', alignItems: 'baseline', gap: 0.5, color: INK_MID }}>
          <StatusDot color={summary.status === 'multiple' ? WARN : bound.length ? SUCCESS : NEUTRAL} />
          <Box sx={{ minWidth: 0, flex: 1 }}>
            {summary.text} {!bound.length && bind}
            {summary.address && <Box component="span" title={summary.address} aria-label={summary.address}
              sx={{ display: 'block', fontFamily: MONO, direction: 'rtl', textAlign: 'left',
                whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
              <bdi>{summary.address}</bdi>
            </Box>}
          </Box>
        </Box>
        {summary.warnings.length > 0 && <Box sx={{ display: 'flex', flexWrap: 'wrap', gap: 0.5, mt: 0.5 }}>
          {summary.warnings.map(label => <WarningChip key={label} label={label} />)}
        </Box>}
      </Box>}>
      {bound.map(place => <BoundPlace key={place.key} place={place} viewer={viewer} runtimeName={runtimeName}
        change={changes.get(place.iface.id)} error={bindingError?.key === place.key ? bindingError.reason : undefined}
        onEdit={() => setDialog(place)}
        onRemove={() => void writeBinding(place).catch((error: Error) =>
          setBindingError({ key: place.key, reason: error.message }))} />)}
      {unbound.length > 0 && <Box sx={{ px: INSPECTOR_ROW_PX, py: 0.5, fontSize: FS.label, color: INK_LOW, overflowWrap: 'anywhere' }}>
        Not bound on <Box component="span" sx={{ fontFamily: MONO, color: INK_MID }}>
          {unbound.map(p => p.label).join(', ')}
        </Box> {bind}
      </Box>}
      {bridges.mappings?.filter(m => m.sourceSignal === runtimeName || m.destSignal === runtimeName)
        .map(m => <InspectorRow key={JSON.stringify([m.sourceSignal, m.destSignal])} label="Mapping">
          <Typography sx={{ fontSize: FS.label, color: INK_MID }}>
            {m.sourceSignal} → {m.destSignal}{!m.enabled && ' (disabled)'}
          </Typography>
        </InspectorRow>)}
    </DetailsDisclosure>
    {anchor && <Menu open anchorEl={anchor} onClose={() => setAnchor(null)}>
      {unbound.map(place => <MenuItem dense key={place.key} sx={{ fontFamily: MONO, fontSize: FS.label }}
        onClick={() => { setAnchor(null); setDialog(place); }}>{place.label}</MenuItem>)}
    </Menu>}
    {dialog && (
      <Suspense fallback={null}>
        <SignalEditDialog
          open
          onClose={() => setDialog(null)}
          onSave={async ({ signal, originalName }) => {
            await writeBinding(dialog, { signal, originalName });
            return { kind: 'saved' };
          }}
          iface={dialog.iface}
          schema={getSignalSchema(dialog.iface.type)}
          editSignal={dialog.signal}
          seed={{
            name: runtimeName,
            type: componentType,
            ...(originDataType ? { dataType: originDataType } : {}),
          }}
          topic={dialog.topic}
          mode={dialog.mode}
          isBound
          nameReadOnly
        />
      </Suspense>
    )}
  </Box>;
}

function BoundPlace({ place, runtimeName, viewer, change, error, onEdit, onRemove }: {
  place: BindingPlace; runtimeName: string; viewer: RVViewer | null; change?: string; error?: string;
  onEdit: () => void; onRemove: () => void;
}) {
  const id = useId();
  const required = needsAddress(place);
  const signal = place.signal!;
  const address = [signal.protocolAddress?.trim(), signal.dataType?.trim()].filter(Boolean).join(' · ');
  return <Box data-rv-binding={place.key} sx={{ py: 0.5 }}>
    <Box sx={{ display: 'flex', alignItems: 'baseline', gap: 1, px: INSPECTOR_ROW_PX }}>
      <StatusDot color={required ? WARN : SUCCESS} />
      <Box sx={{ minWidth: 0, flex: 1, fontSize: FS.label, overflowWrap: 'anywhere' }}>
        {place.topic == null ? place.label : place.iface.id}
        {place.topic != null && <Box component="span" sx={{ color: INK_LOW, fontFamily: MONO }}> · {place.topic}</Box>}
        {address && <Box sx={{ fontFamily: MONO, color: INK_MID }}>{address}</Box>}
        {signal.comment && <Box sx={{ color: INK_LOW, fontSize: FS.micro }}>PLC comment: {signal.comment}</Box>}
        {error && <Box role="alert" sx={{ color: 'error.main' }}>{error}</Box>}
      </Box>
      {viewer && <Box sx={{ display: 'flex', alignSelf: 'flex-start' }}>
        <Tooltip title="Change the address" disableInteractive>
          <IconButton size="small" aria-label={`Edit '${runtimeName}' on ${place.label}`} onClick={onEdit} sx={{ p: 0.25 }}>
            <Edit sx={{ fontSize: ICON_SIZE.xs, color: INK_LOW }} />
          </IconButton>
        </Tooltip>
        <Tooltip title="Remove the binding from this interface" disableInteractive>
          <IconButton size="small" aria-label={`Remove '${runtimeName}' from ${place.label}`} onClick={onRemove} sx={{ p: 0.25 }}>
            <Clear sx={{ fontSize: ICON_SIZE.xs, color: INK_LOW }} />
          </IconButton>
        </Tooltip>
      </Box>}
    </Box>
    {required && <FieldMessage id={`${id}-address`} severity="warning" action={showInProblems(viewer)}
      text="Address required — the gateway skips this signal." />}
    {change && <FieldMessage id={`${id}-browse`} severity="warning" text={`Changed since last browse: ${change}`} />}
  </Box>;
}
