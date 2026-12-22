// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

import { lazy, Suspense, useState, useSyncExternalStore, useCallback } from 'react';
import { Box, Typography, Button, TextField, Checkbox, DialogTitle, DialogContent, DialogActions } from '@mui/material';
import { RvDialog } from '../RvDialog';
import { Edit } from '@mui/icons-material';
import { subscribeConnectStore, getConnectSnapshot, ConnectConfigOpsRejectedError } from '../connect-state';
import { updateInterface, fetchInterfaces } from '../connect-config-ops';
// Lazy: the CODESYS 4 source block is only needed for a Modbus client (keeps it out of the eager graph).
const Codesys4SourceFields = lazy(() => import('../connect-codesys4-source-fields').then(m => ({ default: m.Codesys4SourceFields })));
import { TWINCAT_SETTINGS_DEFAULTS, MODBUS_SETTINGS_DEFAULTS, MODBUS_SERVER_SETTINGS_DEFAULTS, ETHERNETIP_SETTINGS_DEFAULTS, CTRLX_SETTINGS_DEFAULTS, CTRLXDATALAYER_SETTINGS_DEFAULTS, ROS_SETTINGS_DEFAULTS, ROS_TOPIC_DEFAULTS, KEBA_SETTINGS_DEFAULTS, FESTO_SETTINGS_DEFAULTS, FANUC_SETTINGS_DEFAULTS, YASKAWA_SETTINGS_DEFAULTS, STAUBLI_SETTINGS_DEFAULTS, DENSO_SETTINGS_DEFAULTS, ABB_ROBOTSTUDIO_SETTINGS_DEFAULTS, PLCSIMADVANCED_SETTINGS_DEFAULTS, PVI_SETTINGS_DEFAULTS, S7_SETTINGS_DEFAULTS, KUKA_SETTINGS_DEFAULTS, KUKARSI_SETTINGS_DEFAULTS, UNIVERSALROBOTS_SETTINGS_DEFAULTS, IGUSREBEL_SETTINGS_DEFAULTS, MITSUBISHI_SETTINGS_DEFAULTS, UDP_SETTINGS_DEFAULTS, WEBSOCKETREALTIME_SETTINGS_DEFAULTS, WINMODY200_SETTINGS_DEFAULTS, ROBODK_SETTINGS_DEFAULTS, WANDELBOTSNOVA_SETTINGS_DEFAULTS } from '../connect-profiles';
import type { ConnectInterface, TwinCatSettings, ModbusSettings, EthernetIpSettings, CtrlXSettings, CtrlXDataLayerSettings, RosSettings, KebaSettings, FestoSettings, FanucSettings, YaskawaSettings, StaubliSettings, DensoSettings, AbbRobotStudioSettings, PlcSimAdvancedSettings, PviSettings, S7Settings, KukaSettings, KukaRsiSettings, UniversalRobotsSettings, IgusRebelSettings, MitsubishiSettings, UdpSettings, WebSocketRealtimeSettings, WinmodY200Settings, RoboDkSettings, WandelbotsNovaSettings } from '../connect-types';
import { ISA_RED } from '../isa-colors';
import { interfaceTypeLabel } from '../connect-panel-shared';
import { useConfigEditHold } from './connect-panel-hooks';
import { S7FieldsBlock, TwinCatFieldsBlock, ModbusFieldsBlock, EthernetIpFieldsBlock, MitsubishiFieldsBlock, WinmodY200FieldsBlock, PlcSimAdvancedFieldsBlock, PviFieldsBlock } from './fields/plc-fields';
import { CtrlXFieldsBlock, CtrlXDataLayerFieldsBlock, KebaFieldsBlock } from './fields/ctrlx-fields';
import { RosFieldsBlock, UdpFieldsBlock, WebSocketRealtimeFieldsBlock } from './fields/network-fields';
import { FestoFieldsBlock, FanucFieldsBlock, YaskawaFieldsBlock, StaubliFieldsBlock, DensoFieldsBlock, KukaFieldsBlock, KukaRsiFieldsBlock, UniversalRobotsFieldsBlock, IgusRebelFieldsBlock, RoboDkFieldsBlock, WandelbotsNovaFieldsBlock, AbbRobotStudioFieldsBlock } from './fields/robot-fields';
import { DecimalTextField } from './fields/field-controls';
import { MqttSettingsFields } from './MqttSettingsFields';
import type { MqttSettings } from '../connect-types';


/**
 * The text a refused interface save shows in the edit dialog. A rejected batch lists each reason
 * CONNECT gave on its own line; any other failure shows its message.
 */
export function saveErrorText(err: unknown): string {
  if (err instanceof ConnectConfigOpsRejectedError && err.errors.length > 0) {
    return `CONNECT rejected the change, nothing was saved:\n${err.errors.join('\n')}`;
  }
  return err instanceof Error && err.message ? err.message : 'Saving the interface settings failed.';
}

export function EditInterfaceDialog({ iface, open, onClose }: { iface: ConnectInterface; open: boolean; onClose: () => void }) {
  useConfigEditHold(open);
  const snapshot = useSyncExternalStore(subscribeConnectStore, getConnectSnapshot);
  const supportsWriteResync = snapshot.interfaceStatus[iface.id]?.writeHealth !== undefined;
  // ── Common fields — unchanged behavior (Enabled, UpdateCycleMs) plus AllowWebToPlc ──
  const [enabled, setEnabled] = useState(iface.enabled);
  const [updateCycleMs, setUpdateCycleMs] = useState(String(iface.updateCycleMs ?? 50));
  const [writeRefreshSec, setWriteRefreshSec] = useState(iface.writeRefreshSec ?? 0);
  const [allowWebToPlc, setAllowWebToPlc] = useState(Boolean(iface.allowWebToPlc));

  // ── Flat type-specific fields (OpcUa / S7 / MQTT) — unchanged ──
  const [endpoint, setEndpoint] = useState((iface.endpoint as string) ?? 'opc.tcp://localhost:4840');
  const [ipAddress, setIpAddress] = useState((iface.ipAddress as string) ?? '192.168.1.50');
  const [rack, setRack] = useState(String(iface.rack ?? 0));
  const [slot, setSlot] = useState(String(iface.slot ?? 1));
  const [brokerUrl, setBrokerUrl] = useState((iface.brokerUrl as string) ?? 'mqtt://localhost:1883');
  const [mqtt, setMqtt] = useState<MqttSettings>(() => ({ protocolVersion: '5.0', ...iface.mqtt, password: null }));
  const patchMqtt = useCallback((patch: Partial<MqttSettings>) => setMqtt(prev => ({ ...prev, ...patch })), []);

  // ── Nested settings blocks — seeded from the existing interface, falling back to
  // backend defaults for any field a legacy/partial config doesn't have yet. ──
  const [twinCat, setTwinCat] = useState<TwinCatSettings>(
    () => ({ ...TWINCAT_SETTINGS_DEFAULTS, ...iface.twinCat }),
  );
  const [modbus, setModbus] = useState<ModbusSettings>(() => ({
    ...(iface.type === 'ModbusServer' ? MODBUS_SERVER_SETTINGS_DEFAULTS : MODBUS_SETTINGS_DEFAULTS),
    ...iface.modbus,
  }));
  const [ethernetIp, setEthernetIp] = useState<EthernetIpSettings>(
    () => ({ ...ETHERNETIP_SETTINGS_DEFAULTS, ...iface.ethernetIp }),
  );
  const [ctrlX, setCtrlX] = useState<CtrlXSettings>(
    () => ({ ...CTRLX_SETTINGS_DEFAULTS, ...iface.ctrlX }),
  );
  const [ctrlXDataLayer, setCtrlXDataLayer] = useState<CtrlXDataLayerSettings>(() => ({
    ...CTRLXDATALAYER_SETTINGS_DEFAULTS,
    ...iface.ctrlXDataLayer,
    browseRootPaths: [
      ...(iface.ctrlXDataLayer?.browseRootPaths ?? CTRLXDATALAYER_SETTINGS_DEFAULTS.browseRootPaths),
    ],
  }));
  const [ros, setRos] = useState<RosSettings>(() => ({
    ...ROS_SETTINGS_DEFAULTS,
    ...iface.ros,
    // Leave credentials omitted until edited; CONNECT preserves an omitted/null token on save.
    token: undefined,
    topics: (iface.ros?.topics ?? []).map(topic => ({
      ...ROS_TOPIC_DEFAULTS, ...topic, jointNames: [...(topic.jointNames ?? [])],
    })),
    services: (iface.ros?.services ?? []).map(service => ({ ...service })),
  }));
  const [keba, setKeba] = useState<KebaSettings>(
    () => ({ ...KEBA_SETTINGS_DEFAULTS, ...iface.keba }),
  );
  const [festo, setFesto] = useState<FestoSettings>(
    () => ({ ...FESTO_SETTINGS_DEFAULTS, ...iface.festo }),
  );
  const [fanuc, setFanuc] = useState<FanucSettings>(
    () => ({ ...FANUC_SETTINGS_DEFAULTS, ...iface.fanuc }),
  );
  const [yaskawa, setYaskawa] = useState<YaskawaSettings>(
    () => ({ ...YASKAWA_SETTINGS_DEFAULTS, ...iface.yaskawa, pulsesPerDegree: [...(iface.yaskawa?.pulsesPerDegree ?? [])] }),
  );
  const [staubli, setStaubli] = useState<StaubliSettings>(
    () => ({ ...STAUBLI_SETTINGS_DEFAULTS, ...iface.staubli }),
  );
  const [denso, setDenso] = useState<DensoSettings>(
    () => ({ ...DENSO_SETTINGS_DEFAULTS, ...iface.denso }),
  );
  const [s7, setS7] = useState<S7Settings>(() => ({ ...S7_SETTINGS_DEFAULTS, ...iface.s7 }));
  const [kuka, setKuka] = useState<KukaSettings>(() => ({ ...KUKA_SETTINGS_DEFAULTS, ...iface.kuka }));
  const [kukaRsi, setKukaRsi] = useState<KukaRsiSettings>(() => ({ ...KUKARSI_SETTINGS_DEFAULTS, ...iface.kukaRsi }));
  const [universalRobots, setUniversalRobots] = useState<UniversalRobotsSettings>(
    () => ({ ...UNIVERSALROBOTS_SETTINGS_DEFAULTS, ...iface.universalRobots }),
  );
  const [igusRebel, setIgusRebel] = useState<IgusRebelSettings>(() => ({ ...IGUSREBEL_SETTINGS_DEFAULTS, ...iface.igusRebel }));
  const [mitsubishi, setMitsubishi] = useState<MitsubishiSettings>(
    () => ({ ...MITSUBISHI_SETTINGS_DEFAULTS, ...iface.mitsubishi }),
  );
  const [udp, setUdp] = useState<UdpSettings>(() => ({ ...UDP_SETTINGS_DEFAULTS, ...iface.udp }));
  const [webSocketRealtime, setWebSocketRealtime] = useState<WebSocketRealtimeSettings>(() => ({
    ...WEBSOCKETREALTIME_SETTINGS_DEFAULTS,
    ...iface.webSocketRealtime,
    allowedOrigins: [...(iface.webSocketRealtime?.allowedOrigins ?? WEBSOCKETREALTIME_SETTINGS_DEFAULTS.allowedOrigins)],
    inputPatterns: [...(iface.webSocketRealtime?.inputPatterns ?? WEBSOCKETREALTIME_SETTINGS_DEFAULTS.inputPatterns)],
    outputPatterns: [...(iface.webSocketRealtime?.outputPatterns ?? WEBSOCKETREALTIME_SETTINGS_DEFAULTS.outputPatterns)],
  }));
  const [winmodY200, setWinmodY200] = useState<WinmodY200Settings>(
    () => ({ ...WINMODY200_SETTINGS_DEFAULTS, ...iface.winmodY200 }),
  );
  const [roboDk, setRoboDk] = useState<RoboDkSettings>(() => ({ ...ROBODK_SETTINGS_DEFAULTS, ...iface.roboDk }));
  const [wandelbotsNova, setWandelbotsNova] = useState<WandelbotsNovaSettings>(
    () => ({ ...WANDELBOTSNOVA_SETTINGS_DEFAULTS, ...iface.wandelbotsNova }),
  );
  const [abbRobotStudio, setAbbRobotStudio] = useState<AbbRobotStudioSettings>(
    () => ({ ...ABB_ROBOTSTUDIO_SETTINGS_DEFAULTS, ...iface.abbRobotStudio }),
  );
  const [plcSimAdvanced, setPlcSimAdvanced] = useState<PlcSimAdvancedSettings>(() => ({
    ...PLCSIMADVANCED_SETTINGS_DEFAULTS,
    ...iface.plcSimAdvanced,
    regExImportSignals: [...(iface.plcSimAdvanced?.regExImportSignals ?? [])],
    regExSkipSignals: [...(iface.plcSimAdvanced?.regExSkipSignals ?? [])],
    regExSymbolIsInput: [...(iface.plcSimAdvanced?.regExSymbolIsInput ?? [])],
  }));
  const [pvi, setPvi] = useState<PviSettings>(() => ({ ...PVI_SETTINGS_DEFAULTS, ...iface.pvi }));

  const patchTwinCat = useCallback((patch: Partial<TwinCatSettings>) => setTwinCat(prev => ({ ...prev, ...patch })), []);
  const patchModbus = useCallback((patch: Partial<ModbusSettings>) => setModbus(prev => ({ ...prev, ...patch })), []);
  const patchEthernetIp = useCallback((patch: Partial<EthernetIpSettings>) => setEthernetIp(prev => ({ ...prev, ...patch })), []);
  const patchCtrlX = useCallback((patch: Partial<CtrlXSettings>) => setCtrlX(prev => ({ ...prev, ...patch })), []);
  const patchCtrlXDataLayer = useCallback((patch: Partial<CtrlXDataLayerSettings>) => setCtrlXDataLayer(prev => ({ ...prev, ...patch })), []);
  const patchRos = useCallback((patch: Partial<RosSettings>) => setRos(prev => ({ ...prev, ...patch })), []);
  const patchKeba = useCallback((patch: Partial<KebaSettings>) => setKeba(prev => ({ ...prev, ...patch })), []);
  const patchFesto = useCallback((patch: Partial<FestoSettings>) => setFesto(prev => ({ ...prev, ...patch })), []);
  const patchFanuc = useCallback((patch: Partial<FanucSettings>) => setFanuc(prev => ({ ...prev, ...patch })), []);
  const patchYaskawa = useCallback((patch: Partial<YaskawaSettings>) => setYaskawa(prev => ({ ...prev, ...patch })), []);
  const patchStaubli = useCallback((patch: Partial<StaubliSettings>) => setStaubli(prev => ({ ...prev, ...patch })), []);
  const patchDenso = useCallback((patch: Partial<DensoSettings>) => setDenso(prev => ({ ...prev, ...patch })), []);
  const patchS7 = useCallback((patch: Partial<S7Settings>) => setS7(prev => ({ ...prev, ...patch })), []);
  const patchKuka = useCallback((patch: Partial<KukaSettings>) => setKuka(prev => ({ ...prev, ...patch })), []);
  const patchKukaRsi = useCallback((patch: Partial<KukaRsiSettings>) => setKukaRsi(prev => ({ ...prev, ...patch })), []);
  const patchUniversalRobots = useCallback((patch: Partial<UniversalRobotsSettings>) => setUniversalRobots(prev => ({ ...prev, ...patch })), []);
  const patchIgusRebel = useCallback((patch: Partial<IgusRebelSettings>) => setIgusRebel(prev => ({ ...prev, ...patch })), []);
  const patchMitsubishi = useCallback((patch: Partial<MitsubishiSettings>) => setMitsubishi(prev => ({ ...prev, ...patch })), []);
  const patchUdp = useCallback((patch: Partial<UdpSettings>) => setUdp(prev => ({ ...prev, ...patch })), []);
  const patchWebSocketRealtime = useCallback((patch: Partial<WebSocketRealtimeSettings>) => setWebSocketRealtime(prev => ({ ...prev, ...patch })), []);
  const patchWinmodY200 = useCallback((patch: Partial<WinmodY200Settings>) => setWinmodY200(prev => ({ ...prev, ...patch })), []);
  const patchRoboDk = useCallback((patch: Partial<RoboDkSettings>) => setRoboDk(prev => ({ ...prev, ...patch })), []);
  const patchWandelbotsNova = useCallback((patch: Partial<WandelbotsNovaSettings>) => setWandelbotsNova(prev => ({ ...prev, ...patch })), []);
  const patchAbbRobotStudio = useCallback((patch: Partial<AbbRobotStudioSettings>) => setAbbRobotStudio(prev => ({ ...prev, ...patch })), []);
  const patchPlcSimAdvanced = useCallback((patch: Partial<PlcSimAdvancedSettings>) => setPlcSimAdvanced(prev => ({ ...prev, ...patch })), []);
  const patchPvi = useCallback((patch: Partial<PviSettings>) => setPvi(prev => ({ ...prev, ...patch })), []);

  const [saving, setSaving] = useState(false);
  // A save CONNECT refuses keeps the dialog open and says why (it used to close silently or not at all).
  const [saveError, setSaveError] = useState<string | null>(null);

  const handleSave = useCallback(async () => {
    setSaving(true);
    setSaveError(null);
    try {
      const updates: Partial<ConnectInterface> = {
        ...(supportsWriteResync ? { writeRefreshSec } : {}),
        enabled,
        updateCycleMs: parseInt(updateCycleMs, 10) || 50,
        allowWebToPlc,
      };
      if (iface.type === 'OpcUa') updates.endpoint = endpoint;
      else if (iface.type === 'S7') {
        updates.ipAddress = ipAddress; updates.rack = parseInt(rack, 10); updates.slot = parseInt(slot, 10);
        updates.s7 = s7;
      }
      else if (iface.type === 'MQTT') { updates.brokerUrl = brokerUrl; updates.mqtt = mqtt; }
      else if (iface.type === 'TwinCat') updates.twinCat = twinCat;
      else if (iface.type === 'Modbus' || iface.type === 'ModbusServer') updates.modbus = modbus;
      else if (iface.type === 'EthernetIp') updates.ethernetIp = ethernetIp;
      else if (iface.type === 'CtrlX') updates.ctrlX = ctrlX;
      else if (iface.type === 'CtrlXDataLayer') updates.ctrlXDataLayer = ctrlXDataLayer;
      else if (iface.type === 'Ros') updates.ros = ros;
      else if (iface.type === 'Keba') updates.keba = keba;
      else if (iface.type === 'Festo') updates.festo = festo;
      else if (iface.type === 'Fanuc') updates.fanuc = fanuc;
      else if (iface.type === 'Yaskawa') updates.yaskawa = yaskawa;
      else if (iface.type === 'Staubli') updates.staubli = staubli;
      else if (iface.type === 'Denso') updates.denso = denso;
      else if (iface.type === 'Kuka') updates.kuka = kuka;
      else if (iface.type === 'KukaRsi') updates.kukaRsi = kukaRsi;
      else if (iface.type === 'UniversalRobots') updates.universalRobots = universalRobots;
      else if (iface.type === 'IgusRebel') updates.igusRebel = igusRebel;
      else if (iface.type === 'Mitsubishi') updates.mitsubishi = mitsubishi;
      else if (iface.type === 'Udp') updates.udp = udp;
      else if (iface.type === 'WebSocketRealtime') updates.webSocketRealtime = webSocketRealtime;
      else if (iface.type === 'WinmodY200') updates.winmodY200 = winmodY200;
      else if (iface.type === 'RoboDk') updates.roboDk = roboDk;
      else if (iface.type === 'WandelbotsNova') updates.wandelbotsNova = wandelbotsNova;
      else if (iface.type === 'AbbRobotStudio') updates.abbRobotStudio = abbRobotStudio;
      else if (iface.type === 'PlcSimAdvanced') updates.plcSimAdvanced = plcSimAdvanced;
      else if (iface.type === 'Pvi') updates.pvi = pvi;
      await updateInterface(iface.id, updates);
      onClose();
    } catch (err) {
      setSaveError(saveErrorText(err));
    }
    setSaving(false);
  }, [iface, endpoint, ipAddress, rack, slot, brokerUrl, mqtt, enabled, updateCycleMs, writeRefreshSec, supportsWriteResync, allowWebToPlc, twinCat, modbus, ethernetIp, ctrlX, ctrlXDataLayer, ros, keba, festo, fanuc, yaskawa, staubli, denso, s7, kuka, kukaRsi, universalRobots, igusRebel, mitsubishi, udp, webSocketRealtime, winmodY200, roboDk, wandelbotsNova, abbRobotStudio, plcSimAdvanced, pvi, onClose]);

  return (
    <RvDialog open={open} onClose={onClose} maxWidth={iface.type === 'Ros' ? 'md' : 'xs'} fullWidth>
      <DialogTitle sx={{ display: 'flex', alignItems: 'center', gap: 1, fontSize: 14 }}>
        <Edit sx={{ color: 'primary.main' }} />
        Edit {interfaceTypeLabel(iface)} Interface
      </DialogTitle>
      <DialogContent>
        <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, mt: 1, mb: 0.5 }}>
          <Checkbox checked={enabled} onChange={(e) => setEnabled(e.target.checked)} size="small" />
          <Typography sx={{ fontSize: 13 }}>Enabled</Typography>
        </Box>
        {iface.type !== 'Staubli' && (
          <>
            <Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
              <Checkbox checked={allowWebToPlc} onChange={(e) => setAllowWebToPlc(e.target.checked)} size="small" />
              <Typography sx={{ fontSize: 13 }}>Allow Web → PLC writes</Typography>
            </Box>
            <Typography sx={{ fontSize: 10, color: 'rgba(255,255,255,0.6)', ml: 4.5, mt: -0.5, mb: 1.5, lineHeight: 1.5 }}>
              Lets viewer users write signal values back to the PLC. Leave off for monitor-only delivery.
            </Typography>
          </>
        )}

        {iface.type === 'OpcUa' && (
          <TextField fullWidth size="small" label="Endpoint URL" value={endpoint} onChange={(e) => setEndpoint(e.target.value)} sx={{ mb: 1 }} />
        )}

        {iface.type === 'S7' && (
          <>
            <TextField fullWidth size="small" label="IP Address" value={ipAddress} onChange={(e) => setIpAddress(e.target.value)} sx={{ mb: 1 }} />
            <Box sx={{ display: 'flex', gap: 1 }}>
              <TextField size="small" label="Rack" value={rack} onChange={(e) => setRack(e.target.value)} sx={{ flex: 1 }} />
              <TextField size="small" label="Slot" value={slot} onChange={(e) => setSlot(e.target.value)} sx={{ flex: 1 }} />
            </Box>
            <S7FieldsBlock value={s7} onChange={patchS7} />
          </>
        )}

        {iface.type === 'MQTT' && (
          <>
            <TextField fullWidth size="small" label="Broker URL" value={brokerUrl} onChange={(e) => setBrokerUrl(e.target.value)} sx={{ mb: 1 }} />
            <MqttSettingsFields value={mqtt} onChange={patchMqtt} brokerUrl={brokerUrl} />
          </>
        )}

        {iface.type === 'TwinCat' && <TwinCatFieldsBlock value={twinCat} onChange={patchTwinCat} />}

        {(iface.type === 'Modbus' || iface.type === 'ModbusServer') && (
          <>
            {iface.type === 'Modbus' && (
              <Suspense fallback={null}>
                <Codesys4SourceFields interfaceId={iface.id} value={modbus.projectSource}
                  onChange={projectSource => patchModbus({ projectSource })}
                  onApplied={async () => {
                    await fetchInterfaces();
                    const fresh = getConnectSnapshot().interfaces.find(i => i.id === iface.id)?.modbus;
                    if (fresh) patchModbus(fresh);
                  }} />
              </Suspense>
            )}
            <ModbusFieldsBlock value={modbus} onChange={patchModbus} isServerMode={iface.type === 'ModbusServer'} />
          </>
        )}

        {iface.type === 'EthernetIp' && <EthernetIpFieldsBlock value={ethernetIp} onChange={patchEthernetIp} />}

        {iface.type === 'CtrlX' && <CtrlXFieldsBlock value={ctrlX} onChange={patchCtrlX} />}

        {iface.type === 'CtrlXDataLayer' && (
          <CtrlXDataLayerFieldsBlock value={ctrlXDataLayer} onChange={patchCtrlXDataLayer} />
        )}

        {iface.type === 'Ros' && <RosFieldsBlock value={ros} onChange={patchRos} />}

        {iface.type === 'Keba' && <KebaFieldsBlock value={keba} onChange={patchKeba} />}

        {iface.type === 'Festo' && <FestoFieldsBlock value={festo} onChange={patchFesto} />}

        {iface.type === 'Fanuc' && <FanucFieldsBlock value={fanuc} onChange={patchFanuc} />}
        {iface.type === 'Yaskawa' && <YaskawaFieldsBlock value={yaskawa} onChange={patchYaskawa} />}
        {iface.type === 'Staubli' && <StaubliFieldsBlock value={staubli} onChange={patchStaubli} />}

        {iface.type === 'Denso' && <DensoFieldsBlock value={denso} onChange={patchDenso} />}

        {iface.type === 'Kuka' && <KukaFieldsBlock value={kuka} onChange={patchKuka} />}

        {iface.type === 'KukaRsi' && <KukaRsiFieldsBlock value={kukaRsi} onChange={patchKukaRsi} />}

        {iface.type === 'UniversalRobots' && <UniversalRobotsFieldsBlock value={universalRobots} onChange={patchUniversalRobots} />}

        {iface.type === 'IgusRebel' && <IgusRebelFieldsBlock value={igusRebel} onChange={patchIgusRebel} />}

        {iface.type === 'Mitsubishi' && <MitsubishiFieldsBlock value={mitsubishi} onChange={patchMitsubishi} />}

        {iface.type === 'Udp' && <UdpFieldsBlock interfaceId={iface.id} value={udp} onChange={patchUdp} />}

        {iface.type === 'WebSocketRealtime' && <WebSocketRealtimeFieldsBlock value={webSocketRealtime} onChange={patchWebSocketRealtime} />}

        {iface.type === 'WinmodY200' && <WinmodY200FieldsBlock value={winmodY200} onChange={patchWinmodY200} />}

        {iface.type === 'RoboDk' && <RoboDkFieldsBlock value={roboDk} onChange={patchRoboDk} />}

        {iface.type === 'WandelbotsNova' && <WandelbotsNovaFieldsBlock value={wandelbotsNova} onChange={patchWandelbotsNova} />}

        {iface.type === 'AbbRobotStudio' && <AbbRobotStudioFieldsBlock value={abbRobotStudio} onChange={patchAbbRobotStudio} />}

        {iface.type === 'PlcSimAdvanced' && <PlcSimAdvancedFieldsBlock value={plcSimAdvanced} onChange={patchPlcSimAdvanced} />}

        {iface.type === 'Pvi' && <PviFieldsBlock value={pvi} onChange={patchPvi} />}

        <TextField fullWidth size="small" label="Update Cycle (ms)" value={updateCycleMs} onChange={(e) => setUpdateCycleMs(e.target.value)} sx={{ mt: 1 }} />
        {supportsWriteResync && <DecimalTextField label="Write refresh (s, 0 = off)" value={writeRefreshSec} validationText="Enter a whole number from 0 to 3600." validate={value => Number.isInteger(value) && value >= 0 && value <= 3600} onCommit={value => {
          if (Number.isInteger(value) && value >= 0 && value <= 3600) setWriteRefreshSec(value);
        }} />}

        {saveError && (
          <Typography role="alert" data-testid="edit-interface-save-error" sx={{ fontSize: 11, color: ISA_RED, mt: 1, whiteSpace: 'pre-line' }}>
            {saveError}
          </Typography>
        )}
      </DialogContent>
      <DialogActions>
        <Button onClick={onClose} sx={{ textTransform: 'none' }}>Cancel</Button>
        <Button variant="contained" onClick={handleSave} disabled={saving} sx={{ textTransform: 'none' }}>
          {saving ? 'Saving...' : 'Save'}
        </Button>
      </DialogActions>
    </RvDialog>
  );
}
