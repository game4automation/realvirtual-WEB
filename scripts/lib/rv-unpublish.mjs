// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { requirePublishGate } from './rv-publish-audience.mjs';

const validCode = code => typeof code === 'string' && /^[0-9a-f]{32}$/.test(code);
const validName = name => typeof name === 'string' && name.trim() === name && name.length > 0
  && name !== '.' && name !== '..' && !/[\\/%?#\x00-\x1f\x7f]/.test(name);

function checkPrefix(prefix, code) {
  const [first, ...segments] = prefix.split('/');
  if (!validCode(first) || first !== code || segments.pop() !== '' || !segments.every(validName)) {
    throw new Error('Listing outside the selected project refused.');
  }
}

// A listing is scoped to the current directory. Validate the entire response
// before following even the first child, including optional provider path data.
function children(rows, zone, prefix, code) {
  if (!Array.isArray(rows)) throw new Error('Invalid storage listing.');
  const seen = new Set();
  return rows.map(row => {
    const name = row?.ObjectName;
    if (!validName(name) || seen.has(name) || typeof row.IsDirectory !== 'boolean'
      || (row.Path !== undefined && row.Path !== `/${zone}/${prefix}`)
      || (row.StorageZoneName !== undefined && row.StorageZoneName !== zone)
      || (row.Length != null && (!Number.isSafeInteger(row.Length) || row.Length < 0))) {
      throw new Error('Ambiguous or invalid storage listing.');
    }
    seen.add(name);
    const path = prefix + name + (row.IsDirectory ? '/' : '');
    checkPrefix(row.IsDirectory ? path : prefix, code);
    const version = row.Version ?? row.ETag ?? row.LastChanged;
    if (version != null && (!['string', 'number'].includes(typeof version) || /[\x00-\x1f\x7f]/.test(String(version)))) {
      throw new Error('Invalid version metadata.');
    }
    return { path, directory: row.IsDirectory, size: row.Length, version };
  });
}

/** Only the directory reader crosses this boundary. No staging or publish client. */
export async function previewUnpublish({ zone, code, registrations, list }) {
  requirePublishGate('hosting.unpublish');
  if (!validCode(code)) throw new Error('Preview requires a 32-character lowercase hex project code.');
  if (typeof zone !== 'string' || zone === 'realvitual-web' || !/^rv-partner-[a-z0-9]+(?:-[a-z0-9]+)*$/.test(zone)) {
    throw new Error('Expected a partner storage zone.');
  }
  const matches = registrations.filter(entry => entry?.storageZone === zone);
  if (matches.length !== 1 || matches[0].target !== 'partner-zone') {
    throw new Error('A unique partner storage zone registration is required.');
  }

  const pending = [code + '/'];
  const directories = [], files = [];
  for (const prefix of pending) {
    checkPrefix(prefix, code);
    let rows;
    try { rows = await list(prefix); }
    catch { throw new Error('Storage listing failed. Contact realvirtual for assistance.'); }
    for (const { path, directory, size, version } of children(rows, zone, prefix, code)) {
      if (directory) pending.push(path);
      const relative = path.slice(code.length + 1);
      const metadata = directory ? '' : `  ${size ?? '?'} B  version ${version ?? 'unknown'}`;
      (directory ? directories : files).push('  ' + relative + metadata);
    }
  }
  return [
    `Zone     ${zone}`, 'Target   <code>/', 'Directories', ...directories, 'Files', ...files,
    'Preview only · 0 deletions · 0 changes', 'Contact realvirtual for removal and cache clearing.',
  ].join('\n').replaceAll(code, '<code>');
}
