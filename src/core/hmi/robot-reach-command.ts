// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import type { RVIKPath } from '../engine/rv-ik-path';
import type { PathQualityParams } from '../engine/rv-ik-path-quality';
import { robotReachCacheFor, type RobotReachResult } from '../engine/rv-robot-reach-cache';
import { CommandError, type CommandDescriptor, type CommandImpl } from './rv-command-registry';
import { valueOrThrowToolJson } from './rv-command-context';
import { boundPathAddress, resolveBoundPath, robotComponent } from './robot-path-command-resolution';
import { observeRobotReachDocument } from './robot-reach-events';
import { ikEditStore } from './ik-edit-store';
import type { ReachProbeMemo } from '../../plugins/mcp-bridge/rv-mcp-robot-check';

/** Internal read context shared only by commands for one settled robot arrival.
 * Never a command argument, persisted value or cache across geometry edits. */
export const robotReachArrivalProbes = new WeakMap<AbortSignal, ReachProbeMemo>();
const arrivalTurns = new WeakMap<ReachProbeMemo, Promise<void>>();

/** All paths of one robot arrival yield together. Separate timers can publish
 * one path as settled while a sibling query is still waiting for its turn. */
function probeTurn(memo: ReachProbeMemo | undefined): Promise<void> {
  const existing = memo && arrivalTurns.get(memo);
  if (existing) return existing;
  const turn = new Promise<void>(resolve => setTimeout(resolve, 0));
  if (memo) arrivalTurns.set(memo, turn);
  return turn;
}

interface CheckArgs extends PathQualityParams {
  pathPath?: string; sampleDeg?: number; sampleMm?: number; maxSamples?: number; reachabilityOnly?: boolean;
}

/** The existing read command is also available without the optional MCP plugin.
 * Heavy query code loads only on explicit dispatch, never on preload or hover. */
export function robotReachCheckDescriptor(): CommandDescriptor<CheckArgs, unknown> {
  const impl: CommandImpl<CheckArgs, unknown> = {
    enabled(ctx, args) {
      const hit = resolveBoundPath(ctx.viewer.registry, args?.pathPath);
      return 'error' in hit ? { reason: hit.error } : true;
    },
    resolveArgs: (ctx, args) => ({ ...args, pathPath: boundPathAddress(ctx.viewer.registry, args?.pathPath) }),
    async run(ctx, args) {
      observeRobotReachDocument(ctx.viewer);
      const registry = ctx.viewer.registry, root = ctx.viewer.currentModelRoot;
      const cache = robotReachCacheFor(ctx.viewer);
      const current = (signal?: AbortSignal) => {
        if (signal?.aborted || ctx.signal?.aborted || ctx.isCurrent?.() === false || registry !== ctx.viewer.registry
          || root !== ctx.viewer.currentModelRoot) throw new CommandError('Document changed while checking reachability', undefined, 'stale');
      };
      const toolsReady = async (signal?: AbortSignal) => {
        const { McpRobotTools } = await import('../../plugins/mcp-bridge/rv-mcp-robot-tools');
        current(signal);
        return new McpRobotTools(() => ctx.viewer, { registerCommands: false });
      };
      const check = (path: RVIKPath, pathPath: string) => {
        const robot = path.robot;
        // All check arguments are scalars. Property order must not affect joining.
        const key = JSON.stringify(Object.entries(args ?? {}).sort(([a], [b]) => a.localeCompare(b)));
        return cache.check(path, async signal => {
          const tools = await toolsReady(signal);
          // Give Checking... a turn, shared by sibling paths of an arrival.
          const memo = args?.reachabilityOnly && ctx.signal ? robotReachArrivalProbes.get(ctx.signal) : undefined;
          await probeTurn(memo);
          current(signal);
          if (robotComponent(registry, pathPath, 'IKPath') !== path || path.robot !== robot) throw new CommandError('Path changed while checking reachability', undefined, 'stale');
          const result = valueOrThrowToolJson(JSON.stringify(tools.queryCheckPath(pathPath, args, memo))) as RobotReachResult;
          const point = ikEditStore.getSnapshot();
          const target = point && result.targets?.find(t => registry?.getPathForNode(path.targets[t.index]?.node) === point.path);
          if (target?.reachable != null) ikEditStore.updateValues({ reachable: target.reachable });
          return result;
        }, key);
      };
      const hit = resolveBoundPath(registry, args?.pathPath);
      if ('error' in hit) throw new CommandError(hit.error, { code: hit.code }, 'disabled');
      return check(hit.ikPath, hit.path);
    },
  };
  return { id: 'ik.path.check', label: 'Check robot path', scope: 'none', readOnly: true, toolClass: 'read', macro: false,
    available: true, unavailableReason: 'Robot tools unavailable',
    argsSchema: { pathPath: 'string', sampleDeg: 'number', sampleMm: 'number', maxSamples: 'number', reachabilityOnly: 'boolean',
      turnFlipDeg: 'number', turnFlipMaxRotationDeg: 'number', axisDeltaDeg: 'number', jointTravelRatio: 'number',
      minTcpMotion: 'number', limitMargin: 'number' }, eagerImpl: impl, impl: async () => impl };
}
