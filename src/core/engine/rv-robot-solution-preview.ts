// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
import type { RVRobotIK } from './rv-robot-ik';
import type { RVRobotGhost } from './rv-robot-ghost';

/** Owned by the lazy robot feature, never by React. One reusable overlay per robot. */
export class SolutionPreviewController {
  private ghost: RVRobotGhost | null = null;
  private releasePriority: (() => void) | null = null;
  private token = 0;
  private disposed = false;
  constructor(private readonly robot: RVRobotIK, private readonly createGhost: () => RVRobotGhost,
    private readonly invalidate: () => void) {}

  show(angles: readonly number[], railMm?: number): () => void {
    if (this.disposed) return () => {};
    const token = ++this.token;
    if (!this.ghost || this.ghost.disposed) {
      this.releasePriority?.(); this.releasePriority = null;
      this.ghost = this.createGhost();
    }
    this.releasePriority ??= this.ghost.takePriority();
    if (!this.ghost.show(this.robot, angles, railMm, 'reachable')) this.hide();
    this.invalidate();
    return () => { if (this.token === token) this.hide(); };
  }
  frame(): void {
    if (!this.releasePriority) return;
    this.ghost?.update();
    if (this.ghost?.disposed) this.hide();
    else this.invalidate();
  }
  hide(): void {
    ++this.token;
    this.ghost?.hide();
    const release = this.releasePriority; this.releasePriority = null;
    release?.(); this.invalidate();
  }
  dispose(): void {
    if (this.disposed) return;
    this.hide(); this.ghost?.dispose(); this.ghost = null; this.disposed = true;
  }
}
