// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

/** Path of the neutral-id table inside the private sibling (`tests/reference-models.json`). */
export const REFERENCE_MODELS_FILE: 'tests/reference-models.json';
/** Raw table entry of one reference model. */
export interface PrivateReferenceModelEntry { project: string; file: string; name?: string; rootMatch?: string }
/** A reference model resolved against the private sibling. */
export interface PrivateReferenceModel {
  id: string;
  project: string;
  /** Relative to the project folder, forward slashes. */
  file: string;
  /** Relative to the private `projects/` folder (`<project>/<file>`). */
  privateFile: string;
  /** Dev-server URL (`/private-models/…` or `/private-assets/…`). */
  url: string;
  absPath: string;
  exists: boolean;
  /** Reference-baseline label (`private:projects/<project>/<file>`). */
  label: string;
  name: string;
  rootMatch: string | null;
}
/** Candidate private sibling roots. */
export function defaultPrivateRoots(): string[];
/** The first private sibling root that carries the id table, or `null`. */
export function findPrivateRoot(roots?: readonly string[]): string | null;
/** The raw id table, or `null` without a private sibling. */
export function readPrivateReferenceModels(privateRoot?: string | null): Record<string, PrivateReferenceModelEntry> | null;
/** Dev-server URL of a project file. */
export function privateModelUrl(project: string, file: string): string;
/** One reference model by neutral id, or `null` when the sibling or the entry is absent. */
export function privateReferenceModel(id: string, options?: { privateRoot?: string | null }): PrivateReferenceModel | null;
