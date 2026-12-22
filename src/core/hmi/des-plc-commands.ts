// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { commandRegistry, CommandError, type CommandArgType, type CommandDescriptor, type CommandImpl, type CommandRegistry } from './rv-command-registry';
import type { CommandContext, CommandEnabled } from './rv-command-registry';
import { getPlcControl, getPlcRuntime, type PlcControl } from '../plc-control';
import { documentEditLockRefusal } from '../rv-view-lock-policy';

function desEnabled({ viewer }: CommandContext): CommandEnabled {
  return viewer?.simulationKernel?.desControl?.() ? true
    : { reason: 'DES not active — call web_execute("workspace.setMode", {"mode":"des"}) first.' };
}

function plcFor(program: string | undefined): PlcControl | { error: string; programs?: string[] } {
  if (program) {
    const runtime = getPlcRuntime();
    const ctl = runtime?.program(program) ?? null;
    if (ctl) return ctl;
    return { error: `unknown PLC program '${program}'`, programs: runtime?.programs().map(p => p.name) ?? [] };
  }
  return getPlcControl() ?? { error: 'PLC not available in this build' };
}

function plcEnabled(program: string | undefined): CommandEnabled {
  const plc = plcFor(program);
  // The refusal keeps the program list the old tool answered with (plan-2007: same answer).
  return 'error' in plc ? { reason: plc.error, ...(plc.programs ? { details: { programs: plc.programs } } : {}) } : true;
}

export const desStep: CommandImpl<{ count?: number }> = {
  enabled: desEnabled,
  run: async ({ viewer }, args) => {
    const ctl = viewer?.simulationKernel?.desControl?.();
    if (!ctl) return { error: 'DES not active — call web_execute("workspace.setMode", {"mode":"des"}) first.' };
    const n = Math.max(1, args?.count || 1);
    let stepped = 0;
    for (let i = 0; i < n; i++) { if (!ctl.step()) break; stepped++; }
    return { stepped, events: ctl.eventStats?.() ?? null };
  },
};

export const desSetMode: CommandImpl<{ subMode: string; multiplier?: number }> = {
  enabled: desEnabled,
  run: async ({ viewer }, { subMode, multiplier }) => {
    const ctl = viewer?.simulationKernel?.desControl?.();
    if (!ctl) return { error: 'DES not active — call web_execute("workspace.setMode", {"mode":"des"}) first.' };
    const valid = ['animated', 'hybrid', 'fastforward', 'step'];
    // A real failure (ok:false kind:'threw' + reason + details), not a success carrying an {error} payload.
    if (!valid.includes(subMode)) throw new CommandError(`Invalid subMode '${subMode}'`, { valid });
    ctl.setSubMode(subMode as 'animated' | 'hybrid' | 'fastforward' | 'step');
    if (multiplier !== undefined && multiplier !== null && !Number.isNaN(multiplier)) {
      ctl.setMultiplier(multiplier);
    }
    return { subMode: ctl.subMode, multiplier: ctl.multiplier };
  },
};

/**
 * `plc.deploy` loads code into an EXISTING program. An unknown program gets the two commands
 * that create its `PLCProgram` node (the node needs a place in the model, so the deploy does
 * not invent one); a call without `code` is refused here instead of failing inside the compiler.
 */
/**
 * plan-2563 F10 — THE deploy rule under a receiver's model lock, for the panel and
 * `plc.deploy` alike (commands-mcp 1): the program's authored code may be deployed
 * again (operating), any other code is a model change and refused. Null = allowed.
 */
export function plcDeployLockRefusal(viewer: CommandContext['viewer'] | undefined, code: unknown, program?: string): string | null {
  const locked = documentEditLockRefusal();
  if (!locked) return null;
  const path = persistTargetOf(program);
  const node = path ? viewer?.registry?.getNode(path) : null;
  const authored = (node?.userData as { realvirtual?: { PLCProgram?: { Code?: unknown } } } | undefined)?.realvirtual?.PLCProgram?.Code;
  return typeof authored === 'string' && code === authored ? null : locked;
}

function plcDeployEnabled(viewer: CommandContext['viewer'] | undefined, args: { code?: unknown; program?: string } | undefined): CommandEnabled {
  const locked = plcDeployLockRefusal(viewer, args?.code, args?.program);
  if (locked) return { reason: locked, kind: 'refused' };
  const en = plcEnabled(args?.program);
  if (en !== true) {
    return en.details ? {
      ...en,
      reason: `${en.reason} — plc.deploy loads code into an existing program. Create it first: `
        + `web_execute("editor.createEmpty", {"name":"${args!.program}"}), then `
        + `web_execute("editor.addComponent", {"path":"<the created node>","type":"PLCProgram",`
        + `"propsJson":"{\\"Name\\":\\"${args!.program}\\"}"}), then deploy again.`,
    } : en;
  }
  return typeof args?.code === 'string' ? true
    : { reason: 'code is required — the ST source as a string ("PROGRAM … END_PROGRAM")', kind: 'invalid-args' };
}

export const plcDeploy: CommandImpl<{ code: string; program?: string }> = {
  enabled: (ctx, args) => plcDeployEnabled(ctx?.viewer, args),
  run: async (_ctx, { code, program }) => {
    const plc = plcFor(program);
    if ('error' in plc) return plc;
    // The save target is fixed NOW, with the program deployed to: a selection
    // change while the compile is awaited must not redirect the save.
    const target = persistTargetOf(program);
    const openId = _ctx.viewer?.documentOpenId;
    const runtime = getPlcRuntime();
    // Compile immediately with the captured program; the command's result body
    // can load in parallel without delaying compilation or redirecting the save.
    const [diagnostics, { finishPlcDeploy }] = await Promise.all([
      plc.deploy(code), import('./plc-deploy-result'),
    ]);
    if (_ctx.viewer?.documentOpenId !== openId || getPlcRuntime() !== runtime) {
      throw new CommandError('The PLC deploy was superseded by a document change.', undefined, 'stale');
    }
    return finishPlcDeploy(plc, code, target, diagnostics);
  },
};

/** Scene path of the program a deploy addresses (`''` = the editor buffer without a node); undefined without a runtime. */
function persistTargetOf(program: string | undefined): string | undefined {
  const programs = getPlcRuntime()?.programs();
  if (!programs) return program;
  if (program === undefined) return programs.find(p => p.selected)?.path;
  const lower = program.toLowerCase();
  return (programs.find(p => p.path === program) ?? programs.find(p => p.name.toLowerCase() === lower))?.path ?? program;
}

export const plcRun: CommandImpl<{ program?: string }> = {
  enabled: (_ctx, args) => plcEnabled(args?.program),
  run: async (_ctx, { program }) => {
    const plc = plcFor(program);
    if ('error' in plc) return plc;
    await plc.run();
    return { state: plc.state, lastError: plc.lastError };
  },
};

export const plcStop: CommandImpl<{ program?: string }> = {
  enabled: (_ctx, args) => plcEnabled(args?.program),
  run: async (_ctx, { program }) => {
    const plc = plcFor(program);
    if ('error' in plc) return plc;
    plc.stop();
    return { state: plc.state };
  },
};

export const plcStatus: CommandImpl<{ program?: string }> = {
  enabled: () => true,
  run: async (_ctx, { program }) => {
    const plc = plcFor(program);
    if ('error' in plc) return plc;
    const runtime = getPlcRuntime();
    return {
      state: plc.state,
      scanTimeMs: +plc.scanTimeMs.toFixed(3),
      lastError: plc.lastError,
      watch: Object.fromEntries(plc.watch()),
      programs: runtime?.programs().map((p) => ({ name: p.name, path: p.path, order: p.order, selected: p.selected, state: p.state, scanTimeMs: +p.scanTimeMs.toFixed(3), lastError: p.lastError })) ?? [],
      conflicts: runtime?.conflicts() ?? [],
    };
  },
};

export async function queryDesComponents(viewer: CommandContext['viewer'], busyOnly: boolean): Promise<string> {
  const ctl = viewer?.simulationKernel?.desControl?.();
  if (!ctl?.componentStates) return JSON.stringify({ error: 'DES not active — call web_execute("workspace.setMode", {"mode":"des"}) first.' });
  let states = ctl.componentStates();
  const total = states.length;
  if (busyOnly) states = states.filter(s => s.load > 0 || s.inTransit > 0 || s.blocked > 0);
  return JSON.stringify({ total, shown: states.length, components: states });
}

export async function queryDesStats(viewer: CommandContext['viewer']): Promise<string> {
  const ctl = viewer?.simulationKernel?.desControl?.();
  if (!ctl?.statistics) return JSON.stringify({ error: 'DES not active — call web_execute("workspace.setMode", {"mode":"des"}) first.' });
  return JSON.stringify(ctl.statistics());
}

async function queryDesBottleneck(viewer: CommandContext['viewer']): Promise<string> {
  const ctl = viewer?.simulationKernel?.desControl?.();
  if (!ctl?.statistics) return JSON.stringify({ error: 'DES not active — call web_execute("workspace.setMode", {"mode":"des"}) first.' });
  const st = ctl.statistics();
  if (!st.bottleneck) {
    return JSON.stringify({ bottleneck: null, hint: 'No flow components, or nothing has run yet — play the simulation first.' });
  }
  const idx = st.components.findIndex((c) => c.path === st.bottleneck!.path);
  const blockedUpstream = st.components.slice(0, idx).filter((c) => c.blocked > 30).length;
  const starvedDownstream = st.components.slice(idx + 1).filter((c) => c.empty > 50).length;
  return JSON.stringify({
    bottleneck: st.bottleneck,
    meanUtilization: st.meanUtilization,
    throughputPerHour: st.throughputPerHour,
    diagnosis: `'${st.bottleneck.name}' is the bottleneck — working ${st.bottleneck.working}% of the time. `
      + `${blockedUpstream} upstream component(s) are blocked behind it; ${starvedDownstream} downstream component(s) are starved.`,
  });
}

const SPECS = [
  { id: 'des.components', label: 'des.components', readOnly: true, argsSchema: { busyOnly: 'boolean' } as Readonly<Record<string, CommandArgType>>, impl: {
    enabled: () => true,
    run: async (ctx, a) => JSON.parse(await queryDesComponents(ctx.viewer, a?.busyOnly ?? false)),
  } as CommandImpl<{ busyOnly?: boolean }, unknown> as CommandImpl<never, unknown> },
  { id: 'des.stats', label: 'des.stats', readOnly: true, argsSchema: {} as Readonly<Record<string, CommandArgType>>, impl: {
    enabled: () => true,
    run: async (ctx) => JSON.parse(await queryDesStats(ctx.viewer)),
  } as CommandImpl<{ busyOnly?: boolean }, unknown> as CommandImpl<never, unknown> },
  { id: 'des.bottleneck', label: 'des.bottleneck', readOnly: true, argsSchema: {} as Readonly<Record<string, CommandArgType>>, impl: {
    enabled: () => true,
    run: async (ctx) => JSON.parse(await queryDesBottleneck(ctx.viewer)),
  } as CommandImpl<{ busyOnly?: boolean }, unknown> as CommandImpl<never, unknown> },

  { id: 'des.step', label: 'Step DES', readOnly: false, argsSchema: { count: 'number' } as Readonly<Record<string, CommandArgType>>, impl: desStep as CommandImpl<never, unknown> },
  { id: 'des.setMode', label: 'DES mode', readOnly: false, argsSchema: { subMode: 'string', multiplier: 'number' } as Readonly<Record<string, CommandArgType>>, impl: desSetMode as CommandImpl<never, unknown> },
  { id: 'plc.deploy', label: 'Deploy PLC program', readOnly: false, argsSchema: { code: 'string', program: 'string' } as Readonly<Record<string, CommandArgType>>, impl: plcDeploy as CommandImpl<never, unknown> },
  { id: 'plc.run', label: 'Run PLC program', readOnly: false, argsSchema: { program: 'string' } as Readonly<Record<string, CommandArgType>>, impl: plcRun as CommandImpl<never, unknown> },
  { id: 'plc.stop', label: 'Stop PLC program', readOnly: false, argsSchema: { program: 'string' } as Readonly<Record<string, CommandArgType>>, impl: plcStop as CommandImpl<never, unknown> },
  { id: 'plc.status', label: 'PLC status', readOnly: true, argsSchema: { program: 'string' } as Readonly<Record<string, CommandArgType>>, impl: plcStatus as CommandImpl<never, unknown> },
];

export function createDesPlcCommandDescriptors(): CommandDescriptor<never, unknown>[] {
  return SPECS.map((s) => ({
    id: s.id, label: s.label, readOnly: s.readOnly,
    scope: 'none', available: true, unavailableReason: 'Not available',
    ...(s.id === 'des.setMode' ? {
      buttonKey: (args: { subMode: string; multiplier?: number }) => args?.subMode === 'animated'
        ? 'des.speed.1' : args?.subMode === 'hybrid' && args.multiplier !== undefined
          ? `des.speed.${args.multiplier}` : 'des.setMode',
    } : {}),
    argsSchema: s.argsSchema, eagerImpl: s.impl, impl: () => Promise.resolve(s.impl),
  }));
}

const registered = new WeakSet<CommandRegistry>();
export function ensureDesPlcCommandsRegistered(registry: CommandRegistry = commandRegistry): void {
  if (registered.has(registry)) return;
  registered.add(registry);
  for (const d of createDesPlcCommandDescriptors()) registry.register(d);
}
