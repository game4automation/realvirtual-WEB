// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>
export interface ParsedEdge { specifier: string; kind: string; names: string[]; line: number }
export interface ResolvedEdge extends ParsedEdge { target: string | null }
export const WEB: string;
export const PRIVATE: string;
export const HAS_PRIVATE: boolean;
export function moduleId(path: string): string;
export function modulePath(id: string): string;
export const isPrivateModule: (id: string) => boolean;
export function parseEdges(source: string, file?: string): ParsedEdge[];
export function resolveEdge(from: string, specifier: string): string | null;
export function codeFiles(dir: string): string[];
export function graph(files: string[]): Map<string, ResolvedEdge[]>;
export function staticReachable(entry: string, modules?: Map<string, { kind: string; target: string | null }[]>): Map<string, string[]>;
export function coreMcpEdges(modules: Map<string, ResolvedEdge[]>): { from: string; to: string; kind: string; names: string[] }[];
export function collisionConsumers(modules: Map<string, ResolvedEdge[]>): { test: string; module: string; kind: string; names: string[] }[];
