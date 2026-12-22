// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/** CONNECT types (plan-2364). */

import type { AutoMapReport } from '../import/rv-plc-automap';
import type { ReconcileReport } from '../import/rv-signal-reconcile';
import type { S7Tag } from '../import/s7-tag-table';
import type { SewJsonTopicOptions, SewSymbolRow, UdpImportSignal } from '../import/sew-symbol-table';
import type { MappingConversion } from './connect-mapping-options';


// ── Types ──────────────────────────────────────────────────────────────

export type ConnectState = 'disconnected' | 'connecting' | 'connected' | 'error';

export interface ConnectWriteHealth {
  resyncCount: number;
  failedWrites: number;
  requeued: number;
  droppedOverflow: number;
  held: boolean;
  holdOutcome?: string | null;
  refusedWrites?: number;
  lastResyncReason?: string | null;
}

export interface ConnectWriteResyncResult {
  interfaces: string[];
  message?: string;
}
export interface ConnectWriteResyncTransport {
  readonly writeResyncAvailable: boolean;
  requestWriteResync(interfaceId?: string): Promise<ConnectWriteResyncResult>;
}

export interface ConnectInterfaceSignal {
  protocolAddress: string;
  name: string;
  type: string;
  /** Siemens data type for ProcessImage signals (Bool/Word/Int/...). Optional for legacy signals. */
  dataType?: string;
  /** Free-text comment from the imported tag table (column 4). Shown in the signal browse list. */
  comment?: string;
  record: boolean;
  /**
   * OPC UA acquisition (CONNECT `SignalConfig.SubscribeValue`, plan-235 B2). Carried through every
   * edit so a dialog save never resets it to the gateway default (plan-2025 F10).
   */
  subscribeValue?: boolean;
  /** OPC UA acquisition: poll the value instead of / in addition to the subscription. */
  pollValue?: boolean;
  /** OPC UA acquisition: poll cycle in milliseconds. */
  pollCycleMs?: number;
}

/**
 * Payload mode of one MQTT topic (CONNECT `MqttTopicConfig.Mode`).
 *   Single       — one scalar per topic
 *   ProcessImage — a raw Siemens byte image decoded by tag-table offsets
 *   Json         — a flat JSON object `{"Name": value, …}` (plan-457, SEW MOVI-C)
 *   SparkplugB   — a read-only Sparkplug B container (plan-2595, Ignition); its topic is the
 *                  filter CONNECT derives from {@link ConnectMqttTopic.sparkplug}
 */
export type MqttTopicMode = 'Single' | 'ProcessImage' | 'Json' | 'SparkplugB';

/**
 * Settings of one Sparkplug B container (CONNECT `MqttSparkplugSettings`, plan-2595). CONNECT is a
 * passive Sparkplug participant; `allowRebirth` only lets it send a rate-limited Rebirth NCMD.
 */
export interface MqttSparkplugSettings {
  /** Sparkplug group id (required, one topic level: no `/`, `+` or `#`). */
  groupId: string;
  /** Edge node id; empty = every edge node of the group. */
  edgeNodeId: string;
  /** Allow CONNECT to send a Rebirth NCMD to a concrete edge node. Default false. */
  allowRebirth: boolean;
  /** At most one Rebirth per edge node within this many seconds (5..3600, default 30). */
  rebirthMinIntervalSec: number;
}

/** Payload encoding of a Json topic (CONNECT `MqttTopicConfig.Encoding`). */
export type MqttEncoding = 'Utf8' | 'WString' | 'Auto';

/** MQTT topic config — one topic carries a Single scalar, a ProcessImage byte array or a Json object. */
export interface ConnectMqttTopic {
  topic: string;
  mode: MqttTopicMode;
  /** MQTT QoS level (CONNECT `MqttTopicConfig.Qos`). Default 1. */
  qos?: number;
  /** MQTT retained flag (CONNECT `MqttTopicConfig.Retained`). Default true. */
  retained?: boolean;
  /** Json mode only: payload encoding. Default `Auto` (BOM, then null-byte heuristic). */
  encoding?: MqttEncoding;
  /** Json mode only: cyclic publish interval in milliseconds for PLCInput signals. Default 100. */
  publishIntervalMs?: number;
  /** SparkplugB mode only (plan-2595): group / edge node of the container; absent for every other mode. */
  sparkplug?: MqttSparkplugSettings;
  signals?: ConnectInterfaceSignal[];
}

// ── Interface Types & Nested Protocol Settings (plan-243 parity) ────────
//
// GET /config/interfaces and the ASP.NET Core minimal-API JSON default both
// use camelCase (System.Text.Json's default naming policy for minimal APIs),
// so every field below — including the nested settings blocks' own field
// names — mirrors `ProtocolSettings.cs`/`InterfaceConfig.cs` with the first
// letter of each identifier lowercased (`TwinCat.NetId` → `twinCat.netId`).

/** All interface types the CONNECT gateway can host (mirrors `InterfaceConfig.Type`, case-insensitive on the wire). */
export type ConnectInterfaceType =
  | 'MQTT'
  | 'OpcUa'
  | 'S7'
  | 'TwinCat'
  | 'Modbus'
  | 'ModbusServer'
  | 'EthernetIp'
  | 'CtrlX'
  | 'CtrlXDataLayer'
  | 'Ros'
  | 'Keba'
  | 'Festo'
  | 'Fanuc'
  | 'Yaskawa'
  | 'Staubli'
  | 'Denso'
  /** plan-540 robot and controller ports of the realvirtual for Unity interfaces. */
  | 'Kuka'
  | 'KukaRsi'
  | 'UniversalRobots'
  | 'IgusRebel'
  | 'Mitsubishi'
  | 'Udp'
  | 'DTrack'
  | 'NatNet'
  | 'WebSocketRealtime'
  /** Windows-only on the gateway — offered only when `GET /interface-types` reports it. */
  | 'WinmodY200'
  | 'RoboDk'
  | 'WandelbotsNova'
  | 'AbbRobotStudio'
  | 'SHM'
  | 'PlcSimAdvanced'
  /** B&R PVI (plan-552) — Windows-only on the gateway, offered only when `GET /interface-types` reports it. */
  | 'Pvi'
  /** FMU co-simulation (plan-498) — provisioned by realvirtual WEB, never added by hand here. */
  | 'FMI'
  /** Authenticated REST read proxy for plugins (`ctx.apiBridge`, plan-2235); carries no signals. */
  | 'RESTAPI';

/**
 * Per-type signal-authoring schema from `GET /interface-types` (`SignalSchemaInfo` on the gateway).
 * Drives the generic add/edit-signal dialog: which types can browse, what the address field is
 * called per protocol, example addresses, and the allowed DataType values. The gateway is the
 * single source of truth — an older gateway without the field leaves `signals` undefined and the
 * UI falls back to legacy behavior (no manual add, hardcoded browse list).
 */
export interface ConnectSignalSchema {
  /** Worker implements IDiscoveryCapable — show the Browse button. */
  supportsDiscovery: boolean;
  /** Signals may be created/edited by hand (MQTT: Single-mode only; ProcessImage stays import-only). */
  supportsManualAdd: boolean;
  /** POST /signals/validate fully parses this type's addresses (S7, Modbus, FANUC, Denso, MQTT topic). */
  addressValidatable: boolean;
  /** The address itself implies the direction (S7 area, FANUC prefix) — prefill from effectiveType. */
  directionFromAddress: boolean;
  /** Address field label: "Address" | "Topic" | "NodeId" | "Symbol" | "Tag" | "Signal name". */
  addressLabel: string;
  /** One-line syntax hint shown under the address field. */
  addressHint: string;
  /** Clickable example addresses. */
  addressExamples: string[];
  /** Allowed DataType values; empty = free/optional (protocol is self-typed). */
  dataTypes: string[];
  /**
   * plan-589: whether a signal PLACE of this type needs a `protocolAddress` — per container and,
   * for MQTT, per topic mode (`SignalSchemaInfo.AddressRule` on the gateway).
   *
   * ABSENT on an older gateway, and that is a first-class case: a missing rule must never create a
   * requirement and never raise a warning (plan-589 §5.4). Read it through
   * {@link addressRuleFor} rather than reaching into the shape — it is the one place that
   * distinguishes "no rule stated" (`null`) from the four stated ones.
   */
  addressRule?: {
    /** Rule for the interface-level `signals` container. */
    signals: AddressRule;
    /** MQTT only: rule per `ConnectMqttTopic.mode`. */
    topicModes?: Partial<Record<MqttTopicMode, AddressRule>>;
  };
}

/**
 * plan-589: what the WORKER does with a signal whose `protocolAddress` is empty.
 *
 *   `required`        — the worker skips or rejects it (S7, Modbus, OPC-UA NodeId, ADS symbol, …)
 *   `name-fallback`   — the worker uses the signal NAME as the wire name (PLCSIM, SHM, ABB, …)
 *   `container-topic` — the container carries the address (an MQTT `Single` topic)
 *   `none`            — this mode has no address at all (an MQTT `Json` topic keys by name)
 *
 * Only `required` makes an address mandatory in the editor; the other three make it optional.
 */
export type AddressRule = 'required' | 'name-fallback' | 'container-topic' | 'none';

/** Response of `POST /signals/validate` (`AddressValidation.Result` on the gateway). */
export interface SignalValidationResult {
  /** A real protocol parser ran. False = only a non-empty check; never block saving on it. */
  checked: boolean;
  valid: boolean;
  error?: string | null;
  /** The rv wire type the worker would register (e.g. "PLCInputBool"); prefill the direction from it. */
  effectiveType?: string | null;
  /** Canonical form of the address (FANUC lower-case, Denso upper-case prefix). */
  normalizedAddress?: string | null;
}

/** Beckhoff TwinCAT ADS update mode (`TwinCatUpdateMode` on the gateway). */
export type TwinCatUpdateMode = 'SumCommand' | 'OnChange' | 'Cyclic';

/** Project-specific encoding of TwinCAT STRING symbols (`TwinCatStringEncoding`). */
export type TwinCatStringEncoding = 'Latin1' | 'Utf8';

/** TwinCAT ADS connection settings — mirrors `TwinCatSettings` (ProtocolSettings.cs). */
export interface TwinCatSettings {
  netId: string;
  adsPort: number;
  mode: TwinCatUpdateMode;
  /**
   * Absent = Latin1 (the gateway default). Deliberately not in TWINCAT_SETTINGS_DEFAULTS: a gateway
   * that predates the field rejects it in an `interface.patch` (strict reader), so it is only sent
   * once the user picks a value.
   */
  stringEncoding?: TwinCatStringEncoding;
  maxSubCommands: number;
  writeAllInputsOnStart: boolean;
  readAllOutputsOnStart: boolean;
  useEmbeddedRouter: boolean;
  routerLocalNetId?: string | null;
  /** PLC IP or host name — the embedded router's static route NetId → address. */
  targetAddress?: string;
  regExImportSignals: string[];
  regExSkipSignals: string[];
  regExSymbolIsInput: string[];
}

/** Modbus multi-register (32/64-bit) word order (`ModbusWordOrder`). */
export type ModbusWordOrder = 'ABCD' | 'CDAB' | 'BADC' | 'DCBA';

/** Modbus wire transport (`ModbusTransport`) — only `Tcp` is implemented by the worker. */
export type ModbusTransport = 'Tcp' | 'Rtu';

/** Modbus TCP/RTU connection settings — mirrors `ModbusSettings`. Used by both `Modbus` (client) and `ModbusServer`. */
export interface ModbusSettings {
  /** Optional CODESYS 4 project source on the CONNECT host. */
  projectSource?: { path: string } | null;
  host: string;
  port: number;
  unitId: number;
  isServer: boolean;
  wordOrder: ModbusWordOrder;
  transport: ModbusTransport;
  /** Connect and per-request timeout in ms (client mode, plan-540 Phase 11). */
  connectionTimeoutMs: number;
}

/**
 * Optional Siemens S7 settings — mirrors `S7Settings` (plan-540 Phase 11). The connection itself
 * stays in the flat `ipAddress` / `rack` / `slot` fields; a missing block means these defaults.
 */
export interface S7Settings {
  connectionTimeoutMs: number;
  /** Path of a TIA Portal `.sdf` symbol table on the CONNECT host, browsed by signal discovery. */
  symbolTable: string;
}

/** Allen-Bradley/Rockwell PLC family (`EipPlcType`) — the CIP dialect used to talk to the gateway. */
export type EipPlcType =
  | 'ControlLogix'
  | 'Plc5'
  | 'Slc500'
  | 'LogixPccc'
  | 'Micro800'
  | 'MicroLogix'
  | 'Omron';

/** EtherNet/IP (Allen-Bradley / Omron) tag access settings — mirrors `EthernetIpSettings`. */
export interface EthernetIpSettings {
  gateway: string;
  path: string;
  plcType: EipPlcType;
  timeoutMs: number;
}

/** Bosch Rexroth ctrlX tunnel settings — mirrors `CtrlXSettings`. */
export interface CtrlXSettings {
  address: string;
  useSsl: boolean;
  username?: string | null;
  password?: string | null;
  bridgePath: string;
  directPort: number;
  tokenTtlMinutes: number;
  /**
   * Data Layer publish interval in ms set on the bridge after every connect (plan-540 Phase 11).
   * Null/absent = leave the bridge's own setting untouched.
   */
  publishIntervalMs?: number | null;
}

/** Bosch Rexroth ctrlX native Data Layer settings — mirrors `CtrlXDataLayerSettings`. */
export interface CtrlXDataLayerSettings {
  address: string;
  port: number;
  username: string | null;
  password: string | null;
  allowUntrustedCertificate: boolean;
  useStatelessSubscription: boolean;
  publishIntervalMs: number;
  keepaliveIntervalMs: number;
  errorIntervalMs: number;
  samplingIntervalUs: number;
  queueSize: number;
  queueBehaviour: 'DiscardOldest' | 'DiscardNewest';
  valueChange: 'Status' | 'StatusValue' | 'StatusValueTimestamp';
  browseRootPaths: string[];
  maxSubscriptionNodes: number;
  stableConnectionSec: number;
  tokenTtlMinutes: number;
}

/** ROS 2 rosbridge settings — mirrors `RosSettings` (InterfaceConfig.cs). */
export interface RosSettings {
  url: string;
  /** Credential: REST redacts it to null; omitted/null edits preserve the stored token. */
  token?: string | null;
  axisCount: number;
  topics: RosTopicConfig[];
  services: RosServiceConfig[];
}

export interface RosTopicConfig {
  topic: string;
  messageType: string;
  mode: 'Fields' | 'JointState' | 'Pose' | 'Twist';
  unitMode: 'Si' | 'Raw';
  throttleRateMs: number;
  queueLength: number;
  publishIntervalMs: number;
  publishOnChange: boolean;
  jointNames: string[];
}

export interface RosServiceConfig {
  service: string;
  serviceType: string;
  /** Preserve existing service units; omitted uses the backend default Si. */
  unitMode?: 'Si' | 'Raw';
}

/** Keba Kemro X variable-service settings — mirrors `KebaSettings` (ProtocolSettings.cs). */
export interface KebaSettings {
  host: string;
  httpPort: number;
  wsPort: number;
  username?: string | null;
  password?: string | null;
  importRootPaths: string[];
  outputTopicName: string;
  /** Kemro X topic CONNECT creates for the PLCInput variables (plan-540 Phase 11); empty = none. */
  inputTopicName: string;
  /** REST login and WebSocket connect timeout in seconds (plan-540 Phase 11). */
  connectionTimeoutSeconds: number;
  cycleTimeMs: number;
  useOnChange: boolean;
  usePatternMatching: boolean;
  inputPatterns: string[];
  outputPatterns: string[];
}

/** Festo AX / PLCnext RSC settings — mirrors `FestoSettings` (ProtocolSettings.cs). */
export interface FestoSettings {
  host: string;
  port: number;
  useTls: boolean;
  username?: string | null;
  password?: string | null;
  useSubscription: boolean;
  subscriptionCycleMs: number;
  /** Validate the controller's TLS certificate (only with `useTls`, plan-540 Phase 11). */
  validateCertificate: boolean;
  /** Connect, send and receive timeout in seconds (plan-540 Phase 11). */
  connectionTimeoutSeconds: number;
}

/** FANUC Robot-IF (SNPX) settings — mirrors `FanucSettings`. */
export interface FanucSettings {
  address: string;
  port: number;
  axisCount: number;
}

/** Yaskawa HSES settings — mirrors `YaskawaSettings`. Timing uses UpdateCycleMs. */
export interface YaskawaSettings {
  address: string;
  port: number;
  axisCount: number;
  timeoutMs: number;
  pulsesPerDegree: number[];
}

/** Staubli SOAP settings — mirrors `StaubliSettings`. All I/O is read-only. */
export interface StaubliSettings {
  address: string;
  port: number;
  username: string | null;
  password: string | null;
  axisCount: number;
  timeoutMs: number;
  robotIndex: number;
}

/** Denso controller generation (`DensoControllerType`). */
export type DensoControllerType = 'RC8' | 'RC9';

/** Denso b-CAP / WinCaps VRC settings — mirrors `DensoSettings`. */
export interface DensoSettings {
  host: string;
  controllerType: DensoControllerType;
  controllerName: string;
  wincapsProject: string;
  connectRealRobot: boolean;
  timeoutMs: number;
  retry: number;
  watchdogMs: number;
  axisCount: number;
}

/** KUKA OfficeLite Y200 TCP settings — mirrors `KukaSettings` (plan-540 Phase 1). */
export interface KukaSettings {
  host: string;
  port: number;
  connectTimeoutMs: number;
  maxDigitalSignals: number;
  axisCount: number;
}

/** KUKA iiQKA / RSI Ethernet (UDP server) settings — mirrors `KukaRsiSettings` (plan-540 Phase 2). */
export interface KukaRsiSettings {
  listenIp: string;
  rsiPort: number;
  cycleMs: number;
  axisPosTag: string;
  receiveTimeoutMs: number;
  maxConsecutiveTimeouts: number;
  axisCount: number;
  digitalChannels: number;
  analogChannels: number;
  echoIpoc: boolean;
}

/** Universal Robots RTDE settings — mirrors `UniversalRobotsSettings` (plan-540 Phase 3). */
export interface UniversalRobotsSettings {
  host: string;
  rtdePort: number;
  secondaryPort: number;
  /** RTDE output frequency in Hz. */
  outputFrequency: number;
  axisCount: number;
  connectTimeoutMs: number;
}

/** igus ReBeL (iRC, CRI protocol) settings — mirrors `IgusRebelSettings` (plan-540 Phase 4). */
export interface IgusRebelSettings {
  host: string;
  port: number;
  axisCount: number;
  speed: number;
  activateOnConnect: boolean;
  jointVelocityPercent: number;
  cartVelocityMmPerSec: number;
  connectTimeoutMs: number;
  aliveTimeoutMs: number;
}

/** Mitsubishi MELSEC MC 3E settings — mirrors `MitsubishiSettings` (plan-540 Phase 5). */
export interface MitsubishiSettings {
  host: string;
  port: number;
  connectionTimeoutMs: number;
  optimizeBatchReads: boolean;
  maxGapSize: number;
  minBatchSize: number;
  maxBatchSizeBits: number;
  maxBatchSizeWords: number;
  /** GX Works3 device-comment CSV on the CONNECT host, offered by signal discovery. */
  csvFile: string;
  importComments: boolean;
  maxImportDevices: number;
  validateDeviceAddresses: boolean;
  importPhysicalInputs: boolean;
  importPhysicalOutputs: boolean;
  importInternalRelays: boolean;
  importDataRegisters: boolean;
  importTimers: boolean;
  importCounters: boolean;
  importStateRelays: boolean;
  importSpecialDevices: boolean;
}

/** One CODESYS network variable list of a UDP interface — mirrors `NvlListConfig` (plan-2366). */
export interface NvlListConfig {
  name: string;
  listId: number;
  direction: 'Receive' | 'Send';
  pack: boolean;
  totalBytes: number;
  itemSizes: number[];
  intervalMs: number;
  onChange: boolean;
  minGapMs: number;
  timeoutMs: number;
}

/** UDP binary telegram settings — mirrors `UdpSettings` (plan-540 Phase 6, plan-2366). */
export interface UdpSettings {
  framing?: 'Raw' | 'CodesysNvl';
  nvlLists?: NvlListConfig[];
  nvlStringEncoding?: 'Utf8' | 'Latin1';
  localPort: number;
  localBindAddress: string;
  remoteHost: string;
  remotePort: number;
  littleEndian: boolean;
  /** CSV symbol table on the CONNECT host, offered by signal discovery. */
  symbolTable: string;
  splitChar: string;
}

/** WebSocket Realtime (realvirtual protocol v2) settings — mirrors `WebSocketRealtimeSettings` (plan-540 Phase 7). */
export interface WebSocketRealtimeSettings {
  isServer: boolean;
  address: string;
  port: number;
  useSsl: boolean;
  path: string;
  clientName: string;
  bindAddress: string;
  /** Credential — redacted to null in `GET /config`; null on save keeps the stored key. */
  apiKey?: string | null;
  allowedOrigins: string[];
  maxMessageBytes: number;
  onlyTransmitChangedInputs: boolean;
  /** `Input` or `Output` — direction of an imported signal no pattern decides. */
  defaultSignalDirection: string;
  usePatternMatching: boolean;
  inputPatterns: string[];
  outputPatterns: string[];
}

/** WINMOD Y200 shared-memory settings — mirrors `WinmodY200Settings` (plan-540 Phase 8, Windows-only). */
export interface WinmodY200Settings {
  sharedMemoryName: string;
  mutexName: string;
  mutexTimeoutMs: number;
  /** WINMOD signal list on the CONNECT host, offered by signal discovery. */
  signalList: string;
  /** Liveness watchdog in seconds, 0 = off (plan-540 Phase 11). */
  keepAliveSeconds: number;
}

/** RoboDK API settings — mirrors `RoboDkSettings` (plan-540 Phase 9). */
export interface RoboDkSettings {
  host: string;
  port: number;
  robotName: string;
  programName: string;
  axisCount: number;
  paramPollMs: number;
  runProgramOnConnect: boolean;
  loopProgram: boolean;
  stopProgramOnDisconnect: boolean;
  simulationSpeed: number;
  forceSimulateRunMode: boolean;
  connectTimeoutMs: number;
  responseTimeoutMs: number;
}

/** Wandelbots NOVA API settings — mirrors `WandelbotsNovaSettings` (plan-540 Phase 10). */
export interface WandelbotsNovaSettings {
  server: string;
  cell: string;
  motionGroup: string;
  controller: string;
  username?: string | null;
  /** Credential — redacted to null in `GET /config`; null on save keeps the stored value. */
  password?: string | null;
  /** Credential (Bearer token, wins over username/password) — redacted like `password`. */
  token?: string | null;
  axisCount: number;
  streamRateMs: number;
  programTemplate: string;
  programTimeoutSeconds: number;
  startProgramOnConnect: boolean;
  loopProgram: boolean;
  maxMessageBytes: number;
  responseTimeoutMs: number;
}

/** ABB RobotStudio SIMIT shared-memory settings — mirrors `AbbRobotStudioSettings`. */
export interface AbbRobotStudioSettings {
  sharedMemoryName: string;
}

/**
 * Siemens PLCSIM Advanced native-API settings — mirrors `PlcSimAdvancedSettings`
 * (ProtocolSettings.cs, plan-491). CONNECT attaches to an EXISTING instance; the
 * discovery-only fields below shape the tag browse, not the running exchange.
 */
export interface PlcSimAdvancedSettings {
  instanceName: string;
  /**
   * Remote Runtime Manager as `host[:port]` (plan-540 Phase 11); empty = this PC. Optional: a
   * gateway before Phase 11 does not send it.
   */
  remoteAddress?: string;
  apiPathOverride: string;
  hmiTagsOnly: boolean;
  dataBlockFilter: string;
  regExImportSignals: string[];
  regExSkipSignals: string[];
  regExSymbolIsInput: string[];
  ensureRunning: boolean;
}

/** Line the B&R PVI worker uses to reach the CPU — mirrors `PviConnectionType` (string enum on the wire). */
export type PviConnectionType = 'Ansl' | 'Ina2000';

/**
 * B&R PVI settings — mirrors `PviSettings` (ProtocolSettings.cs, plan-552 §2.3, Windows-only on the
 * gateway). CONNECT reaches the CPU (Automation Runtime or ArSim) through the PVI installation of
 * the gateway machine.
 */
export interface PviSettings {
  connectionType: PviConnectionType;
  host: string;
  /** Remote port; null = PVI default (ANSL 11169). */
  port: number | null;
  /** ANSL communication timeout in milliseconds (500…360000). */
  communicationTimeoutMs: number;
  /** ANSL login user (Automation Runtime A4.61 and newer); empty = no login. */
  userName?: string | null;
  /** Credential — redacted to null in `GET /config`; null on save keeps the stored value. */
  password?: string | null;
  /** INA2000 only: source station number (1…255). */
  sourceStation: number;
  /** INA2000 only: destination station number of the CPU (1…255). */
  destinationStation: number;
  /** INA2000 only: local port; 0 = PVI default. */
  localPort: number;
  /** Read cycle per variable in milliseconds. */
  refreshTimeMs: number;
  /** Period in seconds for reading the CPU state (`<id>.cpu.state` / `<id>.cpu.running`). */
  cpuStatePollSeconds: number;
  /** Period in seconds for reading the PVI licence state. */
  licensePollSeconds: number;
  /** Explicit folder of `BR.AN.PviServices.dll`; empty = found through the PVI installation. */
  apiPathOverride?: string | null;
  /** Upper bound of leaf signals a browse expands. */
  maxBrowseVariables: number;
}

/** MQTT broker connection; password is write-only and null/omitted edits keep it. */
export interface MqttSettings {
  protocolVersion?: '3.1.1' | '5.0' | '3.1';
  username?: string | null;
  password?: string | null;
  useTls?: boolean;
  allowUntrustedCertificate?: boolean;
  sparkplugDefaults?: MqttSparkplugDefaults;
}

export interface MqttSparkplugDefaults {
  groupFilter?: string;
  allowRebirth?: boolean;
  rebirthMinIntervalSec?: number;
}

export interface ConnectInterface {
  writeRefreshSec?: number;
  id: string;
  type: ConnectInterfaceType;
  /** Empty markers are treated as absent, as in CONNECT. */
  preset?: string;
  enabled: boolean;
  /** MQTT per-topic config (ProcessImage signals live here, not in `signals`). */
  topics?: ConnectMqttTopic[];
  /** Nested protocol settings — only the block matching `type` is present (plan-243 §2.3). */
  mqtt?: MqttSettings;
  twinCat?: TwinCatSettings;
  modbus?: ModbusSettings;
  ethernetIp?: EthernetIpSettings;
  ctrlX?: CtrlXSettings;
  ctrlXDataLayer?: CtrlXDataLayerSettings;
  ros?: RosSettings;
  keba?: KebaSettings;
  festo?: FestoSettings;
  fanuc?: FanucSettings;
  yaskawa?: YaskawaSettings;
  staubli?: StaubliSettings;
  denso?: DensoSettings;
  s7?: S7Settings;
  kuka?: KukaSettings;
  kukaRsi?: KukaRsiSettings;
  universalRobots?: UniversalRobotsSettings;
  igusRebel?: IgusRebelSettings;
  mitsubishi?: MitsubishiSettings;
  udp?: UdpSettings;
  webSocketRealtime?: WebSocketRealtimeSettings;
  winmodY200?: WinmodY200Settings;
  roboDk?: RoboDkSettings;
  wandelbotsNova?: WandelbotsNovaSettings;
  abbRobotStudio?: AbbRobotStudioSettings;
  plcSimAdvanced?: PlcSimAdvancedSettings;
  pvi?: PviSettings;
  /**
   * May realvirtual WEB write PLCInput signals of this interface to the target
   * (plan-562)? CONNECT defaults it to `false` for API and config files — a live
   * machine is never written to by accident — so an interface created outside
   * the Add-Interface dialog arrives read-only and the write-gate overlay asks.
   */
  allowWebToPlc?: boolean;
  /** Protocol-specific connection settings (endpoint, ipAddress, brokerUrl, updateCycleMs, etc.) */
  [key: string]: unknown;
  signals: ConnectInterfaceSignal[];
}

export interface DiscoveredSignal {
  /**
   * What goes verbatim into `SignalConfig.ProtocolAddress` (plan-2025 F8): the OPC UA NodeId, the
   * ADS symbol, the S7 address. Read from the gateway's `protocolAddress`; an older CONNECT without
   * the field falls back to `browsePath || name`, which was the only choice before.
   */
  protocolAddress: string;
  /**
   * Exact matching key against a model signal name (plan-589 "Name = Symbol"). Empty when the
   * gateway is too old to report one ({@link DiscoveredSignal.contract} `legacy`).
   */
  symbolKey?: string;
  /** Empty = explicit mapping only. Undefined = legacy gateway. */
  suggestedName?: string;
  comment?: string;
  /** `current` = the gateway reported `symbolKey` + `protocolAddress`; `legacy` = derived from `name`/`browsePath`. */
  contract?: 'current' | 'legacy';
  displayName: string;
  dataType: string;
  direction: 'input' | 'output' | 'unknown';
  browsePath: string;
  /**
   * Topic container the signal belongs to (plan-2595 R1-7: the Sparkplug B filter of its container).
   * Part of the signal's identity in the browse window, and passed back on bind so the signal lands
   * in that container. Absent for every other discovery.
   */
  topic?: string;
  currentValue?: unknown;
  /** UI selection state (not from server). */
  selected?: boolean;
}

/**
 * A per-signal configuration/decode problem reported by the gateway worker (LOP #51/#52 hardening):
 * the signal is registered and looks alive in the panel, but the gateway KNOWS it can never decode
 * a value for it (bad address, tag outside the received payload).
 */
export interface ConnectSignalIssue {
  signal: string;
  /** Stable machine-readable kind: "AddressParseError" | "OutOfBounds". */
  kind: string;
  message: string;
  /** Owning topic for topic-based interfaces (MQTT ProcessImage), otherwise null/undefined. */
  topic?: string | null;
}

/**
 * Read health of one interface worker (plan-562 F4) — `null`/absent for every
 * worker that does not report it, which is why "no values received" is never
 * claimed for those workers.
 */
export interface ConnectReadHealth {
  /** Readable signals the worker actually bound. 0 may precede Sparkplug B browsing. */
  boundReadTags: number;
  /** Bound read tags that delivered at least one valid value since the connect. */
  tagsWithValidValue: number;
  /** Monotonic receive counter: +1 per poll cycle / notification carrying a valid value. */
  progress: number;
  /** +1 on every worker start — the identity of the observation window. */
  workerGeneration: number;
  /**
   * True only when `progress` rises PERIODICALLY (polling / keep-alive). A pure
   * on-change path (TwinCAT OnChange) reports false, and the "data stopped"
   * rule must not fire there: a PLC whose outputs simply do not change is
   * healthy, not silent.
   */
  progressIsPeriodic: boolean;
}

/** Live per-interface worker connection status from CONNECT's /status endpoint. */
export interface ConnectInterfaceStatus {
  /** "Connected" | "Connecting" | "Reconnecting" | "Error" | "Stopped" | "Disabled" */
  status: string;
  error?: string;
  /** Protocol-specific diagnostics; interpreted only by the lazy interface UI. */
  details?: unknown;
  /** Per-signal problems — undefined/empty when the worker reports none (incl. older gateways). */
  signalIssues?: ConnectSignalIssue[];
  /**
   * Opaque hash of this interface's configuration WITHOUT its write gate
   * (plan-562 F3). Sent back with {@link setAllowWebToPlc} so the gateway can
   * refuse the flip when the interface changed under us. Absent on gateways
   * older than plan-562 — then the overlay cannot offer the one-click fix.
   */
  configRevision?: string;
  /**
   * Viewer write attempts CONNECT dropped because this interface's write gate is
   * closed. `undefined` whenever the gateway sends `null` or omits the field —
   * the /status projection is one anonymous type, so "nothing blocked yet"
   * arrives as JSON `null`, exactly like `error` and `signalIssues`.
   */
  writesBlockedByGate?: number;
  /** The most recent blocked signal names (gateway keeps at most 20, newest first). */
  blockedSignals?: string[];
  /** Read health, or undefined when this worker does not report any. */
  readHealth?: ConnectReadHealth;
  writeHealth?: ConnectWriteHealth;
}

/** Index lifecycle reported by CONNECT's /diagnose/status (plan-284). */
export type RagIndexState =
  | 'uninitialized' | 'loading' | 'indexing' | 'ready' | 'empty' | 'faulted';
/** Reranker lifecycle reported by CONNECT (lowercase of the server's RerankStatus enum). */
export type RagRerankState = 'disabled' | 'loading' | 'ready' | 'missing' | 'faulted';

export interface RagChatProvider {
  name: string;
  status: string;
  detail?: string;
}

/**
 * AI-diagnosis (RAG/LLM) status from CONNECT's authenticated `GET /diagnose/status` (plan-284),
 * shown in the WEB settings tab next to the MCP bridge. Discriminated on `supported`:
 * `{ supported: false }` = an old gateway without the endpoint (404 or SPA-fallback 200 text/html),
 * which must read distinctly from a gateway that has the feature turned off (`enabled: false`).
 * `undefined` on the snapshot means "connected, first poll still pending".
 */
export type RagStatus =
  | { supported: false }
  | {
      supported: true;
      enabled: boolean;
      indexState: RagIndexState;
      rerankState: RagRerankState;
      providers?: { embedding: string; rerank: string; chat: string };
      chatProviders?: RagChatProvider[];
      chatTimeoutSeconds?: number;
      model?: string;
      embeddingModel?: string;
      docs?: number;
      chunks?: number;
      dim?: number;
      apiKeyConfigured?: boolean;
      lastSuccessfulSyncUtc?: string | null;
      lastSyncError?: string | null;
    };

export type GatewayErrorKind = 'refused-origin' | 'lna-blocked' | 'lna-undecided' | 'unreachable' | 'timeout';

export interface ConnectSnapshot {
  leaseId?: string | null;
  serverUrl: string;
  state: ConnectState;
  errorMessage: string;
  /** Diagnosis of a failed /health probe; absent for other errors. */
  errorKind?: GatewayErrorKind;
  /** Server version string (from /health `version`, else legacy `appVersion`). */
  serverVersion: string;
  /** Server build number (from /health `build`). Empty for older gateways. */
  serverBuild: string;
  /** Server build date (from /health buildDate). */
  serverBuildDate: string;
  /**
   * True while `state === 'connected'` but the last {@link STATUS_FAIL_THRESHOLD}
   * consecutive /status polls failed at the network level — the gateway process is
   * gone or the machine is unreachable. The UI must show this distinctly instead of
   * keeping the green "Connected"; it auto-clears on the next successful poll.
   */
  gatewayUnreachable: boolean;
  /** Epoch ms of the last successful gateway response (health or /status poll). 0 = never. */
  lastStatusUpdate: number;
  interfaces: ConnectInterface[];
  /** Live worker status keyed by interface id (from /status). */
  interfaceStatus: Record<string, ConnectInterfaceStatus>;
  /**
   * Name of the gateway's active configuration profile (from /status). Kept in the poll because
   * profiles can switch server-side (model binding). Null = unnamed live set or older gateway
   * without the field — the UI hides the profile line then.
   */
  activeProfile: string | null;
  /** GLB model binding of the active profile, null when unbound or unknown. */
  activeProfileModel: string | null;
  /**
   * Interface types the CONNECTED gateway itself advertises (`GET /interface-types`), so the
   * Add-Interface list always matches what the running EXE can actually create — a newer WebUI
   * never offers a type an older gateway lacks, and a new gateway type shows up without a WebUI
   * release. `null` = not fetched / older gateway without the endpoint → callers fall back to the
   * static `CONNECT_INTERFACE_TYPES` registry.
   */
  availableTypes: ConnectInterfaceTypeDef[] | null;
  activeInterfaceId: string | null;
  discoveredSignals: DiscoveredSignal[];
  /** Last completed browse per interface, independent of the window's transient selection. */
  browseCache?: {
    target: { epoch: number; baseUrl: string; documentContext: number };
    profile: string | null;
    rows: ReadonlyMap<string, readonly DiscoveredSignal[]>;
  };
  /**
   * Hints of the last discovery (`notes` of `POST /discover/{id}/start`, plan-2595), e.g. "no BIRTH
   * received". Absent = none; cleared together with `discoveredSignals`.
   */
  discoveryNotes?: string[];
  discoverySparkplug?: SparkplugDiscoverySnapshot;
  discoveryLoading: boolean;
  /**
   * May the connected gateway update itself right now (`updateSupported` from `/health`)? Read
   * here — and not from `connect-update-store` — so the ConnectPanel's update hint costs no extra
   * request: plan-343 T26 pins that panel to zero `/update/` calls, open or closed.
   */
  updateSupported: boolean;
  /**
   * Why it may not, as a token from the gateway's closed `UpdateReasons` set (plan-363 Phase 8);
   * `null` when it can, or when the gateway is old enough not to send the field at all.
   */
  updateReason: string | null;
  /**
   * Can the connected gateway open a project path in the host's file manager
   * (`revealSupported` from `/health`, plan-446 F1)?
   *
   * False for every gateway that omits the flag — an older CONNECT, one running headless on Linux,
   * or one serving no project at all. It is a CAPABILITY, not a permission: whether the verb may be
   * shown also depends on the page origin ({@link canRevealInExplorer}), because a remotely opened
   * viewer would otherwise open a window on somebody else's desk.
   */
  revealSupported: boolean;
  mappingConversion?: boolean;
  /**
   * AI-diagnosis (RAG/LLM) status from `GET /diagnose/status` (plan-284). `undefined` until the
   * first poll completes; `{ supported: false }` for gateways without the endpoint.
   */
  rag?: RagStatus;
  /**
   * Last PLC auto-map report (plan-545) - model PLC signals matched against one S7 / PLCSIM
   * interface. `null` until a check ran; `interfaceId` on the report names the interface.
   */
  autoMapReport?: AutoMapReport | null;
  /** True while an auto-map check or apply is in flight. */
  autoMapBusy?: boolean;
  /**
   * The read-only reconcile report per interface id (plan-589 F6), the DISPLAY source for the
   * ConnectPanel badge and the Problems entries. It replaces {@link autoMapReport} for showing
   * what is coupled; `autoMapReport` stays the working state of the explicit "Adopt legacy
   * addresses" action, which is the only thing that still WRITES addresses.
   *
   * Recomputed by {@link reconcileInterfaces} — debounced by the CONNECT plugin, never by a
   * render — and pruned whenever an interface disappears, so a stale report can never outlive
   * its interface.
   */
  /**
   * Optional like {@link autoMapReport}: a hand-built snapshot in a test (and an older persisted
   * one) must stay assignable, and an absent map reads exactly like an empty one.
   */
  reconcileReports?: Record<string, ReconcileReport>;
  /**
   * Is the CONNECT log window open (plan-562 F11)?
   *
   * Lives in the store, not in `ConnectPanel`, because the log is an entry point
   * from OUTSIDE the panel: the no-data notice offers "Open log" while the panel
   * is closed, and the log dialog only renders inside an open panel. One flag
   * both sides read is the only way the two steps cannot drift apart.
   */
  logOpen?: boolean;
  /** Pending settings request, retained until the lazily mounted panel handles it. */
  optionsRequest?: { section: 'license' | 'register'; request: number; activate?: boolean } | null;
  /**
   * Interface whose Edit dialog some other surface asked the panel to open
   * (plan-562: the "Writes blocked" chip and the overlay's "Update CONNECT"
   * route). `null` when nothing is pending; the panel clears it when it acts.
   */
  editInterfaceId?: string | null;
}

/** The part of `window.location` {@link deriveDefaultGatewayUrl} reads — injectable for tests. */
export interface GatewayOriginLocation {
  protocol: string;
  hostname: string;
  origin: string;
}

// ── "Show in Explorer" (plan-446 F1/F3) ────────────────────────────────

/** The part of `window.location` {@link canRevealInExplorer} reads — injectable for tests. */
export interface RevealPageLocation {
  hostname: string;
  origin: string;
}

// ── Config write core client (plan-2025 F10) ─────────────────────────────
//
// Every signal / bridge / interface-settings write of the browser goes through ONE gateway entry,
// `POST /config/ops` — a batch of patch operations applied atomically by CONNECT's write core, with
// optimistic concurrency on the store revision CONNECT sends in the `X-Config-Revision` /
// `X-Config-Instance` headers of every `GET /config*`.
//
// Why not the old routes: `PUT /config/interfaces/{id}` replaces the WHOLE interface from this tab's
// snapshot, so a signal edit silently reverted whatever another tab, the tray or an AI tool had
// written in between (the write-gate switch included, plan-2025 matrix B1). An op names only the
// field it changes; the revision makes a stale snapshot a visible 409 instead of a lost update.
//
// Feature detection: an older CONNECT has no `/config/ops`. The first write to a gateway tries it;
// a 404 / 405, a non-JSON answer or a JSON answer that is not the ops contract marks the gateway as
// "no ops" until the target changes, and every write falls back to the route it used before.

/** Store revision of a configuration snapshot, as CONNECT reports it (plan-2025 F1). */
export interface ConnectConfigRevision {
  revision: number;
  instance: string;
}

/** One operation of a `/config/ops` batch (CONNECT `ConfigOpRequest`, camelCase on the wire). */
export interface ConnectConfigOp {
  op:
    | 'signal.upsert' | 'signal.remove'
    | 'interface.add' | 'interface.patch'
    | 'container.replace'
    | 'mirror.upsert' | 'mirror.remove'
    | 'mapping.upsert' | 'mapping.remove';
  interfaceId?: string;
  /** MQTT topic container; absent = the interface-level `signals` list. */
  topic?: string;
  name?: string;
  type?: string;
  dataType?: string;
  protocolAddress?: string;
  /** `fillEmpty` (default on the gateway), `keep` or `overwrite`. */
  addressMode?: 'fillEmpty' | 'keep' | 'overwrite';
  comment?: string;
  record?: boolean;
  subscribeValue?: boolean;
  pollValue?: boolean;
  pollCycleMs?: number;
  /** interface.patch: JSON merge patch of interface fields. */
  patch?: Record<string, unknown>;
  /** interface.add: the whole new interface (topics / signals included). */
  interface?: Partial<ConnectInterface> & { id: string; type: string };
  /** container.replace: the container's new signal list. */
  signals?: ConnectInterfaceSignal[];
  /** container.replace: a whole MQTT topic (settings + signals). */
  topicConfig?: ConnectMqttTopic;
  mirror?: ConnectMirrorRule;
  /** mirror.remove: rule id. */
  id?: string;
  mapping?: ConnectSignalMapping;
  sourceSignal?: string;
  destSignal?: string;
}

/** Result of one operation (CONNECT `ConfigOpResult`). */
export interface ConnectConfigOpResult {
  index: number;
  op: string;
  outcome: 'created' | 'updated' | 'unchanged' | 'removed' | 'error';
  /** signal.upsert: an address was supplied, the existing (different) one was kept. */
  addressKept?: boolean;
  id?: string;
  error?: string;
}

/** A batch the gateway accepted. */
export interface ConnectConfigOpsCommit {
  outcome: 'committed' | 'unchanged';
  revision: number;
  instance: string;
  results: ConnectConfigOpResult[];
  warnings: string[];
}

/** The `/health` answer of a CONNECT gateway — exported for the AI Bridge diagnosis (plan-541). */
export interface GatewayHealth {
  capabilities?: { documentLease?: boolean; diagSend?: boolean; diagSuggest?: boolean; clockTick?: boolean };
  status: string;
  /** New gateways: semantic version "X.Y.Z". */
  version?: string;
  /** New gateways: build number. */
  build?: number | string;
  /** Legacy gateways: full version "X.Y.Z.BUILD" (still sent for compatibility). */
  appVersion?: string;
  buildDate?: string;
  /** May this gateway update itself right now (plan-343 F12)? Absent on older gateways. */
  updateSupported?: boolean;
  /** Why it may not — a token from the closed `UpdateReasons` set (plan-363 Phase 8). */
  updateReason?: string | null;
  /**
   * Can this gateway reveal a project path in the host's file manager (plan-446 F1)? Absent on
   * every gateway older than that plan, and false on one without a project root.
   */
  revealSupported?: boolean;
  mappingConversion?: boolean;
  /** Performance level (plan-2359); absent on an older gateway. */
  performance?: string;
  /**
   * Is the browser bridge endpoint `/webviewer` mapped, i.e. the MCP server switched on (plan-541
   * F10)? Absent on every gateway older than the bridge pairing — the AI Bridge reads its absence
   * as "CONNECT too old".
   */
  bridgeEnabled?: boolean;
}

// ── Write gate (plan-562) ──────────────────────────────────────────────

/**
 * Outcome of {@link setAllowWebToPlc}. Not a boolean, because the four failures
 * need four different sentences: the configuration moved under us (`changed`),
 * the interface is gone (`gone`), the gateway is too old to know the endpoint
 * (`unsupported`), or the request did not get through (`error`).
 */
export type SetAllowWebToPlcResult =
  | { kind: 'ok' }
  | { kind: 'changed' }
  | { kind: 'gone' }
  | { kind: 'unsupported' }
  | { kind: 'error'; message: string };

// ── Signal rename (plan-590) ───────────────────────────────────────────

/** How a rename reaches what travels over a protocol (`POST /config/signals/rename`). */
export type ConnectSignalRenameWireKind = 'json-key' | 'name-fallback' | 'mirror-topic' | 'mirror-membership';

/** One wire effect of a signal rename — shown in the preview, confirmed by the user. */
export interface ConnectSignalRenameWireChange {
  interfaceId: string;
  topic?: string | null;
  kind: ConnectSignalRenameWireKind;
  detail: string;
}

/** The 200 answer of `POST /config/signals/rename` (preview or committed apply). */
export interface ConnectSignalRenameResult {
  operationId: string | null;
  status: 'preview' | 'committed';
  /** Preview: the current revision to send with the apply. Commit: the revision after it. */
  renameRevision: string;
  changedInterfaces: Array<{ id: string; topics?: string[] | null }>;
  changedMappings: number;
  wireChanges: ConnectSignalRenameWireChange[];
  /** Inactive CONNECT profiles that still contain the old name — never rewritten. */
  inactiveProfiles: string[];
  /** Apply only: the gateway's live value/force/subscribers moved to the new name. */
  storeRenamed: boolean;
  /** Preview: the old name is live in the gateway. Commit: the new name is. */
  liveInGateway: boolean;
  /**
   * plan-2025 F10 (SOL R2-3): the STORE revision / instance of the commit — the base of the dialog's
   * second step. Absent on an older gateway.
   */
  storeRevision?: number;
  instance?: string;
}

/**
 * Outcome of {@link renameSignal}. Not a boolean: the coordinator needs to tell
 * "nothing happened" (`revision-mismatch`, `name-collision`, `validation`,
 * `unsupported`) from "it happened but the gateway could not finish"
 * (`failed-after-persist`) from "we do not know" (`error` — ask
 * {@link fetchSignalRenameStatus} with the same operation id).
 */
export type ConnectSignalRenameOutcome =
  | { kind: 'ok'; result: ConnectSignalRenameResult }
  | { kind: 'revision-mismatch'; renameRevision: string | null }
  | { kind: 'name-collision'; renameRevision: string | null; detail?: string }
  | { kind: 'validation'; detail: string }
  | { kind: 'failed-after-persist'; operationId: string | null }
  | { kind: 'unsupported' }
  | { kind: 'error'; message: string };

/** Status of an apply by operation id (`GET /config/signals/rename/{operationId}`). */
export type ConnectSignalRenameStatus = 'pending' | 'committed' | 'rejected' | 'failed-after-persist' | 'unknown';

// ── Interface Type Registry (single source of truth for the Add-flow list ──
// ── and the Edit form's default seeding) ─────────────────────────────────

export interface ConnectInterfaceTypeDef {
  type: ConnectInterfaceType;
  label: string;
  description: string;
  /** Missing on older gateways: presented in Other. */
  group?: string;
  /** Manufacturer and product search terms; absent means search the label only. */
  keywords?: string[];
  /** Protocol documentation slug; absent for model-managed interfaces and older gateways. */
  docSlug?: string;
  /** Minimal default fields for a freshly-added interface of this type (merged onto `{ id, type, enabled: false }`). */
  defaults: Record<string, unknown>;
  /**
   * Vendor preset of an existing worker type (plan-457: `'SEW'` = MQTT with two pre-filled Json
   * topics). `type` alone is then not unique in the catalog — `type` + `preset` is.
   */
  preset?: string;
  /**
   * Signal-authoring schema from the gateway (`GET /interface-types` → `signals`). Undefined on the
   * static fallback registry and on older gateways — manual signal editing is then unavailable.
   */
  signals?: ConnectSignalSchema;
  /**
   * Offered in the Add-Interface list only when the connected gateway's own catalog reports the
   * type (plan-540: Windows-only WINMOD Y200). The static fallback registry keeps the entry for its
   * label and Edit-form defaults, but {@link getAvailableInterfaceTypes} drops it.
   */
  gatewayOnly?: boolean;
  /**
   * Released for use but not yet proven on real hardware (gateway `InterfaceTypeInfo.Beta`).
   * The Add-Interface list shows the same Beta badge as the experimental settings rows.
   */
  beta?: boolean;
}

/** One discovered signal as the gateway serialises it (`Core/WsMessage.cs` `DiscoveredSignal`). */
export interface WireDiscoveredSignal {
  /** Legacy (pre plan-2025 P3): OPC UA NodeId, TwinCAT instance path, S7 symbol, … */
  name?: string;
  displayName?: string;
  dataType?: string;
  direction?: string;
  /** Legacy: display path (OPC UA) or address (S7). Never an OPC UA address. */
  browsePath?: string;
  currentValue?: unknown;
  /** plan-2025 F8: exact matching key against a model signal name. */
  symbolKey?: string | null;
  suggestedName?: string | null;
  comment?: string | null;
  /** plan-2025 F8: the value that goes verbatim into `ProtocolAddress`. */
  protocolAddress?: string | null;
  /** plan-2595 R1-7: the topic container (Sparkplug B filter) the signal belongs to. */
  topic?: string | null;
}

/** Answer of `POST /discover/{id}/start`; `notes` is additive (plan-2595) and only present when non-empty. */
export interface WireDiscoveryResult {
  interfaceId?: string;
  count?: number;
  signals?: WireDiscoveredSignal[];
  notes?: string[];
  sparkplug?: SparkplugDiscoverySnapshot;
}

export interface SparkplugRebirthRequest {
  group: string;
  edge: string;
  confirmed: boolean;
}

export interface SparkplugDiscoveryOptions {
  groupFilter?: string;
  edgeFilter?: string;
  deviceFilter?: string;
  search?: string;
  rebirth?: SparkplugRebirthRequest[];
}

/** CONNECT SparkplugRebirthResult; nullable timestamps are ISO date strings on the wire. */
export interface SparkplugRebirthResult {
  group: string;
  edge: string;
  sentAt?: string | null;
  answeredAfterMs?: number | null;
  slotWaitMs: number;
  note?: string | null;
}

/** CONNECT SparkplugDiscoveryNode, including its wire metrics and per-edge rebirth result. */
export interface SparkplugDiscoveryNode {
  group: string;
  edge: string;
  device?: string | null;
  online: boolean;
  birthThisSession: boolean;
  namesFromCache: boolean;
  metricsMissing: boolean;
  status: string;
  namesUpdatedAt?: string | null;
  metrics: WireDiscoveredSignal[];
  rebirth: SparkplugRebirthResult;
}

export interface SparkplugDiscoverySnapshot {
  nodes: SparkplugDiscoveryNode[];
  truncated: boolean;
}

/** What the inspector's "PLC binding" section and `editor.signalSetBinding` write (plan-589 F4). */
export interface SignalBindingRequest {
  interfaceId: string;
  /** MQTT topic container; omit for the interface-level `signals` list. */
  topic?: string;
  /** CONNECT signal name = the model signal's runtime name. */
  name: string;
  /** rv wire type (`PLCOutputBool`, …). Required when the binding is created. */
  type?: string;
  protocolAddress?: string;
  dataType?: string;
  /** Remove the binding instead of writing it. */
  remove?: boolean;
}

/** Outcome of {@link applySignalBinding} — what actually happened on the gateway. */
export type SignalBindingOutcome = 'added' | 'updated' | 'removed' | 'absent';

// ── Signal dialog save with rename (plan-2025 F10, SOL #4) ───────────────
//
// A dialog save that also renames is TWO gateway commits, made explicit and resumable:
//   (1) the rename through `/config/signals/rename` (preview revision + operation id, unchanged
//       contract — mappings and the live value move along), then
//   (2) a `signal.upsert` of the other fields under the NEW name, based on the store revision the
//       rename answer carries.
// When (2) fails the rename stays done and the dialog says so ("Renamed to X — other changes not
// saved") with the draft kept and a Retry, which repeats only (2) — idempotent, an upsert of the same
// fields is `unchanged`. A rename whose answer got lost is resumed by its operation id.

/** Where a rename-with-save stands; handed back to the dialog and passed in again on Retry. */
export interface SignalRenameProgress {
  operationId: string;
  from: string;
  to: string;
  /**
   * The `renameRevision` the apply was sent with. A repeated apply with the same operation id and this
   * revision returns CONNECT's remembered outcome of the first one — the way to get a lost answer's
   * `storeRevision` back (`SignalRenameOperations` caches it per id). Null before the apply was sent.
   */
  renameRevision: string | null;
  /** The rename is committed on the gateway (step 1 done). */
  committed: boolean;
  /**
   * Store revision of the rename commit — the base of step 2. Null after a failed step 2 (the Retry
   * is the user's, on the reloaded configuration they now see).
   */
  storeRevision: ConnectConfigRevision | null;
}

export interface SignalDialogSaveRequest {
  interfaceId: string;
  /** MQTT topic container; absent = the interface-level list. */
  topic?: string;
  /** Name before the edit; null = the dialog ADDS a signal. */
  originalName: string | null;
  /** The signal as the dialog wants it stored (name = the new name). */
  signal: ConnectInterfaceSignal;
  /** Retry of an earlier save that stopped between the two steps. */
  resume?: SignalRenameProgress | null;
}

export type SignalDialogSaveOutcome =
  | { kind: 'saved' }
  /** Step 1 done, step 2 failed: the draft stays, Retry resumes with `progress`. */
  | { kind: 'renamed-not-saved'; progress: SignalRenameProgress; message: string }
  /** Step 1's answer was lost and the gateway cannot say yet: Retry asks again by operation id. */
  | { kind: 'rename-unconfirmed'; progress: SignalRenameProgress; message: string }
  /**
   * Step 1's outcome cannot be recovered (CONNECT no longer has the result of the operation id): step 2
   * was NOT run. The configuration was reloaded; the user checks it and saves again.
   */
  | { kind: 'rename-unverified'; progress: null; message: string };

// ── Address sources (plan-2025 F11 / F12) ────────────────────────────────

/**
 * What a fill / import preview was computed on (plan-2025 P7 review fix 3): the interface-list
 * revision and instance, and the gateway (address + connection epoch). Apply sends exactly this
 * revision; a plan whose base is no longer the shown one is refused before anything is sent.
 */
export interface ConnectConfigPlanBase {
  revision: ConnectConfigRevision | null;
  baseUrl: string;
  epoch: number;
}

// ── Tag Table Import ─────────────────────────────────────────────────────

export interface ImportTagTableParams {
  preparedContext?: number;
  /** Imported and validated tags. */
  tags: S7Tag[];
  /** MQTT broker URL for the target interface. */
  brokerUrl: string;
  /** MQTT topic carrying the ProcessImage byte array. */
  topic: string;
  /**
   * Target interface id, or null to create a new interface.
   * When set and the interface exists, it is updated (PUT) and the same-named
   * topic is replaced. Otherwise a new interface is added (POST).
   */
  targetInterfaceId?: string | null;
}

// ── SEW Symbol Table Import (plan-457) ───────────────────────────────────────

export interface ImportSewSymbolTableParams extends SewJsonTopicOptions {
  preparedContext?: number;
  /** Parsed and validated symbol rows. */
  rows: SewSymbolRow[];
  /** MQTT broker URL for the target interface. */
  brokerUrl: string;
  /**
   * Target interface id, or null to create a new MQTT interface.
   * When set and the interface exists, it is updated (PUT) and the same-named
   * topics are replaced in place — a re-import never duplicates a topic.
   */
  targetInterfaceId?: string | null;
}

export interface ImportSewUdpSymbolTableParams {
  preparedContext?: number;
  signals: UdpImportSignal[];
  targetInterfaceId: string | null;
  /** Used only when creating a new interface; an existing write gate is preserved. */
  allowWebToPlc: boolean;
}

// ── Bridges: mirror rules & signal mappings (plan-254 backend / plan-257 UI) ──

/**
 * Auto-mirror rule: bridge ALL signals of a source interface (matching `signalPattern`)
 * into a sink interface (MQTT or SHM). Direction-preserving — out stays out, in stays in;
 * the signal name is kept identical (protocol converter semantics).
 */
export interface ConnectMirrorRule {
  /** Stable rule id (plan-2025 F7, `mr-` + 8 hex). Absent for a rule not saved yet — the gateway assigns it. */
  id?: string;
  enabled: boolean;
  sourceInterfaceId: string;
  targetInterfaceId: string;
  /** Glob (`*`/`?`) over source signal names. Default `*` = all. */
  signalPattern: string;
  /** MQTT sinks only: topic prefix prepended to the signal name. */
  topicPrefix?: string;
}

/** Manual 1:1 bridge: the value of `sourceSignal` is written to `destSignal` of another interface. */
export interface ConnectSignalMapping extends MappingConversion {
  enabled: boolean;
  sourceSignal: string;
  destSignal: string;
  /** 'Strict' = identical value kinds only; 'Coerce' = safe widenings (bool↔int, int→float). */
  coercion?: 'Strict' | 'Coerce';
}

// -- Bridge cache (plan-566 R2-1) ---------------------------------------------
//
// The bridges used to live only in the CONNECT panel's component state, which
// made them invisible to everything else - in particular to the signal
// cross-reference list, which must name a 1:1 mapping or mirror rule as a
// usage of its signals even while the panel is closed. One cache now: loaded
// on demand while connected, updated by every successful PUT, reloaded on a
// profile switch, dropped on disconnect.

/** What the gateway's bridges look like right now. */
export interface ConnectBridgesState {
  /** null while not loaded (or the gateway lacks the endpoints). */
  mirrors: ConnectMirrorRule[] | null;
  mappings: ConnectSignalMapping[] | null;
  /** False when the connected gateway lacks the /config/mirrors endpoints (older EXE). */
  supported: boolean;
  /** A load finished (successfully or not) since the last connect. */
  loaded: boolean;
  /**
   * Bridge row the CONNECT panel was asked to show (`mapping:<i>` / `mirror:<i>`),
   * set by a "Used by" click; the panel scrolls to it and clears it.
   */
  revealKey: string | null;
}

// -- Live config push (plan-2024 P1) -------------------------------------------
//
// CONNECT pushes `{type:'config', instance, revision}` to every viewer tab after ANY configuration
// change (REST, tray, profile switch, rename). The push is only an invalidation: this tab re-reads
// interfaces, mirrors and mappings through the normal REST endpoints. One refresh runs at a time;
// pushes that arrive meanwhile are merged into exactly one follow-up. The applied revision moves only
// after a successful load, a transient failure keeps the last valid cache and retries (1/2/5 s).
//
// Write coordination (review follow-up): the interface cache and the bridge cache have more than one
// writer - the push refresh, the explicit loaders `fetchInterfaces()` / `reloadConnectBridges()` and
// the local mutations (POST / PUT). Every writer draws a sequence number from ONE counter when it
// STARTS; a part is written only when its number is newer than the last one written for that part,
// so an answer that started earlier can never overwrite one that started later. A target change
// (`setServerUrl`, disconnect, reset) bumps `_configEpoch`: everything still in flight for the old
// target writes nothing, the running refresh is aborted and its retry timer cleared.

/** Outcome of one config load. `unsupported` is reserved for a 404 of the endpoint. */
export type ConfigLoadResult<T> =
  | { kind: 'ok'; value: T; revision?: ConnectConfigRevision }
  | { kind: 'unsupported' }
  | { kind: 'transient-error'; message: string };

/** Options of the result loaders: an abort signal and the gateway to ask (default: the current one). */
export interface ConfigLoadOptions { signal?: AbortSignal; baseUrl?: string }

/** State of the "changed outside" notice. */
export interface ConnectConfigNotice { pending: boolean }

// ── Signal-config profiles (plan-258) ────────────────────────────────────

/** Summary of one signal-config profile (full snapshots stay server-side). */
export interface ConnectProfileInfo {
  name: string;
  /**
   * plan-718: the project-relative path of the file this profile lives in — the value a
   * `documents[].connectRef` points at. Absent for a gateway without a project root.
   */
  connectRef?: string | null;
  /**
   * plan-718: the manifest documents bound to this profile. More than one is the normal N:1 case
   * (two models sharing one CONNECT configuration). Empty without a project root.
   */
  documents?: string[];
  /**
   * @deprecated plan-718 — the legacy GLB file-name binding. Still served for one release
   * generation; use {@link connectRef}/{@link documents}, which survive renaming the model.
   */
  model?: string | null;
  interfaceCount: number;
  mirrorCount: number;
  mappingCount: number;
}

/** What `GET /config/profiles` answers. `projectScoped` is absent on an older gateway. */
export interface ConnectProfileList {
  active: string | null;
  projectScoped?: boolean;
  profiles: ConnectProfileInfo[];
}

// ── Gateway Log ──────────────────────────────────────────────────────────

/** One gateway log line from CONNECT's /logs endpoint. */
export interface ConnectLogEntry {
  seq: number;
  time: string;
  level: string;
  category: string;
  message: string;
  /** Interface/worker name the entry belongs to (e.g. "S7-plc1"), if attributable. */
  iface?: string | null;
}

/** What the gateway names when it refuses to cut a live plant's connection (F13). */
export interface ConnectPendingActivation {
  profile: string;
  connectRef: string;
  connectedInterfaces: string[];
}

/** The 200 body of `POST /project/active-document` (plan-725 §2.3). */
export interface ConnectActiveDocumentResult {
  activeProfile: string | null;
  connectRef: string | null;
  /** A configuration CONNECT created beside this document — the viewer writes the ref back (F4). */
  created: string | null;
  reloaded: boolean;
  pending: ConnectPendingActivation | null;
  activationError: string | null;
}

/**
 * Every way the call can end — and NONE of them is a thrown error.
 *
 * The caller is the tail of a write the user is waiting on (F12), so the result
 * type carries the failure instead of the control flow. `unsupported` is the
 * one that matters for compatibility: an older gateway has no such route (404),
 * and a bare Vite dev server answers the SPA's `index.html` with a 200 — both
 * mean "this feature is not there", not "something went wrong".
 */
export type ConnectActiveDocumentOutcome =
  | { kind: 'ok'; result: ConnectActiveDocumentResult }
  | { kind: 'unsupported'; reason: string }
  | { kind: 'mismatch'; servedProject: string | null; message: string }
  | { kind: 'error'; message: string };

/** The request body (plan-725 §2.3). */
export interface ConnectActiveDocumentRequest {
  projectId: string | null;
  /** `documents[].id` of the open document. **null never deactivates anything.** */
  id: string | null;
  path?: string | null;
  /** Switch even though interfaces are connected — the F13 confirmation. */
  force?: boolean;
}

/**
 * What the hero card has to SAY about the last notify — and nothing else.
 *
 * Three states, all of which would otherwise be silence: a switch the gateway
 * held back (F13), a gateway serving a different project (F6), and a `created`
 * configuration whose binding could not be written back (F4). The last one is
 * the reason this is surfaced at all: without it a file appears in the project
 * that nothing points at and whose origin the operator cannot reconstruct.
 */
export interface ConnectActiveDocumentState {
  pending: (ConnectPendingActivation & { documentId: string | null }) | null;
  /** Set while the confirmation is being sent, so the button can say so. */
  confirming: boolean;
  mismatch: string | null;
  writeBackError: string | null;
}
