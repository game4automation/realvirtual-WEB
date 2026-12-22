// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import type { Object3D } from 'three';
import { isReleased } from '../rv-release-gate';
import { observeTransformDocumentCommits } from './rv-transform-commit-participants';
import type { NodeRegistry } from './rv-node-registry';
import type { RVRobotIK } from './rv-robot-ik';
import type { TransformCommitContext } from './rv-transform-commit-types';

/** Optional authored point relations, supplied by an on-demand feature. Path membership takes precedence. */
export interface IKPointBindingProvider {
  robot(registry: NodeRegistry, node: Object3D): RVRobotIK | null;
  /** Authored consumers, including invalid/undeployed bindings; independent of UI visibility. */
  consumers?(registry: NodeRegistry, node: Object3D): readonly string[];
  status?(registry: NodeRegistry, node: Object3D): IKPointBindingStatus | null;
  usages?(registry: NodeRegistry, node: Object3D): IKPointUsageSnapshot | null;
  /** False when a common frame move leaves the point's authored pose unchanged. */
  retarget?(registry: NodeRegistry, ctx: TransformCommitContext): boolean;
}
export interface IKPointBindingStatus {
  variable: string;
  group: string;
  diagnostic?: string;
}
/** Derived source locations only; no compiler or Commercial types cross this seam. */
export interface IKPointUsageSource {
  sourceId: string;
  sourceKind: 'program' | 'library';
  sourceName: string;
  sourcePath: string;
}
export interface IKPointUsage extends IKPointUsageSource {
  variable: string;
  nodePath: string;
  pouName: string;
  line: number;
  column: number;
  access: 'read' | 'write' | 'readwrite';
  targetLoc?: { line: number; column: number; length?: number };
}
export interface IKPointUsageDiagnostic extends Partial<IKPointUsageSource> {
  code: string;
  severity: 'error' | 'warning' | 'info';
  message: string;
  variable?: string;
  nodePath?: string;
  pouName?: string;
  line?: number;
  column?: number;
  quiet?: boolean;
}
export interface IKPointUsageSnapshot {
  status: 'verified' | 'unverified';
  usages: readonly IKPointUsage[];
  diagnostics: readonly IKPointUsageDiagnostic[];
}
let version = 0;
const listeners = new Set<() => void>();
export const subscribeIKPointBinding = (listener: () => void): (() => void) => {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
};
export const ikPointBindingVersion = (): number => version;
/** Cold events only: deploy, committed edits/undo/redo and session disposal. */
export function notifyIKPointBindingChanged(): void {
  version++;
  for (const listener of listeners) listener();
}
export function ikPointBindingStatus(registry: NodeRegistry, node: Object3D): IKPointBindingStatus | null {
  for (const provider of providers) {
    const status = provider.status?.(registry, node);
    if (status) return status;
  }
  return null;
}
const providers = new Set<IKPointBindingProvider>();
// Binding presentation also exists before a PLC motion session is deployed.
// Complete document steps include undo/redo and removal of the final binding.
observeTransformDocumentCommits(() => { if (providers.size) notifyIKPointBindingChanged(); });
export function ikPointBindingUsages(registry: NodeRegistry, node: Object3D): IKPointUsageSnapshot | null {
  for (const provider of providers) {
    const result = provider.usages?.(registry, node);
    if (result) return result;
  }
  return null;
}
export function ikPointBindingConsumers(registry: NodeRegistry, node: Object3D): string[] {
  const variables: string[] = [];
  for (const provider of providers) for (const variable of provider.consumers?.(registry, node) ?? []) variables.push(variable);
  return variables;
}
export function registerIKPointBindingProvider(provider: IKPointBindingProvider): () => void {
  if (!isReleased('robot.pointBinding')) return () => {};
  providers.add(provider);
  return () => { providers.delete(provider); };
}
export function boundIKPointRobots(registry: NodeRegistry, node: Object3D): RVRobotIK[] {
  const robots = new Set<RVRobotIK>();
  for (const provider of providers) { const robot = provider.robot(registry, node); if (robot) robots.add(robot); }
  return [...robots];
}
export function shouldRetargetIKPoint(registry: NodeRegistry, ctx: TransformCommitContext): boolean {
  for (const provider of providers) if (provider.retarget?.(registry, ctx) === false) return false;
  return true;
}
