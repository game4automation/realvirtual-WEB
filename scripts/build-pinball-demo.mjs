// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

// Plan 2738. Run with node scripts/build-pinball-demo.mjs [--check].
// The Private runner opens the Blender source in the real asset editor.
// Commands author the model. Rebuilding the same scene keeps its existing node IDs.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { stableDocumentId } from './_rv-manifest.mjs';
import { assertNoSchemaValueViolations } from './lib/rv-schema-value-check.mjs';
import { readGlb, writeGlb } from './lib/rv-glb.mjs';

const privateRoot = fileURLToPath(new URL('../../realvirtual-WebViewer-Private~/', import.meta.url));
const dir = join(privateRoot, 'projects/Physics');
const input = 'PinballTable.glb';
const output = 'Pinball.glb';
const read = file => readFileSync(join(dir, file));
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const manifest = read('project.json');
const project = JSON.parse(manifest);
assert.equal(project.kind, 'demo');
const table = read(input);
const { json } = readGlb(table);
const model = JSON.parse(read('blender/colliders.json'));
const { colliders, drain } = model;
const region = 'Scene/Table';
const signals = 'Scene/Controls';
const ref = name => signals + '/' + name;
const paths = new Map();
function visit(index, parent) {
  const { name, children = [] } = json.nodes[index];
  assert(!paths.has(name), 'Duplicate node ' + name);
  const path = parent + '/' + name;
  paths.set(name, path);
  for (const child of children) visit(child, path);
}
assert.equal(json.scenes[0].name, 'Scene');
for (const index of json.scenes[0].nodes) visit(index, 'Scene');
assert.equal(new Set(colliders.map(c => c.name)).size, 45);
const stars = [...paths.keys()].filter(n => n.startsWith('Star_')).sort();
assert.equal(stars.length, 53);
const bumpers = ['Bumper_Left', 'Bumper_Center', 'Bumper_Right'];
const slings = ['Sling_L', 'Sling_R'];
const kickers = [...bumpers, 'Kickback_L', ...slings];
const hits = kickers.map(n => n + '_Hit');
// KeyboardEvent.code is physical. KeyZ is labelled Y on a German QWERTZ keyboard.
const keys = { Start: ['KeyS'], Launch: ['Space', 'KeyP'], FlipperL: ['KeyZ', 'ArrowLeft'], FlipperR: ['KeyM', 'ArrowRight'] };
// P5b: the two flipper buttons sit in corner trims over the front corners of
// rails and lockdown bar, seen from the top-down start view. They are the main control on phones
// and desktops (multi-touch: one button per finger); each owns its own
// PLCInputBool <action>_Top. Every ball is served automatically; the plunger
// knob at the front (pull = hold) and the keyboard launch by hand. There is no
// Start button on the cabinet: the first flipper or launch starts a game, and
// keyboard S and the desktop station keep Start.
const top = { FlipperL: 'Left', FlipperR: 'Right' };
// The gallery card and Try this hints (root component Showcase,
// scenes[0].extras.realvirtual.Showcase). The generator owns it like the rest of
// the document, so a rerun writes it again (files-models 3); the manifest row
// caches the same block (documents-projects 3). Thomas' P5b end state: every ball
// is served automatically, a flipper starts the game, the plunger stays manual.
const showcase = Object.freeze({
  Category: 'simulation-physics',
  Order: 10,
  Featured: true,
  TryThis: Object.freeze([
    'Balls are served automatically: tap a flipper button on your phone, or press an arrow key, to start a game.',
    'Flip with the arrow keys or Y and M; pull the plunger or press Space to launch the ball by hand.',
  ]),
  // Thomas 20.12.2026: no "Evaluation" notice over the playfield (contract-files-models rule 8
  // amendment 2026-12-20); licence and terms gate stay.
  HideDemoNotice: true,
});
// normalizeShowcase (src/core/project/rv-showcase.ts) drops the whole card for more than
// three hints or a hint longer than 120 characters.
assert(showcase.TryThis.length <= 3 && showcase.TryThis.every(t => t.trim().length <= 120), 'Showcase TryThis too long');
const cabinet = ['Launch', 'FlipperL', 'FlipperR'];
const inputs = [...Object.keys(keys).flatMap(k => [k + '_Key', k + '_Panel',
  ...(cabinet.includes(k) ? [k + '_Btn3D'] : []), ...(k in top ? [k + '_Top'] : [])]),
  ...hits, 'Drained'];
const outputs = ['Flipper_L_Out', 'Flipper_R_Out', 'Start_Lamp', 'Launch_Out', 'Playing',
  'GameStart_Out', 'Drain_Out', 'KickbackMsg', 'KickbackLamp', ...kickers.map(n => n + '_Out'), ...stars.map(name => name + '_On')];
const counters = ['Score', 'Balls'];
const declarations = (names, type) => names.map(n => '    ' + n + ' : ' + type + ';').join('\n');
const program = `PROGRAM Pinball
VAR_EXTERNAL
${declarations([...inputs, ...outputs], 'BOOL')}
${declarations(counters, 'DINT')}
    Pull_mm : REAL;
END_VAR
VAR
    BeginGame : R_TRIG;
    LaunchRequest : R_TRIG;
    FlipStartL : R_TRIG;
    FlipStartR : R_TRIG;
    Held : BOOL;
    ManualPull : BOOL;
    Pulling : BOOL;
    Pull : TON;
    Lost : R_TRIG;
    LeftHit : R_TRIG;
    CenterHit : R_TRIG;
    RightHit : R_TRIG;
    KickbackHit : R_TRIG;
    KickbackTimer : TON;
    SlingLeftHit : R_TRIG;
    SlingRightHit : R_TRIG;
    Serving : BOOL;
    AutoLaunch : TON;
    Beat : TON;
    Phase : INT;
    Flash : INT;
    Fade : INT;
    AllOn : BOOL;
END_VAR

BeginGame(CLK := Start_Key OR Start_Panel);
Held := Launch_Key OR Launch_Panel OR Launch_Btn3D;
LaunchRequest(CLK := Held);
Lost(CLK := Drained);
LeftHit(CLK := Bumper_Left_Hit);
CenterHit(CLK := Bumper_Center_Hit);
RightHit(CLK := Bumper_Right_Hit);
KickbackHit(CLK := Kickback_L_Hit);
Flipper_L_Out := FlipperL_Key OR FlipperL_Panel OR FlipperL_Btn3D OR FlipperL_Top;
Flipper_R_Out := FlipperR_Key OR FlipperR_Panel OR FlipperR_Btn3D OR FlipperR_Top;
(* P5b: a flipper press also starts a game (and unlocks sound). One edge per
   flipper, so a flipper still held from the last game does not mask the other. *)
FlipStartL(CLK := Flipper_L_Out);
FlipStartR(CLK := Flipper_R_Out);

Bumper_Left_Out := LeftHit.Q;
Bumper_Center_Out := CenterHit.Q;
Bumper_Right_Out := RightHit.Q;
Kickback_L_Out := KickbackHit.Q;
(* Restart on each hit. Only the single-scan Out edge plays sound. *)
KickbackTimer(IN := KickbackMsg AND NOT KickbackHit.Q, PT := T#1s);
KickbackMsg := KickbackHit.Q OR (KickbackMsg AND NOT KickbackTimer.Q);
KickbackLamp := KickbackMsg AND ((KickbackTimer.ET < T#120ms)
    OR ((KickbackTimer.ET >= T#240ms) AND (KickbackTimer.ET < T#360ms))
    OR ((KickbackTimer.ET >= T#480ms) AND (KickbackTimer.ET < T#600ms)));
SlingLeftHit(CLK := Sling_L_Hit);
SlingRightHit(CLK := Sling_R_Hit);
Sling_L_Out := SlingLeftHit.Q;
Sling_R_Out := SlingRightHit.Q;
Drain_Out := Lost.Q;
GameStart_Out := (BeginGame.Q OR LaunchRequest.Q OR FlipStartL.Q OR FlipStartR.Q) AND NOT Playing AND NOT Drained;
IF GameStart_Out THEN
    Score := 0;
    Balls := 3;
    Playing := TRUE;
    Serving := TRUE;
END_IF;
IF Playing THEN
    IF LeftHit.Q THEN Score := Score + 100; END_IF;
    IF CenterHit.Q THEN Score := Score + 100; END_IF;
    IF RightHit.Q THEN Score := Score + 100; END_IF;
    IF SlingLeftHit.Q THEN Score := Score + 10; END_IF;
    IF SlingRightHit.Q THEN Score := Score + 10; END_IF;
    IF KickbackHit.Q THEN Score := Score + 500; END_IF;
    IF LeftHit.Q OR CenterHit.Q OR RightHit.Q THEN Flash := 5; END_IF;
    IF Lost.Q THEN
        Balls := Balls - 1;
        Playing := Balls > 0;
        Serving := Playing;
        Fade := ${stars.length};
        Flash := 0;
    END_IF;
END_IF;
(* Accept the starting edge on this scan. A drain clears the draw, but
   the edge detector keeps tracking every source through the return. *)
ManualPull := Playing AND NOT Drained AND Held AND (LaunchRequest.Q OR ManualPull);
(* The automatic serve draws during the last second. An accepted manual pull
   cancels the timeout without interrupting an ongoing draw; a launch input
   still held from before the game started does not, so that ball is served. *)
IF ManualPull THEN Serving := FALSE; END_IF;
AutoLaunch(IN := Serving AND Playing AND NOT Drained, PT := T#3s);
Pulling := ManualPull OR ((AutoLaunch.ET >= T#2s) AND NOT AutoLaunch.Q);
Launch_Out := Playing AND NOT Drained AND NOT Pulling AND (Pull_mm > 0.0);
IF Launch_Out THEN Serving := FALSE; END_IF;
Pull(IN := Pulling, PT := T#1s);
IF Pulling THEN
    (* Give even a one-scan tap some travel. *)
    Pull_mm := MIN(40.0, 1.0 + TIME_TO_REAL(Pull.ET) * 0.04);
ELSE
    Pull_mm := 0.0;
END_IF;

Beat(IN := NOT Beat.Q, PT := T#80ms);
IF Beat.Q THEN
    Phase := (Phase + 1) MOD 24;
    IF Flash > 0 THEN Flash := Flash - 1; END_IF;
    IF Fade > 0 THEN
        Fade := Fade - 6;
        IF Fade < 0 THEN Fade := 0; END_IF;
    END_IF;
END_IF;
Start_Lamp := NOT Playing AND ((Phase MOD 12) < 6);
AllOn := (Flash MOD 2) = 1;
${stars.map((n, i) => n + '_On := AllOn OR (Fade > ' + i + ') OR ((Fade = 0) AND (Flash = 0) AND ((Phase MOD 8) = ' + i % 8 + '));').join('\n')}
END_PROGRAM`;

const panel = {
  version: 1, id: 'pinball', title: 'Digital Twin Pinball', width: 290, density: 'compact', columns: 2,
  readouts: counters.map((label, i) => ({ label, signal: label, decimals: 0, row: 1, col: i + 1 })),
  buttons: [
    { label: 'Start', signal: 'Start_Panel', lamp: { signal: 'Start_Lamp', color: 'green' }, capColor: 'green', row: 2, col: 1 },
    { label: 'Launch', signal: 'Launch_Panel', capColor: 'red', row: 2, col: 2 },
    { label: 'Left', signal: 'FlipperL_Panel', capColor: 'blue', row: 3, col: 1 },
    { label: 'Right', signal: 'FlipperR_Panel', capColor: 'blue', row: 3, col: 2 },
    { label: 'Reset', command: 'sim.reset', capColor: 'white', row: 4, col: 1 },
  ],
  selectors: [],
  keyLegend: { title: 'Keyboard', keys: [
    { key: 'Y / M (Pfeile)', text: 'Flipper' },
    { key: 'Leertaste', text: 'Abschuss' }, { key: 'S', text: 'Start' },
  ] },
  stackLight: [], estops: [],
  status: [
    { kind: 'return', tone: 'neutral', text: 'Returning ball', when: { signal: 'Drained', is: true } },
    { kind: 'kickback', tone: 'action', text: 'Kickback!', when: { signal: 'KickbackMsg', is: true } },
    { kind: 'game', tone: 'ok', text: 'Game on', when: { signal: 'Playing', is: true } },
    { kind: 'ready', tone: 'action', text: 'Press Start, a flipper or Launch to play' },
  ],
};

const steps = [];
const command = (id, args) => steps.push({ id: 'editor.' + id, args });
const add = (path, type, fields) => command('addComponent', { path, type, propsJson: JSON.stringify(fields) });
const v = (x = 0, y = 0, z = 0) => ({ x, y, z });
command('createEmpty', { name: 'Table' });
// Keep the fixed cabinet controls outside the physics subtree.
for (const { name } of colliders) assert.equal(paths.get(name), 'Scene/' + name);
command('reparent', { paths: colliders.map(c => paths.get(c.name)).join(','), newParentPath: region });
// The knob, rod, tip and star ride on the measured stroke. Its button only
// senses the press. The fixed sleeve and bushings stay with the cabinet.
const knob = 'Button_Launch_Cap';
const striker = region + '/Plunger_Stop';
command('reparent', { paths: paths.get(knob), newParentPath: striker });
const movedKnob = name => paths.get(name).replace(paths.get(knob), striker + '/' + knob);
add(region, 'WebMuJoCoRegion', { TimestepS: 0.001, ShowGizmo: false });
// Collect the three axes' generated feedback in a single Table/Signals folder.
add(region, 'InstanceScope', {});
add(region, 'BoxCollider', { center: v(0, 0.95, -0.5), size: v(0.7, 0.6, 1.3) });
const rest = region + '/Rest';
command('createEmpty', { name: 'Rest', parentPath: region });
const [px, py, pz] = json.nodes.find(n => n.name === 'Ball').translation;
command('transform', { path: rest, px, py, pz, rx: model.frame.deckRotationXDeg });
command('createEmpty', { name: 'Controls' });
function declare(names, sigType) {
  for (const name of names) command('addSignal', { parentPath: signals, name, sigType });
}
declare(inputs, 'PLCInputBool');
declare(outputs, 'PLCOutputBool');
declare(counters, 'PLCOutputInt');
declare(['Pull_mm'], 'PLCOutputFloat');

// Only a kinematic drive can follow a position signal. The virtual master
// supplies the setpoint through Drive_Gear while MuJoCo owns the actual pose.
const target = region + '/PullTarget';
command('createEmpty', { name: 'PullTarget', parentPath: region });
add(target, 'Drive', { Direction: 'Virtual' });
add(target, 'Drive_FollowPosition', { Position: ref('Pull_mm') });

// Linear gains relative to the quietest recording (bumper, -35.2 LUFS).
// Import through the project so the saved event owns the original MP3 bytes.
const sounds = [];
function sound(path, signal, file, Volume, MinInterval = 0.05) {
  const audioPath = 'sounds-src/' + file;
  add(path, 'WebSoundEvent', { Signal: ref(signal), Edge: 'Rising', Volume, MinInterval });
  command('importSoundClip', { path, audioPath });
  sounds.push({ path, signal, audioPath });
}

// The writer reads shape vectors in glTF axes, half lengths in mm and local Z as cylinder axis.
// The two tapered rubber hulls become one capsule each with their original axial endpoints.
function primitive(c) {
  let Kind = c.kind;
  let Center = v(...c.glbLocalCenterMm);
  let Rotation = v();
  let Size;
  if (Kind === 'mesh') {
    const xs = model.meshes[c.mesh].verticesMm.map(p => p[0]);
    const radius = c.dimensionsMm[1] / 2 - 3;
    Center.x += (Math.max(...xs) + Math.min(...xs)) / 2;
    Kind = 'capsule';
    Rotation = v(0, 90);
    Size = v(radius, c.dimensionsMm[0] / 2 - radius);
  } else {
    const [a, b, d] = c.mjcfSizeMm;
    if (Kind === 'cylinder') Rotation = v(-90);
    Size = Kind === 'box' ? v(a, d, b) : v(a, b);
  }
  return { Kind, Center, Size, Rotation };
}

// The playfield frame is centred at deck Y=520, Z=0, with local -Z uphill.
// Extend the collision floor under the cabinet trim. Close the front with a
// damped trough end wall and side cheeks inside the ends of the apron rails.
const glass = colliders.find(c => c.name === 'Glass');
const halfGap = (glass.centerMm[2] - glass.mjcfSizeMm[2]) / 2;
function collisionShapes(c) {
  const shape = primitive(c);
  if (c.name === 'Playfield') {
    const box = (x, y, z, hx, hy, hz) => ({
      Kind: 'box', Size: v(hx, hz, hy), Center: v(x, z, c.centerMm[1] - y), Rotation: v(),
    });
    // End the deck at Y=38 and drop 8 mm into the collector. Keep the
    // centre above Z=0. The sloping backstop sends airborne shots down.
    shape.Size = v(267, 10, 505.5);
    shape.Center = v(0, -10, -23.5);
    const stop = colliders.find(part => part.name === 'Plunger_Stop');
    const hood = box(0, 8.5, 45, 50, 11, 50);
    hood.Rotation.x = -30;
    return [
      shape, box(0, 20, -18, 267, 30, 10), box(0, -10, 35, 267, 11, 50), hood,
      // Keep the original stop face as a stationary seat during the draw.
      box(stop.centerMm[0], stop.centerMm[1], halfGap, stop.mjcfSizeMm[0], stop.mjcfSizeMm[1], halfGap),
      ...[-1, 1].map(side => box(side * drain.absoluteXLessThanMm, 13, 35, 7, 17, 50)),
    ];
  }
  // A kicked ball can land on a short post or get behind the sling. Keep
  // the same footprint and span the deck-to-glass gap, including the stop.
  if (/^(Bumper_|Sling|Rail_|(Left|Right)_(Guide|Return)|Plunger_Stop$)/.test(c.name)) {
    shape.Center.y += halfGap - c.centerMm[2];
    shape.Size.y = halfGap;
  }
  // A small clearance keeps the resting striker off the ball.
  if (c.name === 'Plunger_Stop') shape.Center.z += 0.1;
  // Bridge the triangular dead pocket between each lower guide and the
  // outside of the flipper heel. The inward face descends toward the bat.
  if (c.name === 'Left_Guide3' || c.name === 'Right_Guide3') {
    const side = Math.sign(c.centerMm[0]);
    const dx = 46, dy = 26;
    return [
      shape,
      { Kind: 'box', Center: v(side * 10, shape.Center.y, -36),
        Size: v(Math.hypot(dx, dy) / 2, halfGap, 15),
        Rotation: v(0, side * Math.atan2(dy, dx) * 180 / Math.PI) },
    ];
  }
  // Thicken outward, retaining the underside at 82.5 mm.
  if (c.name === 'Glass') {
    shape.Center.y += 5;
    shape.Size.y += 5;
  }
  return [shape];
}

function mass(path, MassOverrideKg, ComOverrideLocalMm, inertia) {
  add(path, 'MechanismBody', { MassOverrideKg, ComOverrideLocalMm, InertiaOverrideLocalKgMm2: [...inertia, 0, 0, 0] });
}

function flipper(path, reverse, stroke, out) {
  add(path, 'Drive', {
    Direction: 'RotationY', ReverseDirection: reverse, UseAcceleration: false,
    UseLimits: true, LowerLimit: 0, UpperLimit: stroke,
  });
  add(path, 'DynamicAxis', {
    Kp: 90, Kv: 0.32, Armature: 0.0005, ForceRangeMin: -12, ForceRangeMax: 12,
  });
  add(path, 'Drive_Cylinder', {
    Mode: 'SingleActingPositive', OneBitCylinder: true, Out: ref(out),
    MinPos: 0, MaxPos: stroke, TimeOut: 0.032, TimeIn: 0.075,
  });
}

function solid(path, Shapes, profile = {}) {
  add(path, 'CollisionShapeSet', { Shapes, ReplacesMesh: true });
  add(path, 'ContactProfile', {
    Profile: 'Custom', Priority: 0, CondDim: 'Sliding',
    FrictionSlide: 0.06, FrictionSpin: 0.001, FrictionRoll: 0.0001,
    SolrefTimeConst: 0.003, SolrefDampRatio: 0.36,
    ...profile,
  });
}

for (const c of colliders) {
  const path = region + '/' + c.name;
  const deck = c.name === 'Playfield';
  solid(path, collisionShapes(c), deck ? { Priority: 2, FrictionSlide: 0.20, SolrefDampRatio: 1 } : {});
  if (c.name === 'Ball') {
    const I = 0.4 * 0.08 * c.mjcfSizeMm[0] ** 2;
    mass(path, 0.08, v(), [I, I, I]);
    add(path, 'FreeBody', { MassKg: 0.08, CondDim: 'Sliding', FrictionSlide: 0.06 });
  }
  if (c.kind === 'mesh') {
    mass(path, c.massKg, v(-50, -1), [30, 490, 470]);
    const out = 'Flipper_' + c.name[8] + '_Out';
    flipper(path, c.hingeAxis[2] > 0, c.strokeDeg, out);
    sound(path, out, 'flipper-a.mp3', 0.18);
  }
  if (c.name === 'Plunger_Stop') {
    // Impart momentum through real contact. The launch lane points along local -Z.
    mass(path, 0.12, v(), [10.4, 18.56, 23.84]);
    // Positive local Z pulls downhill. Allow forward travel through neutral
    // so the underdamped spring can strike the ball on its return.
    add(path, 'Drive', { Direction: 'LinearZ', UseLimits: true, LowerLimit: -12, UpperLimit: 40 });
    add(path, 'DynamicAxis', {
      SetpointSource: 'signal', Kp: 7000, Kv: 10, Armature: 0, ForceRangeMin: -280, ForceRangeMax: 280,
    });
    add(path, 'Drive_Gear', {
      MasterDrive: { type: 'ComponentReference', path: target, componentType: 'Drive', componentIndex: 0 },
      GearFactor: 1,
    });
    sound(path, 'Launch_Out', 'launch-a.mp3', 0.45, 0.08);
  }
  if (bumpers.includes(c.name)) {
    add(path, 'Kicker', { KickSpeed: 4000, HitSignal: ref(c.name + '_Hit') });
    sound(path, c.name + '_Out', 'bumper-a.mp3', 1);
  }
  // The other two edges (_Outer and _Base) and all three posts stay passive.
  if (slings.includes(c.name)) {
    add(path, 'Kicker', { Direction: 'Normal', KickSpeed: 2500, HitSignal: ref(c.name + '_Hit') });
    sound(path, c.name + '_Out', 'sling-a.mp3', 0.39);
  }
  if (deck) {
    // Extend beyond the drain to catch fast crossings between 60 Hz feedback reads.
    add(path, 'ResetZone', {
      ZoneSize: v(2 * drain.absoluteXLessThanMm, 180, 160),
      ZoneCenter: v(0, 0, c.centerMm[1] - drain.belowYmm + 90),
      DelayMs: 1000, DrainedSignal: ref('Drained'),
      ResetTarget: { type: 'ComponentReference', path: rest, componentType: 'UnityEngine.Transform', componentIndex: 0 },
    });
    // At the trough entrance in the playfield's local frame (-Z uphill).
    const drainPath = path + '/Drain';
    command('createEmpty', { name: 'Drain', parentPath: path });
    command('transform', { path: drainPath, pz: (c.centerMm[1] - drain.belowYmm) / 1000 });
    sound(drainPath, 'Drain_Out', 'drain-a.mp3', 0.38, 0.5);
  }
}

// The plate spans the extended lane just uphill of the apron. The
// collision face reaches the glass, like the rail on either side.
const lane = colliders.find(c => c.name === 'Left_Return0');
const wall = colliders.find(c => c.name === 'Cabinet_SideLeft');
const outer = wall.centerMm[0] + wall.mjcfSizeMm[0];
const inner = lane.centerMm[0] - lane.mjcfSizeMm[1];
const depth = 19, clearance = 2;
const apron = colliders.find(c => c.name === 'Rail_Apron_L');
const y = apron.startMm[1] + apron.mjcfSizeMm[1] + clearance + depth / 2;
const tilt = model.frame.deckRotationXDeg * Math.PI / 180;
const plate = region + '/Kickback_L';
command('createPrimitive', { parentPath: region, name: 'Kickback_L', shape: 'Plate', pivot: 'BottomCenter',
  length: inner - outer, width: depth, height: lane.dimensionsMm[2], material: '#ffb020',
  position: [(outer + inner) / 2, model.frame.deckOriginBlenderMm[2] + y * Math.sin(tilt), -y * Math.cos(tilt)],
  rotation: [model.frame.deckRotationXDeg, 0, 0] });
// Keep sling friction but damp the plate contact so the solver doesn't
// add a hard second rebound after an unusually fast downhill impact.
solid(plate, [{ Kind: 'box', Center: v(0, halfGap), Size: v((inner - outer) / 2, halfGap, depth / 2), Rotation: v() }],
  { Priority: 1, SolrefTimeConst: 0.002, SolrefDampRatio: 1.25 });
// Aim slightly toward the cabinet so the rebound carries the ball inward
// past the guide. Deck +Y is local -Z. Unity directions mirror glTF X.
const bias = 10.25 * Math.PI / 180;
const axis = v(Math.sin(bias), 0, -Math.cos(bias));
add(plate, 'Kicker', { Direction: 'Axis', Axis: axis, KickSpeed: 2250, HitSignal: ref('Kickback_L_Hit') });
add(plate, 'Lamp', { SignalLampOn: ref('KickbackLamp'), Intensity: 3 });
sound(plate, 'Kickback_L_Out', 'kickback-a.mp3', 0.23);
sound(paths.get('Backbox'), 'GameStart_Out', 'jingle-xmas-c.mp3', 0.12, 0.5);

for (const [action, Keys] of Object.entries(keys)) {
  add(ref(action + '_Key'), 'KeyBinding', { Keys, Signal: ref(action + '_Key') });
}
// Each physical control owns a separate input. The button command creates
// the base on the cap. Only the push buttons need travel in legacy metres.
// The plunger already moves with the striking body.
// Local -Z points into the cabinet on both sides.
for (const [label, activeOffset] of [['Launch', 0], ['FlipperL', -0.003], ['FlipperR', -0.003]]) {
  const cap = label === 'Launch' ? movedKnob(knob) : paths.get('Button_' + label + '_Cap');
  assert(cap);
  add(cap, 'SceneButtonMoveable', { axis: v(0, 0, 1), hoverOffset: 0, activeOffset });
  add(cap, 'PushButton3D', { label, toggle: false, timer: 0.15, stateSignal: ref(label + '_Btn3D') });
}
// P5b: the cap presses its Blender travel along local -Z (the deck normal)
// and lifts 1 mm under a hovering mouse; a held cap lights. The PushButton3D
// sits on the fixed corner trim, so a tap anywhere on the trim presses the
// button (tap area larger than the cap); the cap carries base and moveable.
for (const [action, label] of Object.entries(top)) {
  const housing = paths.get('Play_' + action);
  const cap = paths.get('Play_' + action + '_Cap');
  assert(housing && cap === housing + '/Play_' + action + '_Cap', 'Play button ' + action);
  const { travelMm } = json.nodes.find(n => n.name === 'Play_' + action + '_Cap').extras;
  add(cap, 'SceneButtonMoveable', { axis: v(0, 0, 1), hoverOffset: 0.001, activeOffset: -travelMm / 1000 });
  add(cap, 'SceneButtonBase', {
    moveable: { type: 'ComponentReference', path: cap, componentType: 'realvirtual.SceneButtonMoveable' },
  });
  add(housing, 'PushButton3D', { label, toggle: false, timer: 0.15, stateSignal: ref(action + '_Top') });
}
for (const name of stars) {
  const path = movedKnob(name);
  const moved = colliders.some(c => path.startsWith(paths.get(c.name) + '/'));
  add(moved ? region + path.slice('Scene'.length) : path, 'Lamp', { SignalLampOn: ref(name + '_On'), Intensity: 3 });
}
command('createEmpty', { name: 'Pinball' });
add('Scene/Pinball', 'WebOperatorPanel', {
  Config: JSON.stringify(panel), Dock: 'top-right', Placement: 'Window', ShowOn: 'Desktop',
});
add('Scene/Pinball', 'PLCProgram', { Active: true, Name: 'Pinball', Code: program });

steps.push({ id: 'sceneSettings.patch', args: { fields: { ViewerUi: 'DesktopOnly', StartSound: 'On' } } });
steps.push({ id: 'sceneSettings.patch', args: { fields: {
  StartEnabled: true, StartMode: 'hmi', StartSimState: 'play', StartUseCamera: true,
  // P5b: centred on the cabinet and wide enough that both rails and the
  // lockdown bar stay in frame at 390 x 844 (every tap area >= 44 px).
  StartCameraPosition: v(0, 1900, 330), StartCameraTarget: v(0, 950, -320),
  StartCameraProjection: 'perspective', StartCameraFov: 72,
} } });

function register(path, bytes, name) {
  let row = project.documents.find(d => d.path === path);
  const now = new Date().toISOString();
  if (!row) {
    row = { path, id: stableDocumentId(path), name, createdAt: now };
    project.documents.push(row);
  }
  assert.equal(row.id, stableDocumentId(path));
  const sha256 = hash(bytes);
  if (check) {
    assert.equal(row.sha256, sha256);
    assert.equal(row.sizeBytes, bytes.length);
  } else if (row.sha256 !== sha256 || row.sizeBytes !== bytes.length) {
    Object.assign(row, { sha256, sizeBytes: bytes.length, mtimeMs: Math.trunc(statSync(join(dir, path)).mtimeMs), modifiedAt: now });
  }
  return row;
}

// Preserve unrelated rows and fields, and don't overwrite edits made during the browser run.
let snapshot = manifest;
function saveManifest() {
  assert(read('project.json').equals(snapshot), 'Project changed during generation');
  project.modifiedAt = new Date().toISOString();
  snapshot = Buffer.from(JSON.stringify(project, null, 2) + '\n');
  writeFileSync(join(dir, 'project.json'), snapshot);
}

function generate(source, temp) {
  const cmds = join(temp, 'commands.json');
  const result = join(temp, 'result.json');
  const out = join(temp, output);
  writeFileSync(cmds, JSON.stringify(steps));
  const args = [join(privateRoot, 'scripts/glb-command-run.mjs'), 'apply',
    '--project', 'Physics', '--doc', source.id, '--glb', join(dir, input),
    '--commands', cmds, '--macro', 'Build Pinball', '--result', result, '--out', out];
  if (process.env.RV_PINBALL_URL) args.push('--url', process.env.RV_PINBALL_URL);
  console.log('Running ' + steps.length + ' registry commands on ' + source.path);
  const run = spawnSync(process.execPath, args, {
    env: { ...process.env, RV_AUDIENCE: 'dev' }, encoding: 'utf8', windowsHide: true,
  });
  if (run.error) throw run.error;
  const report = existsSync(result) && JSON.parse(readFileSync(result));
  if (run.status || !report.ok || !report.outWritten || report.results.length !== steps.length) {
    const i = report?.results?.findIndex(r => !r.ok);
    throw new Error(JSON.stringify({ step: steps[i], result: report?.results?.[i], error: report?.error,
      log: run.stderr || run.stdout.slice(-1000) }));
  }
  if (report.pageErrors.length) console.warn('Editor console:', report.pageErrors);
  const glb = readFileSync(out);
  const { json: doc } = readGlb(glb);
  assertNoSchemaValueViolations(doc, output);
  const props = doc.nodes.map(n => n.extras?.realvirtual);
  assert.equal(props.filter(p => p?.WebVisibility).length, 0);
  assert.equal(props.filter(p => p?.PLCInputBool).length, 26);
  assert.equal(props.filter(p => Object.keys(p).some(k => /^PLC(Input|Output)/.test(k))).length, 103);
  assert.equal(props.filter(p => p?.CollisionShapeSet).length, colliders.length + 1);
  assert.equal(props.filter(p => p?.Kicker).length, kickers.length);
  assert.equal(props.filter(p => p?.ResetZone).length, 1);
  assert.equal(props.filter(p => p?.Lamp).length, stars.length + 1);
  assert.equal(sounds.length, 11);
  assert.equal(props.filter(p => p?.WebSoundEvent).length, sounds.length);
  for (const { path, signal, audioPath } of sounds) {
    const event = doc.nodes.find(n => n.name === path.split('/').at(-1)).extras.realvirtual.WebSoundEvent;
    const target = doc.nodes.find(n => n.name === signal).extras.realvirtual;
    assert(target.PLCOutputBool);
    assert.equal(event.Signal.address, '#' + target.NodeId);
    assert.equal(event.Edge, 'Rising');
    assert.equal(event.Sound, 'Custom');
    assert(event.Clip === 'data:audio/mpeg;base64,' + read(audioPath).toString('base64'), audioPath);
  }
  assert.equal(props.find(p => p?.PLCProgram)?.PLCProgram.Code, program);
  const settings = doc.scenes[0].extras.realvirtual.SceneSettings;
  assert.equal(settings.ViewerUi, 'DesktopOnly');
  assert.equal(settings.StartSound, 'On');
  assert.equal(settings.StartEnabled, true);
  const panels = props.map(p => p?.WebOperatorPanel).filter(Boolean);
  // P5: the floating touch panels are gone; the desktop station stays.
  assert.equal(panels.length, 1);
  const station = panels[0];
  assert.equal(station.ShowOn, 'Desktop');
  assert.equal(station.Placement, 'Window');
  const desktop = JSON.parse(station.Config);
  assert.equal(desktop.selectors.length, 0);
  assert.deepEqual(desktop, panel);
  assert(!doc.nodes.some(n => /_Touch$|^(FlipperL|FlipperR|Launch)Panel$/.test(n.name)));
  assert(!doc.nodes.some(n => /^(Control_Deck|Deck_)|_Deck$|^(Button_Start|Start_Button|Start_Text|Start_Btn3D)|^Play_(Start|Launch)/.test(n.name)));
  assert.deepEqual(doc.nodes.filter(n => /^Play_[A-Za-z]+$/.test(n.name)).map(n => n.name).sort(), ['Play_FlipperL', 'Play_FlipperR']);
  // Both housings are scene roots with exactly their own four Blender children,
  // so neither can end up under the other and bind the opposite cap.
  for (const action of Object.keys(top)) {
    const index = doc.nodes.findIndex(n => n.name === 'Play_' + action);
    assert(doc.scenes[0].nodes.includes(index), 'Play_' + action + ' is a scene root');
    assert.deepEqual(doc.nodes[index].children.map(i => doc.nodes[i].name).sort(),
      ['_Bezel', '_Cap', '_Ring', '_Trim'].map(suffix => 'Play_' + action + suffix));
  }
  for (const action of Object.keys(top)) {
    const node = doc.nodes.find(n => n.name === 'Play_' + action + '_Cap');
    const cap = node.extras.realvirtual;
    const housing = doc.nodes.find(n => n.name === 'Play_' + action);
    const button = housing.extras.realvirtual;
    const signal = doc.nodes.find(n => n.name === action + '_Top').extras.realvirtual;
    assert(signal.PLCInputBool);
    // The wrapper on the housing makes the whole corner trim the tap area.
    assert.equal(button.PushButton3D.stateSignal.address, '#' + signal.NodeId);
    assert.equal(button.PushButton3D.toggle, false);
    assert(!button.SceneButtonBase && !button.SceneButtonMoveable && !cap.PushButton3D);
    assert.equal(cap.SceneButtonBase.moveable.address, '#' + cap.NodeId);
    assert.equal(cap.SceneButtonMoveable.activeOffset, -node.extras.travelMm / 1000);
    assert(!button.PushButton3D.lightSignal);
    // The cap is a direct child of its fixed housing, which no physics body moves.
    assert(housing.children.includes(doc.nodes.indexOf(node)));
    assert(!housing.extras?.realvirtual?.CollisionShapeSet);
  }
  for (const [action, codes] of Object.entries(keys)) {
    const key = doc.nodes.find(n => n.name === action + '_Key').extras.realvirtual;
    assert.deepEqual(key.KeyBinding.Keys, codes);
    assert.equal(key.KeyBinding.Signal.address, '#' + key.NodeId);
    if (!cabinet.includes(action)) continue;
    const cap = doc.nodes.find(n => n.name === 'Button_' + action + '_Cap').extras.realvirtual;
    const id = name => '#' + doc.nodes.find(n => n.name === name).extras.realvirtual.NodeId;
    assert.equal(cap.PushButton3D.stateSignal.address, id(action + '_Btn3D'));
    assert.equal(cap.PushButton3D.toggle, false);
    assert(!cap.PushButton3D.lightSignal);
    assert.equal(cap.SceneButtonBase.moveable.address, '#' + cap.NodeId);
    assert(cap.SceneButtonMoveable);
  }
  const component = name => doc.nodes.find(n => n.name === name).extras.realvirtual;
  const children = name => doc.nodes.find(n => n.name === name).children.map(i => doc.nodes[i].name);
  assert(children('Table').includes('Kickback_L'));
  assert.deepEqual(children('Kickback_L'), ['_Shape']);
  assert.deepEqual(children('_Shape'), ['ShapeMesh']);
  const kickback = component('Kickback_L');
  assert.equal(kickback.Primitive.Shape, 'Plate');
  assert.equal(kickback.Kicker.Direction, 'Axis');
  assert.deepEqual(kickback.Kicker.Axis, axis);
  assert(component('Kickback_L_Hit').PLCInputBool);
  assert.equal(kickback.Kicker.HitSignal.address, '#' + component('Kickback_L_Hit').NodeId);
  assert.equal(kickback.Lamp.SignalLampOn.address, '#' + component('KickbackLamp').NodeId);
  assert(component('KickbackMsg').PLCOutputBool && component('KickbackLamp').PLCOutputBool);
  assert.equal(kickers.length, 6);
  for (const name of slings) {
    const { Kicker } = component(name);
    assert.equal(Kicker.Direction, 'Normal');
    assert(component(name + '_Hit').PLCInputBool);
    assert.equal(Kicker.HitSignal.address, '#' + component(name + '_Hit').NodeId);
    assert(!component(name + '_Outer').Kicker && !component(name + '_Base').Kicker);
  }
  const stop = component('Plunger_Stop');
  assert(!stop.Drive_Cylinder && stop.DynamicAxis && component('Pull_mm').PLCOutputFloat);
  assert.equal(stop.Drive_Gear.MasterDrive.address, '#' + component('PullTarget').NodeId);
  assert.equal(component('PullTarget').Drive_FollowPosition.Position.address, '#' + component('Pull_mm').NodeId);
  assert.equal(component(knob).SceneButtonMoveable.activeOffset, 0);
  assert(doc.nodes.find(n => n.name === 'Plunger_Stop').children.some(i => doc.nodes[i].name === knob));
  assert.equal(doc.images.length, json.images.length);
  const ids = new Set(props.map(p => '#' + p.NodeId));
  assert.equal(ids.size, props.length);
  function verify(value) {
    if (!value || typeof value !== 'object') return;
    if (value.type === 'ComponentReference') assert(ids.has(value.address), JSON.stringify(value));
    else Object.values(value).forEach(verify);
  }
  props.forEach(verify);
  const root = doc.scenes[0].extras.realvirtual;
  assert(!root.Showcase, 'The editor run wrote a Showcase');
  root.Showcase = structuredClone(showcase);
  return writeGlb(doc, readGlb(glb).rest);
}

// The editor assigns fresh ids to newly created nodes and timestamps to macro lines.
// Compare the full graph by node index, including reference destinations, plus the BIN hash.
function fingerprint(bytes) {
  const { json: doc, rest } = readGlb(bytes);
  const macro = doc.scenes[0].extras.realvirtual.Macros.find(m => m.name === 'Build Pinball');
  const ids = new Map(doc.nodes.map((n, i) => [n.extras.realvirtual.NodeId, i]));
  const normalized = JSON.stringify(doc, function (key, value) {
    if (key === 'at' && this.kind === 'command') return undefined;
    if (this === macro.document && key === 'id') return undefined;
    // The button authoring command records fresh signal ids inside a JSON
    // string. Visit its fields too, so both reference destinations still count.
    if (key === 'propsJson' && this.type === 'PushButton3D' && typeof value === 'string') return JSON.parse(value);
    if (key === 'NodeId' && ids.has(value)) return ids.get(value);
    if (key === 'address' && ids.has(value.slice(1))) return '#' + ids.get(value.slice(1));
    return value;
  });
  return hash(normalized + hash(rest));
}

// The editor creates fresh IDs for new nodes on each command replay. Reuse
// the previous IDs only for the same hierarchy plus the reviewed table additions.
// Match unique authored names after checking every parent/child relationship.
// Check every address, including those embedded in macro arguments, against
// the generated graph after remapping.
function retainNodeIds(generated, previous) {
  const { json: doc, rest } = readGlb(generated);
  const old = readGlb(previous).json;
  const additions = new Set(['Left_Return3', 'KickbackLamp', 'KickbackMsg',
    ...slings.flatMap(name => [name + '_Hit', name + '_Out']),
    ...Object.keys(top).map(action => action + '_Top')]);
  // P5 replaced the floating touch panels by a control deck; P5b replaces the
  // deck (Control_Deck*, Deck_*, *_Deck) by the flipper buttons in the rails
  // (Play_*) and drops the front Start button with its Start_Btn3D input.
  const removals = new Set([...['FlipperL', 'FlipperR', 'Launch'].flatMap(a => [a + '_Touch', a + 'Panel']),
    ...Object.keys(keys).map(action => action + '_Deck'), 'Start_Btn3D']);
  const removed = n => removals.has(n.name) || /^(Control_Deck|Deck_|Button_Start|Start_Button\d|Start_Text)/.test(n.name);
  const prior = new Map(old.nodes.map(n => [n.name, n.extras.realvirtual.NodeId]));
  assert.equal(prior.size, old.nodes.length);
  assert.equal(new Set(doc.nodes.map(n => n.name)).size, doc.nodes.length);
  const added = n => !prior.has(n.name) && (additions.has(n.name) || /^Play_/.test(n.name));
  const skip = n => added(n) || removed(n);
  const hierarchy = model => model.nodes.filter(n => !skip(n)).map(n =>
    [n.name, (n.children ?? []).map(i => model.nodes[i]).filter(c => !skip(c)).map(c => c.name)]);
  assert.deepEqual(hierarchy(doc), hierarchy(old), 'Review identity before replacing a changed table hierarchy');
  // Scene-root membership counts too: a retained node may not move under a new one.
  const roots = model => model.scenes[0].nodes.map(i => model.nodes[i]).filter(n => !skip(n)).map(n => n.name);
  assert.deepEqual(roots(doc), roots(old), 'Review identity before moving retained scene roots');
  const ids = new Map(doc.nodes.map(n => [n.extras.realvirtual.NodeId, prior.get(n.name) ?? n.extras.realvirtual.NodeId]));
  assert.equal(ids.size, doc.nodes.length);
  assert.equal(new Set(ids.values()).size, ids.size);
  const remapped = JSON.stringify(doc, function remap(key, value) {
    if (key === 'NodeId' && ids.has(value)) return ids.get(value);
    if (key === 'address' && ids.has(value.slice(1))) return '#' + ids.get(value.slice(1));
    if (key === 'propsJson' && this.type === 'PushButton3D') {
      return JSON.stringify(JSON.parse(value, remap));
    }
    return value;
  });
  const result = writeGlb(JSON.parse(remapped), rest);
  assert.equal(fingerprint(result), fingerprint(generated), 'Reference changed during replay');
  return result;
}

const check = process.argv.includes('--check');
const source = register(input, table, 'PinballTable');
if (!check) saveManifest();
const temp = mkdtempSync(join(tmpdir(), 'rv-pinball-'));
try {
  const generated = generate(source, temp);
  const bytes = check ? read(output)
    : existsSync(join(dir, output)) ? retainNodeIds(generated, read(output)) : generated;
  if (check) {
    assert.equal(fingerprint(generated), fingerprint(bytes), 'Generated document differs');
  } else {
    assert(read(input).equals(table), 'Source changed during generation');
    assert(read('project.json').equals(snapshot), 'Project changed during generation');
    writeFileSync(join(dir, output), bytes);
  }
  const row = register(output, bytes, 'Pinball');
  if (check) {
    assert.equal(project.settings.defaultModel, output);
    assert.deepEqual(row.showcase, showcase);
  } else {
    project.settings.defaultModel = output;
    row.showcase = structuredClone(showcase);
    saveManifest();
  }
  console.log(check ? 'Verified' : 'Built', row.id, row.sizeBytes, row.sha256);
} finally {
  rmSync(temp, { recursive: true, force: true });
}
