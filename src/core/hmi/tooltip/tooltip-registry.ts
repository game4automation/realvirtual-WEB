// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * TooltipContentRegistry — Maps content types to React content provider components.
 *
 * Plugins register their tooltip content providers here. When the TooltipLayer
 * needs to render a tooltip, it looks up the appropriate provider by content type.
 *
 * Follows the same register/lookup pattern as UIPluginRegistry.
 */

import type { ComponentType } from 'react';
import type { Object3D } from 'three';

import type { TooltipDataResolver, SearchResolver, SearchDisplayResolver, TooltipContentProps, TooltipProviderEntry, TooltipControllerEntry } from './tooltip-types';
export type { TooltipDataResolver, SearchResolver, SearchDisplayResolver, TooltipContentProps, TooltipProviderEntry, TooltipControllerEntry } from './tooltip-types';

/**
 * TooltipContentRegistry — Singleton registry for tooltip content providers
 * and tooltip controllers.
 *
 * Content providers self-register at module load time:
 * ```ts
 * tooltipRegistry.register({ contentType: 'drive', component: DriveTooltipContent });
 * ```
 *
 * Controllers self-register to be rendered dynamically by App.tsx:
 * ```ts
 * tooltipRegistry.registerController({ types: ['Drive'], component: DriveTooltipController });
 * ```
 */
export class TooltipContentRegistry {
  private revision = 0;
  private listeners = new Set<() => void>();
  subscribe = (fn: () => void): (() => void) => { this.listeners.add(fn); return () => { this.listeners.delete(fn); }; };
  getRevision = (): number => this.revision;
  private changed(): void { this.revision++; for (const fn of this.listeners) fn(); }
  private providers = new Map<string, TooltipProviderEntry[]>();
  private controllers: TooltipControllerEntry[] = [];
  private dataResolvers = new Map<string, TooltipDataResolver>();
  private searchResolvers = new Map<string, SearchResolver>();
  private searchDisplayResolvers = new Map<string, SearchDisplayResolver>();

  private readonly nodeClaims = new Set<{ owner: string; predicate: (node: Object3D) => boolean }>();

  /** Claims compose by union. Each registration has its own lifetime, even
   * across viewers sharing an owner id. Release on teardown or scope change. */
  registerNodeClaim(owner: string, predicate: (node: Object3D) => boolean): () => void {
    const claim = { owner, predicate };
    this.nodeClaims.add(claim);
    this.changed();
    return () => { if (this.nodeClaims.delete(claim)) this.changed(); };
  }

  isNodeClaimed(node: Object3D): boolean {
    for (const claim of this.nodeClaims) if (claim.predicate(node)) return true;
    return false;
  }

  /** Register a content provider for a content type. */
  register(entry: TooltipProviderEntry): void {
    const existing = this.providers.get(entry.contentType) ?? [];
    existing.push(entry);
    // Sort by priority (lower = higher priority)
    existing.sort((a, b) => (a.priority ?? 100) - (b.priority ?? 100));
    this.providers.set(entry.contentType, existing);
    this.changed();
  }

  /** Get the highest-priority content provider for a content type, or null. */
  getProvider(contentType: string): ComponentType<TooltipContentProps> | null {
    const entries = this.providers.get(contentType);
    if (!entries || entries.length === 0) return null;
    return entries[0].component;
  }

  /** Register a tooltip controller (headless React component). */
  registerController(entry: TooltipControllerEntry): void {
    // Avoid duplicate registration (same component reference)
    if (!this.controllers.some(c => c.component === entry.component)) {
      this.controllers.push(entry);
      this.changed();
    }
  }

  /** Get all registered tooltip controllers. */
  getControllers(): readonly TooltipControllerEntry[] {
    return this.controllers;
  }

  /** Register a data resolver for a tooltip content type. */
  registerDataResolver(contentType: string, resolver: TooltipDataResolver): void {
    this.dataResolvers.set(contentType, resolver);
  }

  /** Get the data resolver for a tooltip content type, or null. */
  getDataResolver(contentType: string): TooltipDataResolver | null {
    return this.dataResolvers.get(contentType) ?? null;
  }

  /** Register a search resolver for a component type (rv_extras key). */
  registerSearchResolver(componentType: string, resolver: SearchResolver): void {
    this.searchResolvers.set(componentType, resolver);
  }

  /** Register a display resolver for search results matched by this component type. */
  registerSearchDisplayResolver(componentType: string, resolver: SearchDisplayResolver): void {
    this.searchDisplayResolvers.set(componentType, resolver);
  }

  /** Get the display label for a search result matched by a specific component type. Returns null to use default. */
  getSearchDisplayText(node: Object3D, matchedBy: string): string | null {
    const resolver = this.searchDisplayResolvers.get(matchedBy);
    return resolver ? resolver(node) : null;
  }

  /**
   * Get all searchable text for a node by running all matching search resolvers.
   * Checks the node's rv_extras keys against registered resolvers.
   */
  getSearchableText(node: Object3D): string[] {
    const rv = node.userData?.realvirtual as Record<string, unknown> | undefined;
    if (!rv) return [];
    const result: string[] = [];
    for (const key of Object.keys(rv)) {
      const resolver = this.searchResolvers.get(key);
      if (resolver) {
        result.push(...resolver(node));
      }
    }
    return result;
  }

  /**
   * Find which component type's search resolver matched a search term on this node.
   * Returns the rv_extras key (e.g. 'AASLink', 'RuntimeMetadata') or null if only name matched.
   */
  findMatchingComponent(node: Object3D, term: string): string | null {
    const rv = node.userData?.realvirtual as Record<string, unknown> | undefined;
    if (!rv) return null;
    const lower = term.toLowerCase();
    for (const key of Object.keys(rv)) {
      const resolver = this.searchResolvers.get(key);
      if (resolver) {
        const texts = resolver(node);
        if (texts.some(t => t.toLowerCase().includes(lower))) return key;
      }
    }
    return null;
  }
}

/** Singleton tooltip content registry instance. */
export const tooltipRegistry = new TooltipContentRegistry();
