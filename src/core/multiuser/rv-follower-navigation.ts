// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { FOLLOWER_ROLE_PARAM } from '../engine/rv-follower-flag';

export interface FollowerJoinNavigation {
  serverUrl: string;
  joinCode: string;
  name: string;
  color?: string;
  roomKey?: string;
  /** Original invitation secret in base64url, never the derived session key. */
  sessionSecret?: string;
  /** Pins the follower to BroadcastChannel even on a CONNECT-served page (plan-789). */
  sameMachine?: boolean;
}

const JOIN_PARAMS = [
  FOLLOWER_ROLE_PARAM, 'server', 'relay', 'multiuserServer', 'joinCode', 'code',
  'name', 'multiuserName', 'multiuserColor', 'role', 'multiuserRole', 'muTransport',
];

/** Keep the document address and unrelated fragment parameters intact. */
export function buildLeaveUrl(currentHref: string): string {
  const url = new URL(currentHref);
  for (const name of JOIN_PARAMS) url.searchParams.delete(name);
  url.searchParams.delete('k');
  // plan-2620: a LAN guest's model link is useless without the session keys; leave to the bare viewer.
  if (['rvmu', 'rvmu-stream'].includes(url.searchParams.get('glbKind') ?? '')) {
    for (const name of ['glb', 'glbKind', 'sk', 'rev']) url.searchParams.delete(name);
  }
  url.hash = url.hash.slice(1).split('&').filter(part => {
    const params = new URLSearchParams(part);
    return !params.has('rk') && !params.has('k');
  }).join('&');
  return url.href;
}

/** The bundled demo's id; an explicit `project=` link never resolves it (the demo opens by `doc=` alone). */
const DEMO_PROJECT_ID = 'prj_sample';

export function buildFollowerUrl(currentHref: string, join: FollowerJoinNavigation): string {
  const url = new URL(buildLeaveUrl(currentHref));
  if (url.searchParams.get('project') === DEMO_PROJECT_ID) url.searchParams.delete('project');
  if (join.serverUrl) url.searchParams.set('server', join.serverUrl);
  if (join.joinCode) url.searchParams.set('joinCode', join.joinCode);
  url.searchParams.set('name', join.name);
  if (join.color) url.searchParams.set('multiuserColor', join.color);
  url.searchParams.set('role', 'follower');
  if (join.sameMachine) url.searchParams.set('muTransport', 'same-machine');
  url.searchParams.set(FOLLOWER_ROLE_PARAM, 'follower');
  const fragment = new URLSearchParams();
  if (join.roomKey) fragment.set('rk', join.roomKey);
  if (join.sessionSecret) fragment.set('k', join.sessionSecret);
  url.hash = [url.hash.slice(1), fragment.toString()].filter(Boolean).join('&');
  return url.href;
}

/** Keep the app's document/project deep link, without sharing the sender's identity. */
export function buildMultiuserShareUrl(currentUrl: string, serverUrl: string, joinCode: string): string {
  const current = new URL(currentUrl);
  const share = new URL(current.origin + current.pathname);
  for (const key of ['doc', 'mode', 'project', 'projectUrl', 'model', 'scene', 'glb', 'option']) {
    const value = current.searchParams.get(key);
    if (value !== null) share.searchParams.set(key, value);
  }
  if (serverUrl) share.searchParams.set('server', serverUrl);
  if (joinCode) share.searchParams.set('joinCode', joinCode);
  return share.toString();
}

const defaultNavigator = (href: string): void => window.location.assign(href);
let followerNavigator = defaultNavigator;

/** Omit the argument to restore browser navigation after a test. */
export function setFollowerNavigator(fn?: (href: string) => void): void {
  followerNavigator = fn ?? defaultNavigator;
}

export function navigateFollower(href: string): void { followerNavigator(href); }
