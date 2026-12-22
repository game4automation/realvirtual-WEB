// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { extractPluginSourceMeta } from './_rv-plugin-source-meta.mjs';

// Hash only the static files this viewer ships. Bunny stages its additional
// demo projects after the build. Never inventory a developer's projects tree.
/** @param {string} publicDir */
function bundledDocumentIndexes(publicDir) {
  /** @typedef {{ path: string, sha256: string }} Row */
  /** @type {Row[]} */
  const documents = [];
  /** @type {Row[]} */
  const projects = [];
  /** @param {string} folder */
  function visit(folder) {
    const dir = join(publicDir, folder);
    if (!existsSync(dir)) return;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = folder + '/' + entry.name;
      if (entry.isDirectory()) visit(path);
      if (!entry.isFile()) continue;
      const rows = /\.glb$/i.test(path) ? documents : entry.name === 'project.json' ? projects : null;
      if (rows) rows.push({ path, sha256: createHash('sha256').update(readFileSync(join(dir, entry.name))).digest('hex') });
    }
  }
  visit('demo-realvirtual');
  visit('library');
  /** @param {Row[]} rows */
  const encode = (rows) => JSON.stringify(rows.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return { documents: encode(documents), projects: encode(projects) };
}

/**
 * @param {string} viteRoot
 * @returns {import('vite').Plugin}
 */
export function bundledDocumentsPlugin(viteRoot) {
  /** @type {ReturnType<typeof bundledDocumentIndexes> | undefined} */
  let indexes;
  /** @type {Record<string, string>} */
  const hashes = {};
  return {
    name: 'rv-bundled-documents',
    config(config, { command }) {
      if (command !== 'build' || config.publicDir === false || config.build?.copyPublicDir === false) return;
      indexes = bundledDocumentIndexes(resolve(config.root ?? viteRoot, config.publicDir || 'public'));
      for (const [kind, source] of Object.entries(indexes)) {
        hashes[kind] = createHash('sha256').update(source).digest('hex');
      }
      return { define: { __RV_BUNDLED_INDEXES__: JSON.stringify(hashes) } };
    },
    buildStart() {
      if (!indexes) return;
      for (const [kind, source] of Object.entries(indexes)) {
        this.emitFile({ type: 'asset', source, fileName: 'assets/rv-' + kind + '-' + hashes[kind] + '.json' });
      }
    },
    configureServer(server) {
      const { publicDir, base } = server.config;
      if (!publicDir) return;
      server.watcher.on('all', (_, path) => {
        if (path.replaceAll('\\', '/').startsWith(publicDir.replaceAll('\\', '/') + '/')) indexes = undefined;
      });
      server.middlewares.use((req, res, next) => {
        const path = req.url?.slice(base.length);
        const kind = path === 'assets/rv-documents-dev.json' ? 'documents'
          : path === 'assets/rv-projects-dev.json' ? 'projects' : null;
        if (!kind || !req.url?.startsWith(base)) return next();
        indexes ??= bundledDocumentIndexes(publicDir);
        res.setHeader('Content-Type', 'application/json');
        res.setHeader('Cache-Control', 'no-store');
        res.end(indexes[kind]);
      });
    },
  };
}

// Metadata queries for project plugins (contract-tier-boundary rule 4: hosted commercial code ships
// compiled only). A query module is answered HERE, in load(), completely: there is deliberately no `&raw`
// in the query, because a `?raw` request that no plugin answers is served by Vite itself, as the file's
// full text. A request for one of these queries that this plugin cannot answer therefore ABORTS the build
// instead of falling through to Vite's default loader. Every config that compiles the model plugin manager
// must register both plugins (tests/plugin-source-not-shipped.node.test.ts checks the configs).
/**
 * ONE plugin answers or aborts every metadata query: no shared state, no second hook. load() runs
 * `enforce: 'pre'`, before Vite's own loaders, so the real plugin module is never even read. A metadata
 * query is either answered right here or throws; there is no "answered earlier" bookkeeping that two
 * overlapping builds in one process could share.
 * @param {Record<string, { filePattern: RegExp, answer: (file: string) => Promise<unknown> | unknown }>} answerers
 *   keyed by query parameter (`rv-model-names`, `rv-plugin-meta`)
 * @returns {import('vite').Plugin}
 */
function metadataPlugin(answerers) {
  return {
    name: 'rv-plugin-metadata',
    enforce: 'pre',
    async load(id) {
      if (!METADATA_QUERY.test(id)) return;
      const [file, query] = id.split('?');
      const params = new URLSearchParams(query);
      const key = Object.keys(answerers).find(k => params.has(k));
      if (!key) {
        this.error(`rv-plugin-metadata: no loader answered ${id}; register modelNamesPlugin() and pluginSourceMetaPlugin() in this config (refusing to build the real plugin module)`);
      }
      const { filePattern, answer } = answerers[key];
      if (!filePattern.test(file)) {
        this.error(`rv-plugin-metadata: ?${key} is not valid for ${file}; refusing to fall back to the file text`);
      }
      this.addWatchFile(file);
      return `export default ${JSON.stringify(await answer(file))}`;
    },
  };
}

const METADATA_QUERY = /[?&]rv-(?:model-names|plugin-meta)(?:&|=|$)/;

/** The answers, shared by both exported loaders (either one alone already covers both queries). */
const ANSWERERS = {
  'rv-model-names': {
    filePattern: /\/index\.tsx?$/,
    async answer(file) {
      const ts = (await import('typescript')).default;
      const source = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest);
      for (const statement of source.statements) {
        if (!ts.isVariableStatement(statement)
          || !statement.modifiers?.some(m => m.kind === ts.SyntaxKind.ExportKeyword)) continue;
        for (const { name, initializer } of statement.declarationList.declarations) {
          if (!ts.isIdentifier(name) || name.text !== 'models' || !initializer) continue;
          const array = ts.isAsExpression(initializer) ? initializer.expression : initializer;
          if (!ts.isArrayLiteralExpression(array)) continue;
          return array.elements.filter(ts.isStringLiteralLike).map(item => item.text);
        }
      }
      return [];
    },
  },
  'rv-plugin-meta': {
    filePattern: /\.tsx?$/,
    answer: (file) => extractPluginSourceMeta(readFileSync(file, 'utf8'), file),
  },
};

/**
 * Hard stop for a metadata query nobody answers: a config with ONLY this guard fails on every
 * `?rv-model-names` / `?rv-plugin-meta` module, in load(), before the original is read.
 * @returns {import('vite').Plugin}
 */
export function pluginMetadataGuardPlugin() {
  return metadataPlugin({});
}

// Legacy model aliases must be discoverable without evaluating a plugin
// or shipping its TypeScript to the browser. Keep the metadata lazy.
/** @returns {import('vite').Plugin[]} */
export function modelNamesPlugin() {
  return [metadataPlugin(ANSWERERS)];
}

// The build reads the file here and emits ONLY the answers (declared models, register/unregister
// exports) as a tiny module (query `rv-plugin-meta`, default export), read from the AST.
/** @returns {import('vite').Plugin[]} */
export function pluginSourceMetaPlugin() {
  return [metadataPlugin(ANSWERERS)];
}
