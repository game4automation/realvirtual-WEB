// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * Named tool TCPs on the MCP door (plan-2807): `ik.robot.selectTcp` and the
 * named-TCP block of `ik.robot.state`. Split out of rv-mcp-robot-tools.ts
 * (file-size ratchet, fix-3 #5) without a behaviour change. The derivation
 * itself stays in the provider behind `robotToolTcpProvider()`; this module only
 * asks it (node-identity 14, tier-boundary 5: the port is open, the provider private).
 */
import { isReleased } from '../../core/rv-release-gate';
import { robotToolTcpProvider } from '../../core/engine/rv-robot-tool-tcp-port';
import type { RVRobotIK } from '../../core/engine/rv-robot-ik';
import type { NodeRegistry } from '../../core/engine/rv-node-registry';
import type { RVViewer } from '../../core/rv-viewer';
import type { CommandContext, CommandImpl } from '../../core/hmi/rv-command-registry';
import type { FeatureTrigger } from '../../core/rv-feature-load-state';

export const SELECT_TCP_COMMAND = 'ik.robot.selectTcp';
export const namedTcpsReleased = (): boolean => isReleased('robot.namedTcps');

/** Loads the on-demand named-TCP feature before a read or a switch (plugins 10). */
export async function ensureNamedTcpFeature(viewer: RVViewer | null | undefined, trigger: FeatureTrigger): Promise<void> {
  const features = viewer?.features;
  if (namedTcpsReleased() && features?.isDeclared?.('robot-tool-tcp')) await features.ensure('robot-tool-tcp', trigger);
}

type RobotLookup = (path: string) => { robot: RVRobotIK } | { error: string };

/** The one refusal of `ik.robot.selectTcp` (commands-mcp 1): `apply` switches, otherwise it only checks. */
export function selectTcpRefusal(viewer: RVViewer | null | undefined, lookup: RobotLookup,
  path: string, tcp: string, apply: boolean): string | null {
  if (!namedTcpsReleased()) return 'Named TCPs are unavailable';
  if (typeof path !== 'string' || !path.trim() || typeof tcp !== 'string' || !tcp) return 'tcp-unknown';
  const hit = lookup(path);
  if ('error' in hit) return hit.error;
  const registry = viewer?.registry;
  const provider = robotToolTcpProvider();
  const operation = apply ? provider?.applyRuntimeTcp : provider?.canSelectTcp;
  if (!operation && !apply && viewer?.features?.isDeclared?.('robot-tool-tcp')) return null;
  return registry && operation ? operation(hit.robot.node, registry, tcp) : 'tcp-no-tool';
}

/** The named-TCP fields of `ik.robot.state`; empty while the gate is closed or no provider answers. */
export function namedTcpState(target: RVRobotIK, registry: NodeRegistry | null | undefined): Record<string, unknown> {
  const refusal = registry && namedTcpsReleased() ? robotToolTcpProvider()?.canSelectTcp?.(target.node, registry) : undefined;
  const active = registry && namedTcpsReleased() ? robotToolTcpProvider()?.active?.(target.node, registry) : null;
  return active ? {
    activeTcp: { name: active.name, address: active.node ? registry?.getAddressForNode(active.node) ?? null : null, selection: active.selection },
    availableTcps: active.availableTcps.map(({ name, address, preferred }) => ({ name, address, default: preferred === true })),
    tcpFindings: active.findings,
    tcpChangeAllowed: refusal === null, tcpChangeRefusal: refusal === undefined ? 'tcp-no-tool' : refusal,
    tcpChangePending: active.changePending,
  } : {};
}

type TcpTools = (ctx: CommandContext) => { selectTcpRefusal(path: string, tcp: string, apply: boolean): string | null };

/** The `ik.robot.selectTcp` spec; `tools` resolves the per-viewer robot tools (no import cycle). */
export function selectTcpSpec(tools: TcpTools) {
  return {
    id: SELECT_TCP_COMMAND, label: 'Select robot TCP', toolClass: 'sim' as const, macro: false,
    argsSchema: { path: 'string', tcp: 'string' } as const,
    impl: {
      enabled: (ctx: CommandContext, a: { path: string; tcp: string }) => {
        const reason = tools(ctx).selectTcpRefusal(a?.path, a?.tcp, false);
        return reason ? { reason } : true;
      },
      run: async (ctx: CommandContext, a: { path: string; tcp: string }) => {
        await ensureNamedTcpFeature(ctx.viewer, 'command:ik.robot.selectTcp');
        const reason = tools(ctx).selectTcpRefusal(a.path, a.tcp, true);
        if (reason) throw new Error(reason);
        return { path: a.path, tcp: a.tcp };
      },
    } as unknown as CommandImpl<never, Record<string, unknown>>,
  };
}
