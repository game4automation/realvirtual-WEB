// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2025 realvirtual GmbH <https://realvirtual.io>

/**
 * The two shapes of `?glb=` and how each becomes a fetchable URL (plan-386 §2.1).
 *
 * | Form | Meaning |
 * |------|---------|
 * | `?glb=s:<id>` | a share **we** host — opaque, resolved at runtime to a short-lived signed URL |
 * | `?glb=<absolute url>` | someone else's host — GitHub, a CDN, their own server |
 *
 * The opaque form is the normal case and the reason a shared link is a *viewer*
 * link rather than a file URL: what gets forwarded in a mail carries no storage
 * address. It also buys revocation, a reason code on `410`, and access counts —
 * none of which a bare URL can offer. It is a hurdle and a product decision,
 * **not DRM**: the browser must load the bytes, so a determined visitor can
 * always read them out of the network tab (§2.1, "Ehrliche Grenze").
 *
 * ## Why the resolver is injected
 *
 * Resolving `s:<id>` is a backend call, and the backend lives in another repo
 * (§2.6). Phase 1 therefore ships the *seam*, not the call: nothing is
 * registered by default and the opaque form fails with a sentence that says so.
 * Phase 2 installs the real resolver here and no other file changes.
 */

import { ShareFetchError, validateShareUrl } from './rv-share-fetch';
import type { ResolvedShare } from './rv-share-upload';

/** Prefix marking the opaque, self-hosted form. */
export const OPAQUE_PREFIX = 's:';

/** Public viewer used by share recipients, including shares made from CONNECT. */
export const SHARE_PUBLIC_VIEWER_BASE = 'https://web.realvirtual.io/demo/';

export type ShareTarget =
  | { kind: 'opaque'; id: string }
  | { kind: 'url'; url: string };

/**
 * Split a raw `?glb=` value into its two forms.
 *
 * Throws `ShareFetchError('invalid-url')` for an empty value or an empty id —
 * the same error channel the fetch uses, so the boot has exactly one catch.
 */
export function parseGlbParam(raw: string): ShareTarget {
  const value = raw.trim();
  if (!value) throw new ShareFetchError('invalid-url', 'The shared link is empty.');

  if (value.startsWith(OPAQUE_PREFIX)) {
    const id = value.slice(OPAQUE_PREFIX.length).trim();
    if (!id) throw new ShareFetchError('invalid-url', 'The shared link has no id.');
    return { kind: 'opaque', id };
  }

  // An inert source identity, consumed by the share boot's injected session fetch only.
  if (/^rvmu-stream:[0-9a-f]{64}$/.test(value)) return { kind: 'url', url: value };

  // Absolute http(s) only — validateShareUrl owns the scheme whitelist so the
  // rule exists in exactly one place.
  return { kind: 'url', url: validateShareUrl(value).href };
}

/** Host of the realvirtual fileshare (plan-560). */
export const FILESHARE_HOST = 'files.realvirtual.io';

/**
 * Point a bare fileshare link at its bytes (plan-560).
 *
 * `https://files.realvirtual.io/dl/<token>` is the human landing PAGE (HTML);
 * only `…/dl/<token>/file` delivers the file. A link pasted from a mail is
 * usually the former, so exactly that shape — host `files.realvirtual.io`,
 * path `/dl/<token>` with nothing after the token — gets `/file` appended.
 * Every other URL, including `/dl/<token>/file` itself and any other host,
 * comes back unchanged; query and fragment survive.
 */
export function normalizeFileshareUrl(url: string): string {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return url;
  }
  if (u.host !== FILESHARE_HOST) return url;
  const m = /^\/dl\/([^/]+)\/?$/.exec(u.pathname);
  if (!m) return url;
  u.pathname = `/dl/${m[1]}/file`;
  return u.href;
}

/**
 * Build the link the sender copies (§2.1, `share_OpaqueId_DoesNotLeakStorageUrl`).
 *
 * Lives next to `parseGlbParam` on purpose: writer and reader of the `s:` form
 * are one rule, and a rule split across two files drifts. What comes out is a
 * **viewer** link containing the opaque share id, never a storage address.
 *
 * The base defaults to the public demo so a link shared from a CONNECT viewer
 * on localhost opens for the receiver. `opts.base` is only a test seam.
 */
export function buildShareViewerLink(id: string, opts?: { base?: string }): string {
  const base = opts?.base ?? SHARE_PUBLIC_VIEWER_BASE;
  return `${base}?glb=${OPAQUE_PREFIX}${encodeURIComponent(id)}`;
}

/** Both opening factors stay in the fragment, which is never sent to the server. */
export function buildEncryptedShareLinks(id: string, k: string, pw: string, opts?: { base?: string }):
  { complete: string; separate: { link: string; password: string } } {
  return withShareSecrets(buildShareViewerLink(id, opts), k, pw);
}

/**
 * Append the opening secrets to an existing viewer link, e.g. the server's
 * published `?glb=s:<id>` URL. Same fragment rule as
 * {@link buildEncryptedShareLinks}; a link that already has a fragment is
 * refused rather than merged.
 */
export function withShareSecrets(viewerLink: string, k: string, pw: string):
  { complete: string; separate: { link: string; password: string } } {
  if (viewerLink.includes('#')) throw new RangeError('The viewer link already has a fragment.');
  const link = `${viewerLink}#k=${encodeURIComponent(k)}`;
  return { complete: pw ? `${link}&pw=${encodeURIComponent(pw)}` : link, separate: { link, password: pw } };
}

/**
 * Build a link for a GLB the sender hosts himself.
 *
 * Same shape, no upload, no login and no expiry — where we host nothing there
 * is nothing to attribute and nothing to delete (Finding 14).
 * The viewer base defaults to the public demo so links made on localhost open
 * for the receiver. `opts.base` is only a test seam.
 */
export function buildOwnUrlShareLink(url: string, opts?: { base?: string }): string {
  const validated = validateShareUrl(url.trim()).href;
  const base = opts?.base ?? SHARE_PUBLIC_VIEWER_BASE;
  const params = new URLSearchParams();
  params.set('glb', validated);
  return `${base}?${params.toString()}`;
}

/** Turns an opaque share id into a downloadable URL. Installed by Phase 2. */
export type ShareIdResolver = (id: string) => Promise<string | ResolvedShare>;

/** Legacy resolvers and own URLs may supply only the address. */
export type ResolvedShareTarget = { url: string } & Partial<Omit<ResolvedShare, 'url'>>;

let resolver: ShareIdResolver | null = null;

/**
 * Register the backend resolver for `?glb=s:<id>`.
 *
 * Returns an un-register function so a test can install a fake and put the
 * module back exactly as it found it.
 */
export function setShareIdResolver(next: ShareIdResolver | null): () => void {
  const previous = resolver;
  resolver = next;
  return () => { resolver = previous; };
}

export function hasShareIdResolver(): boolean {
  return resolver !== null;
}

/**
 * Resolve a `?glb=` value to the URL the bytes will be fetched from.
 *
 * The resolved URL goes through the same scheme whitelist as a user-supplied
 * one: a compromised or simply buggy resolver must not be able to hand us a
 * `javascript:` target.
 */
export async function resolveShareTarget(raw: string): Promise<string> {
  return (await resolveShareBootTarget(raw)).url;
}

/** Keep server policy and metadata alongside the validated download address. */
export async function resolveShareBootTarget(raw: string): Promise<ResolvedShareTarget> {
  const target = parseGlbParam(raw);
  if (target.kind === 'url') return { url: normalizeFileshareUrl(target.url), tier: 'demo' };

  if (!resolver) {
    throw new ShareFetchError(
      'invalid-url',
      'This shared link points at realvirtual-hosted content, which this build cannot resolve yet.',
    );
  }
  const resolved = await resolver(target.id);
  if (typeof resolved === 'string') return { id: target.id, url: validateShareUrl(resolved).href, tier: 'demo' };
  return { ...resolved, id: target.id, url: validateShareUrl(resolved.url).href };
}
