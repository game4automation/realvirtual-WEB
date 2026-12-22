// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * Tutorial recorder (plan-2004/2031) — `rv-tutorial/1`, including commands and bound targets.
 *
 * The storyboard IS the property surface of this tool (§ 2.4, the named exception to the
 * component/property principle): its editor is this validator plus an error message naming the
 * step id.
 *
 * Two rules that are not decoration:
 *  - EVERY optional duration is NORMALISED here, never left `undefined`. `framesOf(undefined, fps)`
 *    is NaN, and for `waitFor.timeoutMs` that NaN would reach `frameBudget()` BEFORE the run.
 *  - `voice` and `say` belong to plan-676 (voice and final cut). They are TOLERATED and ignored —
 *    a non-empty `say` never triggers a refusal — so a storyboard written for plan-676 is already
 *    recordable today.
 */

import { z } from 'zod';

export const SCHEMA_ID = 'rv-tutorial/1';

/** Step ids must be filename-safe: they end up in `stills-*.jpg` names. */
/** plan-2240: Gate C policy of a step. */
export const MOTION_POLICIES = /** @type {const} */ (['require', 'warn', 'off']);

const STEP_ID = z.string().regex(/^[a-z0-9-]+$/, 'step id must match [a-z0-9-]+ (it becomes part of a file name)');

/**
 * plan-2240: a selector target may carry an `offset` in CSS pixels from the element's centre (a
 * window grip, a point beside a label). Visibility and covering are checked AT the offset point.
 */
const offset = z.object({ dx: z.number(), dy: z.number() }).strict();

const target = z.union([
  z.object({ selector: z.string().min(1), offset: offset.optional() }).strict(),
  z.object({ x: z.number(), y: z.number() }).strict(),
  z.object({ command: z.string(), buttonKey: z.string().optional() }).strict(),
  z.object({ node: z.string(), anchor: z.enum(['center', 'top']).default('center') }).strict(),
  z.object({ recordingTarget: z.string(), key: z.string() }).strict(),
]);

const pointerAction = z.object({
  type: z.enum(['click', 'doubleClick', 'hover']),
  target,
  button: z.enum(['left', 'right']).default('left'),
});

const dragAction = z.object({
  type: z.literal('drag'),
  from: target,
  to: target,
  button: z.enum(['left', 'right', 'middle']).default('left'),
  // DECLARED SCHEMA DEFAULT, not a measurement. The plan lists `durationMs` among the duration
  // fields that go through `framesOf` but declares no default for it, and an optional field left
  // `undefined` would make `framesOf(undefined, fps)` NaN — in `frameBudget()`, i.e. BEFORE the
  // run. 1000 ms is this schema's choice for a hand-drawn drag; override it per action.
  durationMs: z.number().positive().default(1000),
});

const wheelAction = z.object({
  type: z.literal('wheel'),
  at: target,
  deltaY: z.number(),
  steps: z.number().int().positive().default(1),
});

const pressAction = z.object({
  type: z.literal('press'),
  key: z.string().min(1),
});

/**
 * `setFiles` — hands files to a hidden `<input type="file">` (Playwright `setInputFiles`), the
 * picked-file state an OS file dialog would leave behind. Headless Chrome shows no dialog, so the
 * storyboard points at the visible "Choose files…" button (hover) and this action fills the input;
 * the cut shows the dialog as an insert. No pointer movement, one frame.
 *
 * `trigger` instead of `selector`: for a button that creates its OWN detached file input (the PLC
 * editor's Import) there is no input to point at — the action clicks the trigger and fills the
 * file chooser it opens (Playwright `filechooser`). Exactly one of the two.
 */
const setFilesAction = z.object({
  type: z.literal('setFiles'),
  selector: z.string().min(1).optional(),
  trigger: z.string().min(1).optional(),
  files: z.array(z.string().min(1)).min(1),
}).refine((a) => (a.selector === undefined) !== (a.trigger === undefined), {
  message: 'setFiles needs either a selector (the file input) or a trigger (a button opening a file chooser)',
});

const typeAction = z.object({
  type: z.literal('type'),
  target,
  text: z.string(),
  // DECLARED SCHEMA DEFAULT, not a measurement — same reason as `drag.durationMs`: the field is a
  // duration that goes through `framesOf`, and the budget term of a `type` action is
  // `framesOf(text.length * delayMs / 1000, fps)`, which an `undefined` would turn into NaN
  // before the run. 60 ms per character is this schema's choice for visible typing.
  delayMs: z.number().positive().default(60),
});

/**
 * `waitFor` needs a selector OR `scene: true` — a `waitFor` with neither has no condition and
 * would silently wait out its timeout.
 *
 * `timeoutMs` default 60000 (H8): it enters `frameBudget()` and therefore must never be undefined.
 */
const waitForAction = z.object({
  type: z.literal('waitFor'),
  selector: z.string().min(1).optional(),
  scene: z.literal(true).optional(),
  state: z.enum(['visible', 'attached', 'hidden']).default('visible'),
  doc: z.string().min(1).optional(),
  timeoutMs: z.number().positive().default(60000),
}).refine((a) => a.selector !== undefined || a.scene === true, {
  message: "waitFor needs either a 'selector' or 'scene: true'",
});

const waitAction = z.object({
  type: z.literal('wait'),
  ms: z.number().nonnegative(),
});

const vector3 = z.tuple([z.number(), z.number(), z.number()]);

/**
 * `camera` — a scripted camera flight, frame-accurate (R1: it replaced the wheel zoom in the
 * pilot).
 *
 * `durationSec` default 0.6 — the SAME default as the viewer API
 * (`animateCameraTo(position, target, duration = 0.6, …)`, rv-viewer.ts:7686), so schema and page
 * cannot drift apart. Without it `framesOf(camera.durationSec, fps)` would be NaN.
 */
const nodePaths = z.union([z.string().min(1), z.array(z.string().min(1)).min(1)])
  .transform((v) => (Array.isArray(v) ? v : [v]));

/**
 * `camera` has TWO forms (exactly one):
 *  - coordinates: `position` + `target` (world metres, three.js axes) - the original form;
 *  - object framing: `focus` - a node path, a glob (`*` in a segment, `**` across) or a list of them.
 *    The camera looks AT the union bounds of those nodes from `distance` metres (default: just fits
 *    the subject, divided by `fill`) in the direction `azimuth` / `elevation` degrees (az 0 = camera
 *    on the +Z side, 90 = +X side; either one omitted keeps the current view direction). A subject
 *    that does not exist or has no bounds aborts the take instead of flying to empty space.
 */
const cameraAction = z.object({
  type: z.literal('camera'),
  position: vector3.optional(),
  target: vector3.optional(),
  focus: nodePaths.optional(),
  distance: z.number().positive().optional(),
  azimuth: z.number().optional(),
  elevation: z.number().optional(),
  fill: z.number().positive().default(1),
  durationSec: z.number().positive().default(0.6),
}).superRefine((a, ctx) => {
  const coords = a.position !== undefined || a.target !== undefined;
  if (a.focus !== undefined && coords) {
    ctx.addIssue({ code: 'custom', message: "camera takes either 'focus' or 'position' + 'target', not both" });
  } else if (a.focus === undefined && (a.position === undefined || a.target === undefined)) {
    ctx.addIssue({ code: 'custom', message: "camera needs 'position' + 'target' or a 'focus' node path" });
  }
  if (a.focus === undefined && (a.distance !== undefined || a.azimuth !== undefined || a.elevation !== undefined)) {
    ctx.addIssue({ code: 'custom', message: "'distance', 'azimuth' and 'elevation' belong to the 'focus' form" });
  }
});

/**
 * `expectVisible` - content check (Thomas 2026-11-14). The nodes must lie in the current camera view
 * and together cover at least `minScreenFraction` of the screen (default 5 %), else the take aborts.
 * `require: 'any'` accepts one visible node of a list. Zero frames; place it AFTER the camera action.
 */
const expectVisibleAction = z.object({
  type: z.literal('expectVisible'),
  nodes: nodePaths,
  minScreenFraction: z.number().gt(0).max(1).default(0.05),
  require: z.enum(['all', 'any']).default('all'),
});

/**
 * `expectActivity` - at least `minCount` moving units (`mu`, from the `transport.status` query) or
 * vehicles (`vehicle`, nodes with an Agv component, optionally narrowed by the glob `among`) exist,
 * and with `inView` (default true) that many overlap the camera view. Zero frames.
 */
const expectActivityAction = z.object({
  type: z.literal('expectActivity'),
  kind: z.enum(['mu', 'vehicle']),
  minCount: z.number().int().positive().default(1),
  inView: z.boolean().default(true),
  among: z.string().min(1).optional(),
}).refine((a) => a.among === undefined || a.kind === 'vehicle', { message: "'among' applies to kind 'vehicle' only" });

/** Content-check actions record no frame and are no segment. */
export const CHECK_ACTION_TYPES = Object.freeze(['expectVisible', 'expectActivity']);

/**
 * plan-2237 F8: a time-lapse section. While the command runs, the take leaves the virtual clock and
 * grabs `fps` frames per WALL second (2..8) for at most `maxWallSec` wall seconds.
 */
export const TIMELAPSE_FPS_MIN = 2;
export const TIMELAPSE_FPS_MAX = 8;
const timelapse = z.object({
  fps: z.number().min(TIMELAPSE_FPS_MIN).max(TIMELAPSE_FPS_MAX),
  maxWallSec: z.number().positive(),
}).strict();

const commandAction = z.object({
  type: z.literal('command'),
  id: z.string().min(1),
  args: z.record(z.string(), z.unknown()).optional(),
  buttonKey: z.string().optional(),
  via: z.enum(['click', 'direct']).default('click'),
  waitSec: z.number().nonnegative().default(0.3),
  maxWaitSec: z.number().positive().default(30),
  timelapse: timelapse.optional(),
});

const pickAction = z.object({
  type: z.literal('pick'),
  rule: z.literal('moving-vehicle'),
  among: z.string().min(1),
  as: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/),
  sampleSec: z.number().positive().default(0.3),
});

export const actionSchema = z.union([
  pointerAction,
  dragAction,
  wheelAction,
  pressAction,
  setFilesAction,
  typeAction,
  waitForAction,
  waitAction,
  cameraAction,
  commandAction,
  pickAction,
  expectVisibleAction,
  expectActivityAction,
]);

/**
 * A step. `hold` is NOT in this union — it is exclusively a SEGMENT kind (the live-held remainder
 * of a step after its last action, F10r). An action "hold a key" only arrives once a momentary
 * push-button has actually been measured.
 */
export const stepSchema = z.object({
  id: STEP_ID,
  holdSec: z.number().positive().optional(),   // default = minStepSec, resolved after parsing
  actions: z.array(actionSchema).min(1),
  zoom: z.union([z.literal('auto'), z.literal('none'), z.number()]).default('auto'),
  tailSec: z.number().nonnegative().default(0.4),
  // plan-2240: Gate C per step. Deliberately NOT defaulted here: an absent value means "follow the
  // CLI --motion-check", an explicit one wins over it. The run resolves it (`resolveMotionPolicy`).
  motion: z.enum(MOTION_POLICIES).optional(),
  say: z.unknown().optional(),                 // plan-676: tolerated, ignored, never a refusal
}).passthrough();

const box = z.object({ x: z.number(), y: z.number(), w: z.number().positive(), h: z.number().positive() }).strict();

/**
 * plan-2240: the localStorage keys the recorder itself seeds before every load (terms, CONNECT
 * auto-connect opt-out, auto-quality, welcome). A storyboard `storage` entry may overwrite one of
 * them only with `storageOverride: true`.
 */
export const RECORDER_SEED_KEYS = Object.freeze([
  'rv-terms-accepted', 'rv-connect-autoconnect-optout', 'rv-auto-quality-applied', 'rv-welcome-dismissed',
]);

/** plan-2240: storyboard localStorage seeds — only keys of the viewer's own `rv-` namespace. */
const storage = z.record(z.string().regex(/^rv-/, "storage keys must start with 'rv-'"), z.string());

export const tutorialSchema = z.object({
  $schema: z.literal(SCHEMA_ID, { message: `unsupported schema version — this runner reads '${SCHEMA_ID}' only (renaming a field is a major bump)` }),
  id: STEP_ID,
  title: z.string().min(1),
  url: z.string().min(1),
  connect: z.enum(['off', 'live']).default('off'),
  viewport: z.object({ width: z.number().int().positive(), height: z.number().int().positive() })
    .strict().default({ width: 1920, height: 1080 }),
  welcome: z.enum(['show', 'dismiss']).default('dismiss'),
  // 'editor': the editor holds the simulation still without pausing it; only the clock is checked.
  start: z.enum(['running', 'paused', 'editor']).default('running'),
  ready: z.string().min(1).default('#rv-viewport'),
  hide: z.array(z.string().trim().min(1)).max(20).optional(),
  minStepSec: z.number().positive().default(2),
  motionRegion: box.default({ x: 760, y: 500, w: 400, h: 400 }),
  // plan-2043: where the frame stamp goes. 'proof' (default): recording.mp4 stays pristine and the
  // stamp is grabbed per frame into a separate proof track `stamp-proof.mp4`. 'inline': the stamp is
  // burned into the app's top-left corner (the behaviour before plan-2043). CLI `--stamp` overrides it.
  stamp: z.enum(['proof', 'inline']).default('proof'),
  setup: z.array(actionSchema).default([]),
  // plan-2240: localStorage seeds, applied before every load AFTER the recorder's own seeds and its
  // panel cleanup — an explicit `rv-panel-geo:*` entry therefore survives.
  storage: storage.default({}),
  storageOverride: z.boolean().default(false),
  steps: z.array(stepSchema).min(1),
  voice: z.unknown().optional(),               // plan-676: tolerated, ignored
}).passthrough();

/**
 * Parses and normalises a storyboard.
 *
 * After this call EVERY duration is a number: `holdSec` falls back to `minStepSec`, `tailSec`,
 * `camera.durationSec`, `waitFor.timeoutMs`, `drag.durationMs` and `type.delayMs` carry their
 * defaults, as do `command.waitSec`, `command.maxWaitSec` and `pick.sampleSec`.
 * References must follow their pick binding. Throws an `Error` naming the failing location.
 */
export function parseTutorial(raw) {
  const parsed = tutorialSchema.safeParse(raw);
  if (!parsed.success) {
    const where = parsed.error.issues
      .map((issue) => `${issue.path.length ? issue.path.join('.') : '<root>'}: ${issue.message}`)
      .join('; ');
    throw new Error(`storyboard is not a valid ${SCHEMA_ID}: ${where}`);
  }
  const script = parsed.data;

  const bindings = new Set();
  function checkReferences(value, where) {
    if (typeof value === 'string') {
      const reference = /^\$([A-Za-z_][A-Za-z0-9_]*)$/.exec(value);
      if (reference && !bindings.has(reference[1])) {
        throw new Error(`storyboard ${where}: unbound reference '${value}' — requires an earlier pick`);
      }
    } else if (value !== null && typeof value === 'object') {
      for (const child of Object.values(value)) checkReferences(child, where);
    }
  }

  function checkActions(actions, location, isSetup, rawActions) {
    for (const [index, action] of actions.entries()) {
      const where = `${location} action ${index}`;
      if (action.type === 'pick') {
        if (bindings.has(action.as)) {
          throw new Error(`storyboard ${where}: duplicate pick binding '${action.as}'`);
        }
        bindings.add(action.as);
      }
      if (action.type === 'command') {
        // plan-2237 F7: `des.fastForward {untilSimTime}` is allowed in the take — the segment gate
        // treats it as a transition and the following paused frames as a hold segment.
        if (action.timelapse) {
          if (isSetup) throw new Error(`storyboard ${where}: timelapse records frames and is allowed only in a step, not in setup`);
          // Phase 2: during the time-lapse `maxWallSec` is the command's wait budget; an EXPLICIT
          // `maxWaitSec` below it contradicts that.
          const rawMax = rawActions?.[index]?.maxWaitSec;
          if (typeof rawMax === 'number' && rawMax < action.timelapse.maxWallSec) {
            throw new Error(`storyboard ${where}: maxWaitSec ${rawMax} s is below timelapse.maxWallSec ${action.timelapse.maxWallSec} s — during a time-lapse maxWallSec is the wait budget`);
          }
        }
        checkReferences(action.args, where);
      }
      // A node list may carry a pick binding (`"$agv"`), like a pointer target's node.
      if (action.type === 'camera' && action.focus) checkReferences(action.focus, where);
      if (action.type === 'expectVisible') checkReferences(action.nodes, where);
      // Only node paths and recording keys are references; selectors and literal text are not.
      for (const candidate of [action.target, action.from, action.to, action.at]) {
        if (candidate && typeof candidate === 'object') {
          if ('node' in candidate) checkReferences(candidate.node, where);
          if ('recordingTarget' in candidate) checkReferences(candidate.key, where);
        }
      }
    }
  }

  checkActions(script.setup, 'setup', true, raw?.setup);

  if (!script.storageOverride) {
    const protectedKeys = Object.keys(script.storage).filter((key) => RECORDER_SEED_KEYS.includes(key));
    if (protectedKeys.length > 0) {
      throw new Error(`storyboard storage: ${protectedKeys.join(', ')} ${protectedKeys.length === 1 ? 'is a seed' : 'are seeds'} of the recorder itself — set 'storageOverride: true' to overwrite`);
    }
  }
  if (script.steps.every((step) => step.motion === 'off')) {
    throw new Error("storyboard steps: every step has motion 'off' — a take needs at least one step that Gate C measures");
  }

  const seen = new Set();
  for (const step of script.steps) {
    if (seen.has(step.id)) throw new Error(`storyboard has a duplicate step id '${step.id}' — ids address segments and still frames and must be unique`);
    seen.add(step.id);
    if (step.holdSec === undefined) step.holdSec = script.minStepSec;
    checkActions(step.actions, `step '${step.id}'`, false, Array.isArray(raw?.steps) ? raw.steps.find((candidate) => candidate?.id === step.id)?.actions : undefined);
  }
  return script;
}
