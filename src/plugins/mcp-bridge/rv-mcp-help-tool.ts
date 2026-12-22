// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * rv-mcp-help-tool — progressive-disclosure docs for MCP agents.
 *
 * The always-loaded server instructions (webviewer.mcp.md) stay a compact map;
 * the deep how-to guides live in ./help/*.md and are served on demand
 * through `web_help(topic)` — agents pay for depth only when they need it.
 *
 * Adding a topic = add the md file + one entry in TOPICS. Keep each guide
 * focused (one workflow domain) and reference tools by their exact names.
 *
 * The guides sit next to this file, not under the repo's docs/ folder, and that
 * is deliberate: they are bundled source, not published documentation. While
 * they lived in docs/, Vite served them at /docs/… in dev mode — a path CONNECT
 * reserves for its diagnosis manuals, so the five imports 404'd through the
 * CONNECT dev proxy and the viewer never left its loading screen. CONNECT no
 * longer reserves the path unless something is mounted there; keeping the files
 * out of that namespace means the collision cannot come back.
 */

import { McpTool, McpParam } from '../../core/engine/rv-mcp-tools';
import { isReleased } from '../../core/rv-release-gate';

// Vite ?raw imports — embedded as strings at build time.
import HELP_ROBOT from './help/robot.md?raw';
import HELP_LAYOUT from './help/layout.md?raw';
import HELP_SIMULATION from './help/simulation.md?raw';
import HELP_TESTING from './help/testing.md?raw';
import HELP_PLC from './help/plc.md?raw';
// plan-2476 Phase 6: the realvirtual JSON type in ST, kept apart from plc so the dialect is never the default.
import HELP_PLC_DIALECT from './help/plc-dialect.md?raw';
import HELP_DES from './help/des.md?raw';
import HELP_SCRIPTING from './help/scripting.md?raw';
import HELP_OPERATOR_PANEL from './help/operator-panel.md?raw';
import HELP_COMMANDS from './help/commands.md?raw';
import HELP_SOLIDCRAFT from './help/solidcraft.md?raw';
// plan-650 Phase 6: the part-family recipe (lives in help/, so it travels with src/ into every delivery).
import HELP_PARAMETRIC from './help/parametric.md?raw';
// plan-2348: packing patterns (PackPattern) and where the drive check is documented.
import HELP_PACKAGING from './help/packaging.md?raw';
import HELP_GEOMETRY_LOOP from './help/geometry-loop.md?raw';
// plan-2347: concept simulation with primitives (create, chain, run in both kernels, replace by CAD).
import HELP_CONCEPT from './help/concept.md?raw';
// Simulation from a specification: the chain from spec and offer to a saved, running DES model with experiment.
import HELP_SIMULATE from './help/simulate.md?raw';
// plan-2509: a PLC-driven robot avoids an obstacle through shared points (check, bind, measure).
import HELP_OBSTACLE_AVOIDANCE from './help/obstacle-avoidance.md?raw';
// The kinematize topic serves the customer-facing recipe verbatim — single source,
// no copy in help/. It is the full workflow (perceive → knowledge folder → axes →
// verify → materials) that editor.md only summarizes.
import HELP_KINEMATIZE from '../../../recipes/kinematize-cad-import.md?raw';

const TOPICS: Record<string, { summary: string; content: string }> = {
  // plan-641: the reduced command interface and the macro recorder — one guide, two names.
  commands: {
    summary: 'Model changes as commands (web_commands → web_execute / web_batch → check → save), reasons (_reason/_source/_confidence), recording and replaying macros',
    content: HELP_COMMANDS,
  },
  macros: {
    summary: 'Recording and replaying macros of command calls (same guide as commands)',
    content: HELP_COMMANDS,
  },
  editor: {
    summary: 'Asset Editor: preparing a model from raw CAD (same guide as kinematize)',
    content: HELP_KINEMATIZE,
  },
  kinematize: {
    summary: 'The full CAD-to-kinematic-model recipe: perception, knowledge folder, axes with visual verification, materials — read before kinematizing a raw import',
    content: HELP_KINEMATIZE,
  },
  layout: {
    summary: 'Layout Planner: build connected conveyor lines, snap flow, conveyor heights, scenes',
    content: HELP_LAYOUT,
  },
  robot: {
    summary: 'Rig, author, check, run and export robot paths; TCP moves and waypoint grips',
    get content() {
      return HELP_ROBOT.replace(/<!-- robot\.pathQuality -->([\s\S]*?)<!-- end robot\.pathQuality -->/,
        isReleased('robot.pathQuality') ? '$1' : '');
    },
  },
  simulation: {
    summary: 'HMI runtime debugging: drives, signals, sensors, material flow, logic sequences',
    content: HELP_SIMULATION,
  },
  plc: {
    summary: 'Virtual PLC: deploy and run IEC 61131-3 Structured Text (internal builds)',
    content: HELP_PLC,
  },
  'plc-dialect': {
    summary: 'The realvirtual JSON type in ST (not portable to CODESYS/TwinCAT): when to use it at all, declaration, access, keyword keys, JSON_* functions, MU_READ / MU_WRITE, limits, DES',
    content: HELP_PLC_DIALECT,
  },
  testing: {
    summary: 'Automated commissioning cases, scopes, forces, faults, MU spawn, waits and runner reports',
    content: HELP_TESTING,
  },
  scripting: {
    summary: 'Component scripts: setup, self API, declared state, timers, randomness and code checks',
    content: HELP_SCRIPTING,
  },
  des: {
    summary: 'Discrete-event simulation: status, bottlenecks, stepping, modes',
    content: HELP_DES,
  },
  'operator-panel': {
    summary: 'Operator panel windows as JSON (WebOperatorPanel): schema, device types, IEC colour rules, status rules, examples, MCP steps',
    content: HELP_OPERATOR_PANEL,
  },
  solidcraft: {
    summary: 'Modelling CAD live in SolidCraft into the asset editor: sync check, one body per feature (patterns are skipped), colours/materials, recipe for a conical roller curve',
    content: HELP_SOLIDCRAFT,
  },
  parametric: {
    summary: 'Parametric families: blueprint v1 contract, limits, workflow decision table, privacy, tested pallet/carton/pushbutton recipes; legacy SolidCraft base parts and rules (stretch, bend, snaps), define, verify, save and place',
    content: HELP_PARAMETRIC,
  },
  packaging: {
    summary: 'Packing patterns (PackPattern): columns x rows x layers grid, slot pose from a controller index, Reference frame, SlotX/Y/Z/C signals, preview, problems, create-and-check recipe',
    content: HELP_PACKAGING,
  },
  'geometry-loop': {
    summary: 'Blueprint draft → report → web_eye {draftId} mosaic → correct (max 3 rounds) → accept; frames, materials, consent and discard',
    content: HELP_GEOMETRY_LOOP,
  },
  concept: {
    summary: 'Concept simulation without CAD: primitives in mm, conveyor blocks, stations in continuous and DES, StandardPallet with LoadStack content from MU data (real time only), replacing primitives with CAD later',
    content: HELP_CONCEPT,
  },
  simulate: {
    summary: 'Simulation from a specification and offer: the five-step chain (requirements sheet, layout, DES flow, experiment, save), rules S1-S5, preconditions, known limits with workarounds, completion checklist',
    content: HELP_SIMULATE,
  },
  'obstacle-avoidance': {
    summary: 'A PLC-driven robot avoids an obstacle: find the hit, check candidates with motion.path.check, bind clearance points on the way there AND back as shared ST points, then measure a real cycle',
    content: HELP_OBSTACLE_AVOIDANCE,
  },
};

/** Pointer to the public user documentation (online only, no offline copy is bundled). */
const USER_DOCS_HINT =
  'User documentation (how features work for end users, interfaces, browser support, server deployment): ' +
  'read https://realvirtual.io/doc/web/llms.txt and fetch the linked pages with your web fetch tool; ' +
  'prefer it over guessing. web_help stays the guide for agent workflows.';

/** Register an optional feature guide. Disposal cannot remove a newer registration. */
export function registerHelpTopic(name: string, entry: { summary: string; content: string }): () => void {
  const key = name.trim().toLowerCase();
  if (!key) throw new Error('Help topic name is required');
  const previous = TOPICS[key];
  const value = { ...entry };
  TOPICS[key] = value;
  return () => {
    if (TOPICS[key] !== value) return;
    if (previous) TOPICS[key] = previous;
    else delete TOPICS[key];
  };
}

export class McpHelpTool {
  @McpTool('Get the deep how-to guide for a workflow domain. Topics: robot (rig, paths, check, run, export), commands / macros, editor (kinematize/materialize CAD tool reference), kinematize (full CAD-to-kinematic-model recipe incl. perception, verification), layout (build conveyor lines, heights), simulation (debugging drives/signals/flow), testing (automated commissioning tests), plc, des, scripting, operator-panel (an operator panel window as JSON — WebOperatorPanel), solidcraft, parametric (a part family from a catalogue page), geometry-loop (draft, report, web_eye draftId, correct, accept), concept (simulation from primitives without CAD), packaging (a packing pattern: slot grid and slot signals for pick and place), simulate (model from a specification), obstacle-avoidance. Call without topic to list them. Read the matching guide BEFORE a multi-step workflow.', { readOnly: true })
  async webHelp(
    @McpParam('topic', 'robot | commands | macros | editor | kinematize | layout | simulation | testing | plc | des | scripting | operator-panel | solidcraft | parametric | geometry-loop | concept | packaging | simulate | obstacle-avoidance (omit to list topics).', 'string', false) topic: string,
  ): Promise<string> {
    const key = (topic || '').trim().toLowerCase();
    const entry = TOPICS[key];
    if (!entry) {
      return JSON.stringify({
        ...(key ? { error: `Unknown topic "${topic}"` } : {}),
        topics: Object.fromEntries(Object.entries(TOPICS).map(([k, v]) => [k, v.summary])),
        userDocs: USER_DOCS_HINT,
      });
    }
    return JSON.stringify({ topic: key, guide: entry.content });
  }
}
