// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import type { GPUTier } from '../core/engine/rv-gpu-info';

export type RVEmbedQuality = 'full' | 'reduced';
export type RVEmbedQualityAttribute = 'auto' | RVEmbedQuality;

export interface RVEmbedQualityChangeDetail {
  quality: 'reduced';
  reason: 'fps';
}

export function normalizeEmbedQuality(attr?: string | null): RVEmbedQualityAttribute {
  if (attr === undefined || attr === null || attr === 'auto') return 'auto';
  if (attr === 'full' || attr === 'reduced') return attr;
  console.warn(`[rv-embed] unknown quality '${attr}'; using auto`);
  return 'auto';
}

export function pickEmbedQuality(options: { gpu: GPUTier; deviceMemory?: number; attr?: string | null }): RVEmbedQuality {
  const attr = normalizeEmbedQuality(options.attr);
  if (attr !== 'auto') return attr;
  if (options.deviceMemory !== undefined && options.deviceMemory <= 4) return 'reduced';
  // classifyGPU mapping: software/integrated -> reduced;
  // discrete/apple-silicon/unknown (including undetectable GPUs) -> full.
  switch (options.gpu) {
    case 'software':
    case 'integrated': return 'reduced';
    case 'discrete':
    case 'apple-silicon':
    case 'unknown': return 'full';
  }
}

export interface RVEmbedQualitySources {
  now(): number;
  renderedFrames(): number;
}

/** Timer-free, allocation-free sampling. The owner detaches it after one decision. */
export class RVEmbedQualityProbe {
  private readonly startsAt: number;
  private lastTime: number;
  private lastFrames: number;
  private lastValid = false;
  private measuring = false;
  private validMs = 0;
  private frames = 0;
  private finished = false;

  constructor(private readonly sources: RVEmbedQualitySources, private readonly decide: (quality: RVEmbedQuality) => void) {
    this.lastTime = sources.now();
    this.startsAt = this.lastTime + 1000;
    this.lastFrames = sources.renderedFrames();
  }

  get done(): boolean { return this.finished; }

  /** Sample at render completions AND eligibility transitions; invalid frames are discarded. */
  tick(valid: boolean): void {
    if (this.finished) return;
    const now = this.sources.now();
    const frames = this.sources.renderedFrames();
    if (!this.measuring) {
      // The first eligible completion after warm-up establishes the frame baseline.
      this.measuring = valid && now >= this.startsAt;
    } else if (valid && this.lastValid) {
      this.validMs += Math.max(0, now - this.lastTime);
      this.frames += Math.max(0, frames - this.lastFrames);
    }
    this.lastTime = now;
    this.lastFrames = frames;
    this.lastValid = valid;
    if (this.validMs < 2000) return;
    this.finished = true;
    this.decide(this.frames * 1000 / this.validMs < 45 ? 'reduced' : 'full');
  }
}
