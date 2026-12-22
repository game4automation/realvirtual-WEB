// SPDX-License-Identifier: AGPL-3.0-only
import { Quaternion, Vector3 } from 'three';
import { makeStream, type RandomStream } from './rv-prng';

export interface SourceRandomConfig {
  RandomLateral: boolean;
  RandomRotation: boolean;
  RotationRange: number;
  RandomSeed: number;
}

/** One lazy stream per source; inputs and outputs are world poses, lengths in metres. */
export class SourceRandomPlacement {
  private stream?: RandomStream;
  private seed?: number;
  private readonly axis = new Vector3();
  private readonly rotation = new Quaternion();

  constructor(private readonly createStream = makeStream) {}

  /** Drops the stream so the next spawn restarts the sequence from the seed (simulation reset). */
  reset(): void { this.stream = undefined; this.seed = undefined; }

  apply(position: Vector3, quaternion: Quaternion, config: SourceRandomConfig,
    lateralRangeM: number, path: () => string): void {
    if (!config.RandomLateral && !config.RandomRotation) return;
    if (!this.stream || this.seed !== config.RandomSeed) {
      this.stream = this.createStream(0, path(), config.RandomSeed);
      this.seed = config.RandomSeed;
    }
    if (config.RandomLateral) {
      this.axis.set(1, 0, 0).applyQuaternion(quaternion);
      position.addScaledVector(this.axis, (this.stream.uniform() * 2 - 1) * lateralRangeM);
    }
    if (config.RandomRotation) {
      const angle = (this.stream.uniform() * 2 - 1) * config.RotationRange * Math.PI / 180;
      this.rotation.setFromAxisAngle(this.axis.set(0, 1, 0), angle);
      quaternion.multiply(this.rotation);
    }
  }
}
