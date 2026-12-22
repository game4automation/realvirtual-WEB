// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import type { RVViewer } from '../rv-viewer';
import type { RVRobotIK } from '../engine/rv-robot-ik';
import type { RVIKPath } from '../engine/rv-ik-path';
import { robotActivePaths } from '../engine/rv-robot-active-path';
import { NON_AUTHORABLE_CREATE_VIA } from '../engine/rv-component-schema-info';
import { newNodeId, ROOT_OCCURRENCE } from '../engine/rv-node-id';
import { refuseAddInPlacedContent } from '../engine/rv-placed-content';
import { robotCommandRefusal } from './robot-command-gates';
import { robotInput, robotParentInput } from './robot-path-command-resolution';
import { robotProgramParent } from './robot-program-target';
import { valueOrThrowToolJson } from './rv-command-context';
import { commandRegistry, CommandError, type CommandDescriptor, type CommandImpl, type CommandMcpMirror } from './rv-command-registry';

export const COMPONENT_CREATE_VIA_TYPES = ['RobotIK', 'IKPath', 'IKTarget'] as const;
export type ComponentCreateViaType = typeof COMPONENT_CREATE_VIA_TYPES[number];

/** Resolve only the view's target. Missing targets are passed explicitly to the command,
 * never omitted (which would let the command choose an unrelated robot/path). */
export function componentCreateViaArgs(type: ComponentCreateViaType, viewer: RVViewer, nodePath: string): Record<string, string> {
  if (type === 'RobotIK') return { path: nodePath };
  const registry = viewer.registry;
  const selected = robotInput(registry, nodePath);
  const node = 'error' in selected ? null : selected.node;
  let robot: RVRobotIK | null = null;
  for (let parent = node ?? null; parent; parent = parent.parent) {
    const candidate = registry?.componentOn<RVRobotIK>(parent, 'RobotIK');
    robot = candidate?.node === parent ? candidate : null;
    if (!robot && type === 'IKTarget') {
      const path = registry?.componentOn<RVIKPath>(parent, 'IKPath');
      if (path?.node === parent) robot = path.robot;
    }
    if (robot) break;
  }
  if (type === 'IKPath') return { robotPath: robot && registry?.getPathForNode(robot.node) || nodePath };
  const selectedPath = node && registry?.componentOn<RVIKPath>(node, 'IKPath');
  const path = selectedPath && selectedPath.node === node ? selectedPath
    : robot && registry && robotActivePaths(registry).resolve(robot).path;
  return { pathPath: path && registry?.getPathForNode(path.node) || nodePath };
}

const param = (name: string, required = false, type = 'string'): CommandMcpMirror['params'][number] => ({ name, type, required });
const loadRobotTools = () => import('../../plugins/mcp-bridge/rv-mcp-robot-tools');

interface PathCreateArgs { homeJoints?: number[] | null; nodeId?: string; robotPath?: string; parentPath?: string; name?: string; loopPath?: boolean; speedOverride?: number; startOnPlay?: boolean }

/** Resolve the lightweight authoring destination without importing the legacy execution body. */
export function pathCreateTarget(viewer: RVViewer, a: PathCreateArgs) {
  const gate = robotCommandRefusal('author', viewer);
  if (gate) throw new CommandError(gate, undefined, 'disabled');
  const registry = viewer.registry;
  if (!registry) throw new Error('No model is loaded.');
  const result = robotInput(registry, a?.robotPath, 'RobotIK', undefined, true);
  if ('error' in result) throw new Error(result.error);
  const robot = registry.componentOn<RVRobotIK>(result.node, 'RobotIK')!;
  const explicit = a?.parentPath === undefined ? undefined : robotParentInput(registry, a.parentPath);
  if (explicit && 'error' in explicit) throw new Error(explicit.error);
  const destination = explicit?.node ?? robotProgramParent(registry, robot).parent;
  const parentPath = registry.getPathForNode(destination);
  if (parentPath == null) throw new Error('The path parent is outside the project model.');
  const reason = refuseAddInPlacedContent(registry, parentPath);
  if (reason) throw new CommandError(reason, undefined, 'disabled');
  if (destination !== registry.rootOfOccurrence(ROOT_OCCURRENCE) && registry.docOccurrenceOf(destination) !== ROOT_OCCURRENCE) throw new Error('The path parent must belong to the project model.');
  const parentAddress = registry.getAddressForNode(destination);
  if (!parentAddress) throw new Error('The path parent has no stored node address.');
  return { hit: { robot, path: result.path }, address: result.address, parent: destination, parentPath, parentAddress };
}

/** Hover/preload needs only the authoring gate; only execution loads the legacy tool body. */
export const pathCreate: CommandImpl<PathCreateArgs, Record<string, unknown>> = {
  enabled(ctx, a) {
    try { pathCreateTarget(ctx.viewer, a); return true; }
    catch (error) { return { reason: error instanceof Error ? error.message : String(error) }; }
  },
  resolveArgs(ctx, a) {
    const { address, parentAddress } = pathCreateTarget(ctx.viewer, a);
    return { robotPath: address, parentPath: parentAddress, nodeId: a?.nodeId ?? newNodeId(),
      name: a?.name?.trim() || 'IKPath', loopPath: a?.loopPath === true, speedOverride: a?.speedOverride ?? 1,
      // IKPath.StartPath (run by itself on Play / editor test); recorded only when set, so older lines stay identical.
      ...(a?.startOnPlay === true ? { startOnPlay: true } : {}) };
  },
  recordedArgs: (stored, value) => ({ ...stored, homeJoints: value.homeJoints ?? null }),
  async run(ctx, a) {
    const registry = ctx.viewer.registry;
    const { McpRobotTools } = await loadRobotTools();
    if (ctx.isCurrent?.() === false || ctx.viewer.registry !== registry) throw new CommandError('Document changed while loading robot tools', undefined, 'stale');
    const tools = new McpRobotTools(() => ctx.viewer, { registerCommands: false });
    const reason = tools.pathCreateRefusal(a?.robotPath, a?.parentPath);
    if (reason) throw new CommandError(reason, undefined, 'disabled');
    const value = valueOrThrowToolJson(await tools.createPath(a?.robotPath, a?.name, a?.loopPath, a?.speedOverride, a?.parentPath, a?.startOnPlay, a?.nodeId, a?.homeJoints));
    if (value.ok === false) throw new CommandError(String(value.refusal ?? value.hint ?? 'The robot command was refused'), value);
    return value;
  },
};

/** Shared discovery metadata for UI and MCP. Only registry preload/dispatch loads robot tools. */
export function componentCreateViaDescriptors(): CommandDescriptor<never, unknown>[] {
  const specs: Pick<CommandDescriptor<never, unknown>, 'id' | 'label' | 'undoLabel' | 'argsSchema' | 'mcp'>[] = [
    { id: NON_AUTHORABLE_CREATE_VIA.RobotIK, label: 'Rig robot', undoLabel: 'Rig robot (RobotIK)',
      argsSchema: { path: 'string', wristType: 'string', elbowInUnityX: 'boolean' },
      mcp: { tool: 'web_robot_rig_from_library', params: [param('path', true), param('wristType'), param('elbowInUnityX', false, 'boolean')] } },
    { id: NON_AUTHORABLE_CREATE_VIA.IKPath, label: 'Create IK path', undoLabel: 'Create IK path',
      argsSchema: { robotPath: 'string', parentPath: 'string', name: 'string', loopPath: 'boolean', speedOverride: 'number', startOnPlay: 'boolean' },
      mcp: { tool: 'web_robot_path_create', params: [param('robotPath'), param('name'), param('loopPath', false, 'boolean'), param('speedOverride', false, 'number'), param('parentPath'), param('startOnPlay', false, 'boolean')] } },
    { id: NON_AUTHORABLE_CREATE_VIA.IKTarget, label: 'Add IK waypoint', undoLabel: 'Add IK waypoint',
      argsSchema: { pathPath: 'string', positionJson: 'string', rotationJson: 'string', index: 'number', name: 'string', fieldsJson: 'string', allowUnreachable: 'boolean' },
      mcp: { tool: 'web_robot_target_add', params: [param('pathPath'), param('positionJson'), param('rotationJson'), param('index', false, 'integer'), param('name'), param('fieldsJson'), param('allowUnreachable', false, 'boolean')] } },
  ];
  return specs.map((spec): CommandDescriptor<never, unknown> => ({ ...spec,
    readOnly: false, macro: true, scope: 'none', available: true, unavailableReason: 'Not available',
    ...(spec.id === NON_AUTHORABLE_CREATE_VIA.IKPath ? { eagerImpl: pathCreate as CommandImpl<never, unknown> } : {}),
    impl: async () => spec.id === NON_AUTHORABLE_CREATE_VIA.IKPath ? pathCreate as CommandImpl<never, unknown>
      : (await loadRobotTools()).ikCreateViaImplementation(spec.id),
  }));
}

/** The generation-checked registry disposer cannot remove a later MCP registration. */
export function ensureComponentCreateViaCommand(id: string): () => void {
  if (commandRegistry.get(id)) return () => {};
  const descriptor = componentCreateViaDescriptors().find(d => d.id === id);
  if (!descriptor) throw new Error(`Unknown Create-via command: ${id}`);
  return commandRegistry.register(descriptor);
}

/** Do not replace a loaded descriptor supplied by MCP. Safe before robot feature activation. */
export function ensureComponentCreateViaCommands(): void {
  for (const descriptor of componentCreateViaDescriptors()) {
    ensureComponentCreateViaCommand(descriptor.id);
  }
}
