// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/** CONNECT profiles (plan-2364). */

import type {
  TwinCatSettings,
  ModbusSettings,
  EthernetIpSettings,
  CtrlXSettings,
  CtrlXDataLayerSettings,
  RosSettings,
  RosTopicConfig,
  KebaSettings,
  FestoSettings,
  FanucSettings,
  YaskawaSettings,
  StaubliSettings,
  DensoSettings,
  S7Settings,
  KukaSettings,
  KukaRsiSettings,
  UniversalRobotsSettings,
  IgusRebelSettings,
  MitsubishiSettings,
  UdpSettings,
  WebSocketRealtimeSettings,
  WinmodY200Settings,
  RoboDkSettings,
  WandelbotsNovaSettings,
  AbbRobotStudioSettings,
  PlcSimAdvancedSettings,
  PviSettings,
  ConnectInterfaceTypeDef,
} from './connect-types';
import { SEW_DEFAULT_RECEIVE_TOPIC, SEW_DEFAULT_RECEIVE_ENCODING, SEW_DEFAULT_PUBLISH_TOPIC, SEW_DEFAULT_PUBLISH_ENCODING, SEW_DEFAULT_PUBLISH_INTERVAL_MS } from '../import/sew-symbol-table';


/** Backend default `TwinCatSettings` (ProtocolSettings.cs) — also the Edit-form seed for legacy/partial configs. */
export const TWINCAT_SETTINGS_DEFAULTS: TwinCatSettings = {
  netId: '',
  adsPort: 851,
  mode: 'SumCommand',
  maxSubCommands: 1000,
  writeAllInputsOnStart: false,
  readAllOutputsOnStart: false,
  useEmbeddedRouter: true,
  routerLocalNetId: null,
  targetAddress: '',
  regExImportSignals: [],
  regExSkipSignals: [],
  regExSymbolIsInput: [],
};

/** Backend default `ModbusSettings` for a `Modbus` (client) interface. */
export const MODBUS_SETTINGS_DEFAULTS: ModbusSettings = {
  host: '',
  port: 502,
  unitId: 1,
  isServer: false,
  wordOrder: 'ABCD',
  transport: 'Tcp',
  connectionTimeoutMs: 10000,
};

/** Same `ModbusSettings` shape, seeded for a `ModbusServer` (listener) interface. */
export const MODBUS_SERVER_SETTINGS_DEFAULTS: ModbusSettings = {
  host: '0.0.0.0',
  port: 502,
  unitId: 1,
  isServer: true,
  wordOrder: 'ABCD',
  transport: 'Tcp',
  connectionTimeoutMs: 10000,
};

/** Backend default `EthernetIpSettings`. */
export const ETHERNETIP_SETTINGS_DEFAULTS: EthernetIpSettings = {
  gateway: '',
  path: '1,0',
  plcType: 'ControlLogix',
  timeoutMs: 5000,
};

/** Backend default `CtrlXSettings`. */
export const CTRLX_SETTINGS_DEFAULTS: CtrlXSettings = {
  address: '',
  useSsl: true,
  username: null,
  password: null,
  bridgePath: '/ctrlx-rv-bridge/ws',
  directPort: 8080,
  tokenTtlMinutes: 10,
  publishIntervalMs: null,
};

/** Backend default `CtrlXDataLayerSettings`. */
export const CTRLXDATALAYER_SETTINGS_DEFAULTS: CtrlXDataLayerSettings = {
  address: '',
  port: 443,
  username: null,
  password: null,
  allowUntrustedCertificate: false,
  useStatelessSubscription: false,
  publishIntervalMs: 100,
  keepaliveIntervalMs: 60000,
  errorIntervalMs: 10000,
  samplingIntervalUs: 0,
  queueSize: 100,
  queueBehaviour: 'DiscardOldest',
  valueChange: 'StatusValue',
  browseRootPaths: [],
  maxSubscriptionNodes: 500,
  stableConnectionSec: 30,
  tokenTtlMinutes: 10,
};

/** Backend default `RosSettings` (InterfaceConfig.cs). */
export const ROS_SETTINGS_DEFAULTS: RosSettings = {
  url: 'ws://localhost:9090',
  token: null,
  axisCount: 0,
  topics: [],
  services: [],
};

/** Backend defaults for a new ROS topic row. */
export const ROS_TOPIC_DEFAULTS: RosTopicConfig = {
  topic: '',
  messageType: '',
  mode: 'Fields',
  unitMode: 'Si',
  throttleRateMs: 0,
  queueLength: 1,
  publishIntervalMs: 100,
  publishOnChange: false,
  jointNames: [],
};

/** Backend default `KebaSettings`. */
export const KEBA_SETTINGS_DEFAULTS: KebaSettings = {
  host: '',
  httpPort: 80,
  wsPort: 80,
  username: 'Administrator',
  password: null,
  importRootPaths: ['SYS'],
  outputTopicName: 'realvirtual_outputs',
  inputTopicName: 'realvirtual_inputs',
  connectionTimeoutSeconds: 10,
  cycleTimeMs: 100,
  useOnChange: true,
  usePatternMatching: true,
  inputPatterns: ['input'],
  outputPatterns: ['output'],
};

/** Backend default `FestoSettings`. */
export const FESTO_SETTINGS_DEFAULTS: FestoSettings = {
  host: '',
  port: 41100,
  useTls: true,
  username: 'admin',
  password: null,
  useSubscription: true,
  subscriptionCycleMs: 100,
  validateCertificate: true,
  connectionTimeoutSeconds: 10,
};

/** Backend default `FanucSettings`. */
export const FANUC_SETTINGS_DEFAULTS: FanucSettings = {
  address: '127.0.0.1',
  port: 60008,
  axisCount: 6,
};

/** Backend default `YaskawaSettings`. No axes are registered without calibration. */
export const YASKAWA_SETTINGS_DEFAULTS: YaskawaSettings = {
  address: '127.0.0.1',
  port: 10040,
  axisCount: 6,
  timeoutMs: 1500,
  pulsesPerDegree: [],
};

/** Backend default `StaubliSettings`. Port 0 selects the automatic SOAP port. */
export const STAUBLI_SETTINGS_DEFAULTS: StaubliSettings = {
  address: '127.0.0.1',
  port: 0,
  username: null,
  password: null,
  axisCount: 6,
  timeoutMs: 1500,
  robotIndex: 0,
};

/** Backend default `DensoSettings`. */
export const DENSO_SETTINGS_DEFAULTS: DensoSettings = {
  host: '127.0.0.1',
  controllerType: 'RC8',
  controllerName: 'Robot1',
  wincapsProject: '',
  connectRealRobot: false,
  timeoutMs: 3000,
  retry: 3,
  watchdogMs: 400,
  axisCount: 6,
};

/** Backend default `S7Settings` (plan-540 Phase 11). */
export const S7_SETTINGS_DEFAULTS: S7Settings = {
  connectionTimeoutMs: 10000,
  symbolTable: '',
};

/** Backend default `KukaSettings`. */
export const KUKA_SETTINGS_DEFAULTS: KukaSettings = {
  host: '127.0.0.1',
  port: 54600,
  connectTimeoutMs: 5000,
  maxDigitalSignals: 10,
  axisCount: 6,
};

/** Backend default `KukaRsiSettings`. */
export const KUKARSI_SETTINGS_DEFAULTS: KukaRsiSettings = {
  listenIp: '0.0.0.0',
  rsiPort: 49152,
  cycleMs: 4,
  axisPosTag: 'AIPos',
  receiveTimeoutMs: 100,
  maxConsecutiveTimeouts: 10,
  axisCount: 6,
  digitalChannels: 8,
  analogChannels: 0,
  echoIpoc: true,
};

/** Backend default `UniversalRobotsSettings`. */
export const UNIVERSALROBOTS_SETTINGS_DEFAULTS: UniversalRobotsSettings = {
  host: '192.168.0.4',
  rtdePort: 30004,
  secondaryPort: 30001,
  outputFrequency: 20,
  axisCount: 6,
  connectTimeoutMs: 5000,
};

/** Backend default `IgusRebelSettings`. */
export const IGUSREBEL_SETTINGS_DEFAULTS: IgusRebelSettings = {
  host: '127.0.0.1',
  port: 3921,
  axisCount: 6,
  speed: 100,
  activateOnConnect: true,
  jointVelocityPercent: 100,
  cartVelocityMmPerSec: 100,
  connectTimeoutMs: 5000,
  aliveTimeoutMs: 10000,
};

/** Backend default `MitsubishiSettings`. */
export const MITSUBISHI_SETTINGS_DEFAULTS: MitsubishiSettings = {
  host: '192.168.3.39',
  port: 5001,
  connectionTimeoutMs: 5000,
  optimizeBatchReads: true,
  maxGapSize: 5,
  minBatchSize: 3,
  maxBatchSizeBits: 960,
  maxBatchSizeWords: 120,
  csvFile: '',
  importComments: true,
  maxImportDevices: 1000,
  validateDeviceAddresses: true,
  importPhysicalInputs: true,
  importPhysicalOutputs: true,
  importInternalRelays: true,
  importDataRegisters: true,
  importTimers: true,
  importCounters: true,
  importStateRelays: true,
  importSpecialDevices: false,
};

/** Backend default `UdpSettings`. */
export const UDP_SETTINGS_DEFAULTS: UdpSettings = {
  localPort: 11001,
  localBindAddress: '0.0.0.0',
  remoteHost: '127.0.0.1',
  remotePort: 11000,
  littleEndian: true,
  symbolTable: '',
  splitChar: ';',
};

/** Backend default `WebSocketRealtimeSettings`. */
export const WEBSOCKETREALTIME_SETTINGS_DEFAULTS: WebSocketRealtimeSettings = {
  isServer: true,
  address: '127.0.0.1',
  port: 8080,
  useSsl: false,
  path: '',
  clientName: 'Client',
  bindAddress: '127.0.0.1',
  apiKey: null,
  allowedOrigins: [],
  maxMessageBytes: 1024 * 1024,
  onlyTransmitChangedInputs: false,
  defaultSignalDirection: 'Output',
  usePatternMatching: true,
  inputPatterns: ['Unity'],
  outputPatterns: [],
};

/** Backend default `WinmodY200Settings`. */
export const WINMODY200_SETTINGS_DEFAULTS: WinmodY200Settings = {
  sharedMemoryName: 'Y200',
  mutexName: '',
  mutexTimeoutMs: 1000,
  signalList: '',
  keepAliveSeconds: 0,
};

/** Backend default `RoboDkSettings`. */
export const ROBODK_SETTINGS_DEFAULTS: RoboDkSettings = {
  host: 'localhost',
  port: 20500,
  robotName: '',
  programName: '',
  axisCount: 6,
  paramPollMs: 500,
  runProgramOnConnect: false,
  loopProgram: false,
  stopProgramOnDisconnect: false,
  simulationSpeed: 1,
  forceSimulateRunMode: true,
  connectTimeoutMs: 5000,
  responseTimeoutMs: 5000,
};

/** Backend default `WandelbotsNovaSettings`. */
export const WANDELBOTSNOVA_SETTINGS_DEFAULTS: WandelbotsNovaSettings = {
  server: 'http://localhost',
  cell: 'cell',
  motionGroup: '',
  controller: '',
  username: null,
  password: null,
  token: null,
  axisCount: 6,
  streamRateMs: 20,
  programTemplate: '',
  programTimeoutSeconds: 300,
  startProgramOnConnect: false,
  loopProgram: false,
  maxMessageBytes: 1024 * 1024,
  responseTimeoutMs: 5000,
};

/** Backend default `AbbRobotStudioSettings`. */
export const ABB_ROBOTSTUDIO_SETTINGS_DEFAULTS: AbbRobotStudioSettings = {
  sharedMemoryName: 'SIMITShared Memory',
};

/** Backend default `PlcSimAdvancedSettings`. */
export const PLCSIMADVANCED_SETTINGS_DEFAULTS: PlcSimAdvancedSettings = {
  instanceName: 'PLCSimInstance',
  remoteAddress: '',
  apiPathOverride: '',
  hmiTagsOnly: false,
  dataBlockFilter: '',
  regExImportSignals: [],
  regExSkipSignals: [],
  regExSymbolIsInput: [],
  ensureRunning: false,
};

/** Backend default `PviSettings`. */
export const PVI_SETTINGS_DEFAULTS: PviSettings = {
  connectionType: 'Ansl',
  host: '127.0.0.1',
  port: null,
  communicationTimeoutMs: 1500,
  userName: null,
  password: null,
  sourceStation: 1,
  destinationStation: 2,
  localPort: 0,
  refreshTimeMs: 100,
  cpuStatePollSeconds: 2,
  licensePollSeconds: 60,
  apiPathOverride: null,
  maxBrowseVariables: 5000,
};

/**
 * All interface types the "Add Interface" list offers, in display order. This is the single
 * source of truth for both the Add-flow list (label + description) and the minimal default
 * payload posted when a type is picked (plan-243 §2.6 "WebUI form").
 */
export const CONNECT_INTERFACE_TYPES: ConnectInterfaceTypeDef[] = [
  {
    // plan-2235: authenticated read proxy (`ctx.apiBridge`); carries no signals. Credentials stay in CONNECT.
    type: 'RESTAPI',
    label: 'REST API',
    group: 'Fieldbus & IT',
    keywords: ['rest', 'api', 'http', 'oauth2', 'proxy', 'cloud'],
    docSlug: 'rest-api',
    beta: false,
    description: 'Authenticated read proxy for allowed external API paths',
    defaults: {
      restApi: {
        baseUrl: '',
        auth: { kind: 'OAuth2ClientCredentials', tokenUrl: '', clientId: '', clientSecret: '', scope: null },
        allow: [],
        timeoutSec: 30,
        maxResponseMb: 50,
      },
    },
  },
  {
    type: 'MQTT',
    label: 'MQTT Broker',
    group: 'Fieldbus & IT',
    keywords: ['mqtt', 'broker', 'iot', 'publish', 'subscribe', 'siemens', 'process image'],
    docSlug: 'mqtt',
    beta: false,
    description: 'Topics or Siemens process image via broker',
    defaults: { brokerUrl: 'mqtt://localhost:1883' },
  },
  {
    // plan-457: SEW MOVI-C is the MQTT worker in Json topic mode. The preset pre-creates the two
    // Json topics of a SEW station with the symbol-table import defaults, so the import replaces
    // them by topic name instead of appending. Signals stay empty until the table is imported.
    type: 'MQTT',
    preset: 'SEW',
    label: 'SEW MOVI-C (MQTT Json)',
    group: 'PLCs',
    keywords: ['sew', 'eurodrive', 'movi-c', 'codesys', 'mqtt', 'json', 'process image'],
    docSlug: 'mqtt',
    beta: false,
    description: 'SEW / Codesys station — flat JSON process image on SEW/SimOUT and SEW/SimIN',
    defaults: {
      brokerUrl: 'mqtt://localhost:1883',
      topics: [
        { topic: SEW_DEFAULT_RECEIVE_TOPIC, mode: 'Json', qos: 1, retained: false, encoding: SEW_DEFAULT_RECEIVE_ENCODING, signals: [] },
        { topic: SEW_DEFAULT_PUBLISH_TOPIC, mode: 'Json', qos: 1, retained: false, encoding: SEW_DEFAULT_PUBLISH_ENCODING, publishIntervalMs: SEW_DEFAULT_PUBLISH_INTERVAL_MS, signals: [] },
      ],
    },
  },
  {
    // Sparkplug is its own interface identity over the MQTT worker. Browse creates containers
    // when metrics are added. Only gateways advertising the preset may offer it.
    type: 'MQTT',
    preset: 'SparkplugB',
    label: 'Sparkplug B (MQTT)',
    group: 'Fieldbus & IT',
    keywords: ['sparkplug', 'sparkplug b', 'ignition', 'inductive automation', 'mqtt', 'tahu', 'edge node'],
    docSlug: 'mqtt',
    beta: true,
    description: 'Read Sparkplug B edge nodes over MQTT 3.1.1 — Ignition, Tahu and other publishers',
    defaults: { preset: 'SparkplugB', brokerUrl: 'mqtt://localhost:1883', mqtt: { protocolVersion: '3.1.1' } },
    gatewayOnly: true,
  },
  {
    type: 'OpcUa',
    label: 'OPC UA',
    group: 'Fieldbus & IT',
    keywords: ['opc', 'opc ua', 'opcua', 'server', 'nodeid'],
    docSlug: 'opc-ua',
    beta: false,
    description: 'Browse and subscribe to an OPC UA server',
    defaults: { endpoint: 'opc.tcp://localhost:4840' },
  },
  {
    type: 'S7',
    label: 'Siemens S7',
    group: 'PLCs',
    keywords: ['siemens', 's7-300', 's7-400', 's7-1200', 's7-1500', 'tia', 'plc'],
    docSlug: 'siemens-s7',
    beta: false,
    description: 'S7comm to S7-300/400/1200/1500 and PLCSIM Advanced',
    defaults: { ipAddress: '192.168.1.50', rack: 0, slot: 1 },
  },
  {
    type: 'TwinCat',
    label: 'Beckhoff TwinCAT ADS',
    group: 'PLCs',
    keywords: ['beckhoff', 'twincat', 'ads', 'ams', 'plc'],
    docSlug: 'twincat-ads',
    beta: false,
    description: 'Symbolic access, embedded AMS router',
    defaults: { twinCat: { ...TWINCAT_SETTINGS_DEFAULTS } },
  },
  {
    type: 'Modbus',
    label: 'Modbus TCP Client',
    group: 'Fieldbus & IT',
    keywords: ['modbus', 'tcp', 'client', 'master', 'coils', 'registers'],
    docSlug: 'modbus-tcp',
    beta: false,
    description: 'Read/write coils and registers of a Modbus device',
    defaults: { modbus: { ...MODBUS_SETTINGS_DEFAULTS } },
  },
  {
    type: 'ModbusServer',
    label: 'Modbus TCP Server',
    group: 'Fieldbus & IT',
    keywords: ['modbus', 'tcp', 'server', 'slave', 'coils', 'registers'],
    docSlug: 'modbus-tcp',
    beta: false,
    description: 'CONNECT acts as slave; PLCs connect to CONNECT',
    defaults: { allowWebToPlc: true, modbus: { ...MODBUS_SERVER_SETTINGS_DEFAULTS } },
  },
  {
    type: 'EthernetIp',
    label: 'EtherNet/IP',
    group: 'PLCs',
    keywords: ['allen-bradley', 'rockwell', 'controllogix', 'compactlogix', 'micro800', 'ethernet/ip', 'plc'],
    docSlug: 'ethernet-ip',
    beta: false,
    description: 'Allen-Bradley ControlLogix/CompactLogix/Micro800 tags',
    defaults: { ethernetIp: { ...ETHERNETIP_SETTINGS_DEFAULTS } },
  },
  {
    type: 'CtrlX',
    label: 'Bosch Rexroth ctrlX',
    group: 'PLCs',
    keywords: ['bosch', 'rexroth', 'ctrlx', 'core', 'bridge', 'plc'],
    docSlug: 'ctrlx',
    beta: false,
    description: 'Tunnel to the ctrlx-rv-bridge snap on a ctrlX CORE',
    defaults: { ctrlX: { ...CTRLX_SETTINGS_DEFAULTS } },
  },
  {
    type: 'CtrlXDataLayer',
    label: 'Bosch Rexroth ctrlX (Data Layer)',
    group: 'PLCs',
    keywords: ['bosch', 'rexroth', 'ctrlx', 'data layer', 'rest', 'sse', 'plc'],
    docSlug: 'ctrlx',
    beta: false,
    description: 'Native REST/SSE connection to the ctrlX Data Layer',
    defaults: {
      ctrlXDataLayer: {
        ...CTRLXDATALAYER_SETTINGS_DEFAULTS,
        browseRootPaths: [...CTRLXDATALAYER_SETTINGS_DEFAULTS.browseRootPaths],
      },
    },
  },
  {
    type: 'Ros',
    label: 'ROS 2 (rosbridge)',
    group: 'Robotics',
    keywords: ['ros', 'ros2', 'rosbridge', 'robot', 'topics', 'services'],
    docSlug: 'ros2',
    description: 'ROS 2 topics, robot states and services via rosbridge WebSocket',
    defaults: { ros: { ...ROS_SETTINGS_DEFAULTS, topics: [], services: [] } },
    beta: true,
  },
  {
    type: 'Keba',
    label: 'Keba Kemro X',
    group: 'PLCs',
    keywords: ['keba', 'kemro', 'kemro x', 'websocket', 'plc'],
    docSlug: 'keba',
    beta: false,
    description: 'Variable service via WebSocket topics and write_vars',
    defaults: { keba: { ...KEBA_SETTINGS_DEFAULTS } },
  },
  // plan-540: the robot and controller ports of the realvirtual for Unity interfaces, in the
  // gateway catalog's order (labels and descriptions as `InterfaceTypeEndpoints.Catalog`).
  {
    type: 'Kuka',
    label: 'KUKA OfficeLite (Y200 TCP)',
    group: 'Robotics',
    keywords: ['kuka', 'officelite', 'y200', 'opencommissioning', 'robot'],
    docSlug: 'kuka-officelite',
    beta: false,
    description: '$IN/$OUT bits and joint positions via the OC_Assistant_OfficeLite Y200 server',
    defaults: { kuka: { ...KUKA_SETTINGS_DEFAULTS } },
  },
  {
    type: 'KukaRsi',
    label: 'KUKA iiQKA / RSI (UDP)',
    group: 'Robotics',
    keywords: ['kuka', 'iiqka', 'rsi', 'vrc', 'robot'],
    docSlug: 'kuka-rsi',
    beta: false,
    description: 'Joint positions and RSI digital/analog IO from a KUKA iiQKA VRC or controller (RSI Ethernet)',
    defaults: { kukaRsi: { ...KUKARSI_SETTINGS_DEFAULTS } },
  },
  {
    type: 'UniversalRobots',
    label: 'Universal Robots (RTDE)',
    group: 'Robotics',
    keywords: ['universal robots', 'ur', 'ursim', 'rtde', 'urscript', 'robot'],
    docSlug: 'universal-robots',
    beta: false,
    description: 'Joint positions, digital outputs and robot state via RTDE; digital inputs via URScript (URSim or UR controller)',
    defaults: { universalRobots: { ...UNIVERSALROBOTS_SETTINGS_DEFAULTS } },
  },
  {
    type: 'IgusRebel',
    label: 'igus ReBeL (CRI)',
    group: 'Robotics',
    keywords: ['igus', 'rebel', 'rebel robot', 'irc', 'cri', 'robot'],
    docSlug: 'igus-rebel',
    beta: false,
    description: 'Joint positions, digital outputs, global signals and move commands for an igus robot control (iRC) via CRI',
    defaults: { igusRebel: { ...IGUSREBEL_SETTINGS_DEFAULTS } },
  },
  {
    type: 'Mitsubishi',
    label: 'Mitsubishi MELSEC (MC 3E)',
    group: 'PLCs',
    keywords: ['mitsubishi', 'melsec', 'iq-r', 'iq-f', 'mc', 'slmp', 'gx works3', 'plc'],
    docSlug: 'mitsubishi-melsec',
    beta: false,
    description: 'Bit and word devices of a MELSEC iQ-R / Q / L / iQ-F PLC via MC protocol (SLMP 3E binary); GX Works3 CSV import',
    defaults: { mitsubishi: { ...MITSUBISHI_SETTINGS_DEFAULTS } },
  },
  {
    type: 'Udp',
    label: 'UDP (binary telegram)',
    group: 'PLCs',
    keywords: ['udp', 'binary', 'telegram', 'datagram', 'scada'],
    docSlug: 'udp',
    beta: false,
    description: 'Fixed binary UDP telegrams to and from a PLC, SCADA or custom tool; CSV symbol table import',
    defaults: { udp: { ...UDP_SETTINGS_DEFAULTS } },
  },
  {
    type: 'Udp',
    preset: 'SEW-UDP',
    label: 'SEW MOVI-C (UDP)',
    group: 'PLCs',
    keywords: ['sew', 'eurodrive', 'movi-c', 'udp', 'binary', 'telegram'],
    docSlug: 'udp',
    beta: false,
    description: 'Fixed binary UDP telegrams of a SEW MOVI-C station (Unity SEW UDP layout); SEW symbol table import',
    defaults: { udp: { ...UDP_SETTINGS_DEFAULTS }, updateCycleMs: 20 },
  },
  {
    type: 'Udp',
    preset: 'CODESYS-NVL',
    label: 'CODESYS NVL (UDP)',
    group: 'PLCs',
    keywords: ['codesys', 'nvl', 'network variable list', 'wago', 'ctrlx', 'plc'],
    docSlug: 'codesys',
    description: 'CODESYS network variable lists (NVL) over UDP — cyclic or on-change exchange with a CODESYS PLC (ctrlX PLC, CODESYS Control, WAGO, …); .gvl import in WEB',
    defaults: {
      udp: {
        ...UDP_SETTINGS_DEFAULTS,
        framing: 'CodesysNvl',
        nvlLists: [],
        nvlStringEncoding: 'Utf8',
        localPort: 1202,
        remotePort: 1202,
      },
      updateCycleMs: 10,
    },
    beta: false,
  },
  {
    type: 'DTrack',
    label: 'ART DTrack (tracking)',
    group: 'Tracking & simulation',
    keywords: ['art', 'dtrack', 'tracking', 'flystick', 'cave', 'head tracking'],
    docSlug: 'dtrack',
    beta: false,
    description: 'Head and Flystick tracking from ART DTrack over UDP — poses (mm, quaternion, Y up), buttons with press counters and joystick as signals',
    defaults: {
      dTrack: {
        localPort: 5000,
        localBindAddress: '0.0.0.0',
        bodyCount: 4,
        flystickCount: 1,
        buttonCount: 8,
        sourceUpAxis: 'Z',
        timeoutMs: 1000,
      },
    },
  },
  {
    type: 'NatNet',
    label: 'OptiTrack NatNet (tracking)',
    group: 'Tracking & simulation',
    keywords: ['optitrack', 'natnet', 'motive', 'tracking', 'motion capture'],
    docSlug: 'natnet',
    beta: false,
    description: 'Rigid body tracking from Motive over UDP — poses (mm, quaternion, Y up), NatNet 3.1 / 4.0 / 4.1',
    defaults: {
      natNet: {
        serverAddress: '',
        commandPort: 1510,
        multicastGroup: '239.255.42.99',
        dataPort: 1511,
        localInterface: '',
        bitstreamVersion: 'Auto',
        bodyIds: [1, 2, 3, 4],
        sourceUpAxis: 'Y',
        timeoutMs: 1000,
      },
    },
  },
  {
    type: 'WebSocketRealtime',
    label: 'WebSocket Realtime (realvirtual v2)',
    group: 'Fieldbus & IT',
    keywords: ['realvirtual', 'websocket', 'realtime', 'unity', 'signal exchange'],
    docSlug: 'websocket-realtime',
    beta: false,
    description: 'Signal exchange with Unity, another CONNECT or the ctrlX bridge over the realvirtual WebSocket protocol v2 — server or client',
    defaults: {
      webSocketRealtime: {
        ...WEBSOCKETREALTIME_SETTINGS_DEFAULTS,
        allowedOrigins: [...WEBSOCKETREALTIME_SETTINGS_DEFAULTS.allowedOrigins],
        inputPatterns: [...WEBSOCKETREALTIME_SETTINGS_DEFAULTS.inputPatterns],
        outputPatterns: [...WEBSOCKETREALTIME_SETTINGS_DEFAULTS.outputPatterns],
      },
    },
  },
  {
    type: 'RoboDk',
    label: 'RoboDK (API)',
    group: 'Robotics',
    keywords: ['robodk', 'robot', 'simulation', 'joints', 'station'],
    docSlug: 'robodk',
    beta: false,
    description: 'Robot joints, station parameters and program start / stop / loop of a running RoboDK station via the RoboDK API',
    defaults: { roboDk: { ...ROBODK_SETTINGS_DEFAULTS } },
  },
  {
    type: 'WandelbotsNova',
    label: 'Wandelbots NOVA',
    group: 'Robotics',
    keywords: ['wandelbots', 'nova', 'wandelscript', 'robot'],
    docSlug: 'wandelbots-nova',
    beta: false,
    description: 'Robot joints, controller IOs and Wandelscript program start / stop / loop of a Wandelbots NOVA cell via the NOVA API',
    defaults: { wandelbotsNova: { ...WANDELBOTSNOVA_SETTINGS_DEFAULTS } },
  },
  {
    type: 'Festo',
    label: 'Festo AX / PLCnext',
    group: 'PLCs',
    keywords: ['festo', 'ax', 'plcnext', 'phoenix contact', 'rsc', 'plc'],
    docSlug: 'festo-plcnext',
    beta: false,
    description: 'RSC data access with subscription or polling',
    defaults: { festo: { ...FESTO_SETTINGS_DEFAULTS } },
  },
  {
    type: 'Fanuc',
    label: 'FANUC (RoboGuide / Robot-IF)',
    group: 'Robotics',
    keywords: ['fanuc', 'roboguide', 'robot-if', 'snpx', 'robot'],
    docSlug: 'fanuc',
    beta: false,
    description: 'SNPX signals (do/di/ui/…) and joint positions',
    defaults: { fanuc: { ...FANUC_SETTINGS_DEFAULTS } },
  },
  {
    type: 'Yaskawa',
    label: 'Yaskawa Motoman (HSES)',
    group: 'Robotics',
    keywords: ['yaskawa', 'motoman', 'hses', 'robot'],
    docSlug: 'yaskawa',
    description: 'Joint positions, I/O, variables and status via HSES',
    defaults: { yaskawa: { ...YASKAWA_SETTINGS_DEFAULTS, pulsesPerDegree: [] } },
    beta: true,
  },
  {
    type: 'Staubli',
    label: 'Staubli (CS8/CS9 SOAP)',
    group: 'Robotics',
    keywords: ['staubli', 'cs8', 'cs9', 'soap', 'robot'],
    docSlug: 'staubli',
    description: 'Read-only joint positions, I/O and running status via SOAP',
    defaults: { staubli: { ...STAUBLI_SETTINGS_DEFAULTS } },
    beta: true,
  },
  {
    type: 'Denso',
    label: 'Denso (b-CAP / WinCaps VRC)',
    group: 'Robotics',
    keywords: ['denso', 'b-cap', 'wincaps', 'vrc', 'robot'],
    docSlug: 'denso',
    beta: false,
    description: 'IO/I/F/S variables and joint positions via b-CAP',
    defaults: { denso: { ...DENSO_SETTINGS_DEFAULTS } },
  },
  {
    // plan-540 Phase 8: Windows-only on the gateway (WINMOD runs on the same machine). `gatewayOnly`
    // keeps it out of the static fallback list, so the Add list shows it only when the connected
    // gateway's own catalog reports it.
    type: 'WinmodY200',
    label: 'WINMOD Y200 (Shared Memory)',
    group: 'Tracking & simulation',
    keywords: ['winmod', 'y200', 'shared memory', 'simulation'],
    docSlug: 'winmod',
    beta: false,
    description: 'Signal exchange with WINMOD over its Y200 shared memory on this machine; WINMOD signal list import',
    defaults: { winmodY200: { ...WINMODY200_SETTINGS_DEFAULTS } },
    gatewayOnly: true,
  },
  {
    type: 'AbbRobotStudio',
    label: 'ABB RobotStudio (SIMIT SHM)',
    group: 'Tracking & simulation',
    keywords: ['abb', 'robotstudio', 'simit', 'shared memory', 'robot', 'simulation'],
    docSlug: 'abb-robotstudio',
    beta: false,
    description: 'Shared-memory exchange with RobotStudio on this machine',
    defaults: { abbRobotStudio: { ...ABB_ROBOTSTUDIO_SETTINGS_DEFAULTS } },
  },
  {
    type: 'SHM',
    label: 'Shared Memory (SIMIT)',
    group: 'Tracking & simulation',
    keywords: ['siemens', 'simit', 'shm', 'shared memory', 'simulation'],
    docSlug: 'simit-shared-memory',
    beta: false,
    description: 'SIMIT-layout shared memory for a Unity/SIMIT consumer on this machine',
    defaults: { sharedMemory: { sharedMemoryName: 'realvirtualSHM', useGlobalNamespace: false } },
  },
  {
    // plan-491: the NATIVE PLCSIM Advanced path — no S7comm, no absolute DB addresses, no PUT/GET
    // and no virtual Ethernet adapter. Windows-only on the gateway, so the entry only reaches the
    // Add list when `GET /interface-types` actually offers it.
    type: 'PlcSimAdvanced',
    label: 'Siemens PLCSIM Advanced (native API)',
    group: 'PLCs',
    keywords: ['siemens', 'plcsim', 'plcsim advanced', 'tia', 'simulation', 'plc'],
    docSlug: 'plcsim-advanced',
    beta: false,
    description: 'In-process Siemens simulation API — symbolic tags, optimized DBs, no coupler and no PUT/GET',
    defaults: {
      plcSimAdvanced: {
        ...PLCSIMADVANCED_SETTINGS_DEFAULTS,
        regExImportSignals: [...PLCSIMADVANCED_SETTINGS_DEFAULTS.regExImportSignals],
        regExSkipSignals: [...PLCSIMADVANCED_SETTINGS_DEFAULTS.regExSkipSignals],
        regExSymbolIsInput: [...PLCSIMADVANCED_SETTINGS_DEFAULTS.regExSymbolIsInput],
      },
    },
  },
  {
    // plan-552: Windows-only on the gateway (needs the local B&R PVI installation). `gatewayOnly`
    // keeps it out of the static fallback list; the label matches the gateway catalog.
    type: 'Pvi',
    label: 'B&R PVI (ANSL/INA2000)',
    group: 'PLCs',
    keywords: ['b&r', 'bernecker', 'rainer', 'pvi', 'ansl', 'ina2000', 'arsim', 'plc'],
    docSlug: 'br-pvi',
    beta: false,
    description: 'B&R controllers and ArSim through the local B&R PVI installation — global, task-local and module variables, structure members and array elements; variable browse',
    defaults: { pvi: { ...PVI_SETTINGS_DEFAULTS } },
    gatewayOnly: true,
  },
];

// Static imports of the lazy panel make its synchronous fallback available before rendering.
import { setConnectInterfaceTypeDefaults } from './connect-state';
setConnectInterfaceTypeDefaults(CONNECT_INTERFACE_TYPES);
