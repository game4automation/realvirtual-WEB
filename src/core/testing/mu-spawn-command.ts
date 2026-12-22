// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/**
 * Spawn observers run at the Source position with template data, before this
 * command prepares the MU. The first target detection sees prepared position/data.
 * Failed spawns retain Source.Created/quantity usage, MU numbering and observer
 * side effects. A throwing hook is cleaned up only when the public active/passive
 * MU inventory delta and getMuSource identify one new MU, with exactly one
 * Source creation.
 * Ambiguous hook/reentrant spawns are left alone and explicitly reported.
 */
import { Vector3 } from 'three';
import { getMuSource } from '../engine/rv-source';
import type { RVMovingUnit, InstancedMovingUnit } from '../engine/rv-mu';
import { CommandError, type CommandContext, type CommandImpl } from '../hmi/rv-command-registry';
import { muManipulationGuard } from '../../plugins/mu-interaction-plugin';
import { getComponentInstances, getRegisteredSchema } from '../engine/rv-component-registry';
import { resolveMUCommandNode } from '../engine/rv-mu-list-command';
import { isMUDataValue, validateMUDataFields, MU_DATA_UNKNOWN_FIELD, MU_DATA_TYPE_MISMATCH, type MUDataConfig } from '../engine/rv-mu-data-types';
import { inventoryMUs, markTestScopeMU, clearTemporaryTestScopeMU, rollbackTestScopeMU, testScopeOwnsMU } from '../engine/rv-test-scope-mu';
import { REASON_POOLED, REASON_PHYSICS } from '../engine/rv-mu-manipulation';
import { mirrorPositionGltfUnity } from '../engine/rv-coordinate-utils';
import { ensureFeatureIfDeclared } from '../rv-feature-loader';
import { getMUDataAccess, muDataStationsActive, writeMUData } from '../engine/rv-mu-data-access';
import { testScopeOf } from './rv-test-scope';

interface SpawnArgs {
  source: string;
  at: { sensor?: string; path?: string; position?: [number, number, number] };
  data?: Record<string, string | number | boolean>;
  scope?: string;
}
const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

function validate(ctx: CommandContext, a: SpawnArgs): string | null {
  if (ctx.viewer.simulationKernel?.mode === 'des') return 'des-not-supported';
  const guard = muManipulationGuard(ctx.viewer);
  if (guard) return guard;
  if (!ctx.viewer.registry) return 'No model loaded';
  if (!a || typeof a.source !== 'string' || !a.source.trim()) return 'source must be an existing Source path';
  if (!object(a.at) || Object.keys(a.at).length !== 1) return 'at must contain exactly one of sensor, path or position';
  const key = Object.keys(a.at)[0];
  if (!['sensor', 'path', 'position'].includes(key)) return `at.${key} is invalid`;
  if (key === 'position') {
    const p = a.at.position;
    if (!Array.isArray(p) || p.length !== 3 || !p.every(v => typeof v === 'number' && Number.isFinite(v))) return 'at.position requires three finite numbers (Unity millimetres)';
  } else if (typeof (a.at as Record<string, unknown>)[key] !== 'string' || !(a.at as Record<string, string>)[key].trim()) return `at.${key} requires a node path`;
  if (testScopeOf(ctx.viewer).isClosing) return 'scope is closing';
  if (a.scope !== undefined && (typeof a.scope !== 'string' || !testScopeOf(ctx.viewer).owns(a.scope) || testScopeOf(ctx.viewer).isClosing)) return 'scope token does not own an open test scope';
  if (a.data !== undefined && !object(a.data)) return 'data must map declared MU fields to finite JSON scalar values';
  const tm = ctx.viewer.transportManager!;
  const sourceNode = resolveMUCommandNode(ctx, a.source);
  const source = tm.sources.find(s => s.node === sourceNode);
  if (!source) return 'source is not an existing Source';
  if (source.useInstancing) return `source: ${REASON_POOLED}`;
  const template = source.muTemplate;
  if (!template) return 'source has no MU template';
  if (template.userData.realvirtual?.Rigidbody && template.userData.realvirtual.Rigidbody.isKinematic !== true) return REASON_PHYSICS;
  if (!source.canSpawn()) return 'source could not spawn an MU';
  if (!tm.spawnEnabled || tm.mus.length >= tm.maxLiveMUs) return 'source could not spawn an MU';
  if (!a.at.position) {
    const node = resolveMUCommandNode(ctx, a.at.sensor ?? a.at.path!);
    if (!node) return `at.${a.at.sensor ? 'sensor' : 'path'} not found`;
    if (a.at.sensor && !tm.sensors.some(s => s.node === node)) return 'at.sensor is not a Sensor';
  }
  if (a.data) {
    const handle = getMUDataAccess(ctx.viewer);
    if (!muDataStationsActive(handle ?? { active: true })) return 'MU data writes require active continuous simulation with local ownership';
    // Match the runtime's applied component before falling back to authored extras,
    // without importing or activating the MU data feature during preflight.
    const schema = getRegisteredSchema('MUData');
    const applied = schema && getComponentInstances(template).find(component =>
      (component.constructor as { schema?: unknown }).schema === schema);
    const config = (applied ?? template.userData.realvirtual?.MUData) as MUDataConfig | undefined;
    if (config) {
      const issue = validateMUDataFields(config.Fields);
      if (issue) return `${issue.code}: ${issue.detail}`;
    }
    for (const [name, value] of Object.entries(a.data)) {
      const field = config?.Fields.find(field => field.Name === name);
      if (!field) return `data.${name}: ${MU_DATA_UNKNOWN_FIELD}`;
      if (!isMUDataValue(field.Type, value)) return `data.${name}: ${MU_DATA_TYPE_MISMATCH}`;
    }
  }
  return null;
}

export const muSpawn: CommandImpl<SpawnArgs, unknown> = {
  enabled: (ctx, a) => { const reason = validate(ctx, a); return reason ? { reason } : true; },
  run: async (ctx, a) => {
    const initialReason = validate(ctx, a);
    if (initialReason) throw new CommandError(initialReason);
    const initialRegistry = ctx.viewer.registry;
    const initialTM = ctx.viewer.transportManager;
    const initialScopeOpen = testScopeOf(ctx.viewer).isOpen;
    const initialScopeEnd = testScopeOf(ctx.viewer).lastEnd;
    // Activation may yield: all preflight checks must pass again afterwards.
    if (a.data) await ensureFeatureIfDeclared(ctx.viewer, 'mu-data', 'command:mu.data.set');
    const reason = validate(ctx, a);
    if (reason) throw new CommandError(reason);
    if (ctx.viewer.registry !== initialRegistry || ctx.viewer.transportManager !== initialTM
      || testScopeOf(ctx.viewer).isOpen !== initialScopeOpen
      || testScopeOf(ctx.viewer).lastEnd !== initialScopeEnd || testScopeOf(ctx.viewer).isClosing) throw new CommandError('model or test scope changed during activation');
    if (a.data) {
      const handle = getMUDataAccess(ctx.viewer);
      if (!handle || !muDataStationsActive(handle)) throw new CommandError('MU data writes require active continuous simulation with local ownership');
    }
    const viewer = ctx.viewer;
    const registry = viewer.registry;
    if (!registry) throw new CommandError('No model loaded');
    const tm = viewer.transportManager!;
    const sourceNode = resolveMUCommandNode(ctx, a.source);
    const source = tm.sources.find(s => s.node === sourceNode);
    if (!source) throw new CommandError('source is not an existing Source');
    if (source.useInstancing) throw new CommandError(`source: ${REASON_POOLED}`);
    const point = new Vector3();
    if (a.at.position) {
      const p: [number, number, number] = [...a.at.position];
      mirrorPositionGltfUnity(p);
      point.fromArray(p).multiplyScalar(0.001);
    } else {
      const path = a.at.sensor ?? a.at.path!;
      const node = resolveMUCommandNode(ctx, path);
      if (!node) throw new CommandError(`at.${a.at.sensor ? 'sensor' : 'path'} not found`);
      if (a.at.sensor && !tm.sensors.some(s => s.node === node)) throw new CommandError('at.sensor is not a Sensor');
      node.getWorldPosition(point);
    }
    const limits = [
      'onMUSpawned observes the Source position and template data; first target detection observes prepared position and data.',
      'Failed spawning retains Source.Created, quantity usage, MU numbering and external observer side effects.',
      'Physics-managed sensor occupation updates at the next provider tick; paused physics retains it until then.',
    ];
    const before = inventoryMUs(tm);
    const createdBefore = source.Created;
    let mu: RVMovingUnit | InstancedMovingUnit | null = null;
    let cleanupOwner = '';
    try {
      mu = tm.spawnFromSource(source);
      if (!mu) throw new Error('source could not spawn an MU');
      cleanupOwner = a.scope ?? `unscoped-spawn:${mu.id}`;
      markTestScopeMU(mu, cleanupOwner);
      // Everything after spawning stays synchronous, including booking/rollback.
      if (mu.isInstanced) throw new Error(REASON_POOLED);
      mu.grow?.dispose();
      mu.grow = null;
      const parent = mu.node.parent;
      if (parent) {
        parent.updateWorldMatrix(true, false);
        parent.worldToLocal(point);
      }
      mu.node.position.copy(point);
      mu.node.updateWorldMatrix(true, true);
      mu.updateAABB();
      for (const [field, value] of Object.entries(a.data ?? {})) {
        writeMUData(getMUDataAccess(viewer), mu.id, field, value, 'mcp:mu.data.set');
      }
      const spawned = mu;
      const revert = () => rollbackTestScopeMU(tm, spawned, cleanupOwner);
      if (a.scope) {
        const scope = testScopeOf(viewer);
        if (!scope.owns(a.scope) || scope.isClosing || !scope.book(a.scope, {
          description: `Spawned MU ${mu.id}`, revert, revertSync: revert,
          // Creator ownership survives movement and data edits (MU1).
          stillMine: () => testScopeOwnsMU(spawned, cleanupOwner),
        })) throw new Error('scope is closing or changed');
      }
    } catch (error) {
      let cleanup = 'No fresh MU could be identified reliably; an MU of the Source may have remained.';
      const hookThrew = !mu;
      if (!mu) {
        const added = [...inventoryMUs(tm)].filter(candidate => !before.has(candidate) && getMuSource(candidate) === source);
        if (added.length === 1 && source.Created === createdBefore + 1) mu = added[0];
      }
      if (mu) {
        // Failure cleanup owns only this fresh MU, even if another scoped MU
        // was loaded onto it by an observer. A foreign load keeps the fresh MU
        // unchanged as a named leftover through the same rollback path.
        cleanupOwner = `failed-spawn:${mu.id}`;
        markTestScopeMU(mu, cleanupOwner);
        try {
          rollbackTestScopeMU(tm, mu, cleanupOwner);
          cleanup = `Fresh MU ${mu.id} removed (or already consumed).`;
        } catch (rollbackError) {
          cleanup = rollbackError instanceof Error ? rollbackError.message : String(rollbackError);
        }
      }
      if (hookThrew && mu) cleanup += ' An MU of the Source may have remained after observer side effects.';
      const failure = new CommandError(`Spawn failed: ${error instanceof Error ? error.message : String(error)}. ${cleanup} Source.Created, quantity usage, MU numbering and external observer side effects cannot be rolled back.`);
      Object.assign(failure, { cause: error });
      throw failure;
    }
    if (!a.scope) clearTemporaryTestScopeMU(mu, cleanupOwner);
    mu.node.getWorldPosition(point);
    const position: [number, number, number] = [point.x * 1000, point.y * 1000, point.z * 1000];
    mirrorPositionGltfUnity(position);
    viewer.markRenderDirty?.();
    return { id: mu.id, position, limits };
  },
};
