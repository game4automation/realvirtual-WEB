// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

export interface RVEmbedLookResource { dispose(): void }

export interface RVEmbedLookJob {
  readonly generation: number;
  readonly signal: AbortSignal;
}

/** One generation owns all lazy look parts, including part B's contact shadow. */
export class RVEmbedLookJobs {
  private generation = 0;
  private controller = new AbortController();
  private readonly resources = new Set<RVEmbedLookResource>();

  begin(): RVEmbedLookJob {
    this.clear();
    return { generation: this.generation, signal: this.controller.signal };
  }

  isCurrent(job: RVEmbedLookJob): boolean {
    return job.generation === this.generation && !job.signal.aborted;
  }

  /** Even a producer which ignores abort cannot leak or apply a stale result. */
  adopt(job: RVEmbedLookJob, resource: RVEmbedLookResource): boolean {
    if (!this.isCurrent(job)) {
      resource.dispose();
      return false;
    }
    this.resources.add(resource);
    return true;
  }

  clear(): void {
    this.generation++;
    this.controller.abort();
    this.controller = new AbortController();
    for (const resource of this.resources) resource.dispose();
    this.resources.clear();
  }

  /** Release one look part while keeping the current environment generation alive. */
  release(resource: RVEmbedLookResource): void {
    if (this.resources.delete(resource)) resource.dispose();
  }
}
