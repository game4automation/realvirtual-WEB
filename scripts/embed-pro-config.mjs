import { readGateIds, readReleasedGates } from './gen-release-gates.mjs';
// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 realvirtual GmbH <https://realvirtual.io>

import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createThirdPartyNotices, defaultPolicySpecs, noticesTierFromEnv } from './vite-plugin-third-party-notices.mjs';
import { assertNoPublishableSource } from './_rv-publishable-source.mjs';
import { modelNamesPlugin, pluginSourceMetaPlugin } from './vite-plugin-bundled-documents.mjs';

/**
 * Vite library mode otherwise inlines assets regardless of assetsInlineLimit.
 * @param {Pick<import('./vite-plugin-third-party-notices.mjs').ThirdPartyNotices, 'registerAssetOrigin'>} notices
 * @returns {import('vite').Plugin}
 */
export function createEmbedProWasmUrlPlugin(notices) {
  return {
    name: 'rv-embed-pro-wasm-url', enforce: 'pre',
    async resolveId(source, importer) {
      if (!source.endsWith('.wasm?url')) return null;
      const found = await this.resolve(source.slice(0, -4), importer, { skipSelf: true });
      if (!found) throw new Error(`Missing WASM asset: ${source}`);
      return '\0rv-embed-wasm:' + found.id;
    },
    load(id) {
      const prefix = '\0rv-embed-wasm:';
      if (!id.startsWith(prefix)) return null;
      const sourcePath = id.slice(prefix.length);
      // Make the source known before moduleParsed sees the virtual WASM id.
      notices.registerAssetOrigin(sourcePath, sourcePath);
      // Rollup carries originalFileName into the output asset's originalFileNames;
      // the notices collector resolves the final name in generateBundle before collect.
      const ref = this.emitFile({ type: 'asset', name: 'rv_kinematic_solver.wasm',
        originalFileName: sourcePath, source: readFileSync(sourcePath) });
      return `export default import.meta.ROLLUP_FILE_URL_${ref};`;
    },
  };
}

// Shared by the hosted staging build and the already staged customer workspace.
export function embedProConfig({ coreRoot, privateRoot, outputRoot = coreRoot }) {
  if (!existsSync(resolve(privateRoot, 'src/embed-pro/index.ts'))) {
    throw new Error('Commercial embed entry missing; use a commercial workspace with approved embed-pro sources.');
  }
  const version = JSON.parse(readFileSync(resolve(coreRoot, 'package.json'), 'utf8')).version;
  const outDir = resolve(outputRoot, 'dist-embed-pro');
  const notices = createThirdPartyNotices({
    rootDir: coreRoot,
    policies: defaultPolicySpecs(coreRoot, privateRoot),
    manualComponents: resolve(coreRoot, 'third-party/manual-components.json'),
    tier: noticesTierFromEnv(true, { ...process.env, VITE_PRIVATE_BUILD: '1', RV_NOTICES_TIER: 'commercial' }),
    releaseBuild: true,
  });
  return {
    root: coreRoot, base: './', publicDir: false,
    esbuild: { tsconfigRaw: { compilerOptions: { experimentalDecorators: true } } },
    plugins: [
      // The model plugin manager's metadata queries (never the file text): without these loaders Vite would
      // answer them itself (contract-tier-boundary rule 4).
      modelNamesPlugin(), pluginSourceMetaPlugin(),
      createEmbedProWasmUrlPlugin(notices),
      {
        name: 'rv-embed-pro-private-resolver', enforce: 'pre',
        async resolveId(source, importer) {
          if (!importer || !importer.replaceAll('\\', '/').startsWith(privateRoot.replaceAll('\\', '/') + '/')) return null;
          if (source.startsWith('.') || source.startsWith('/') || source.startsWith('\0') || /^[A-Za-z]:/.test(source)) return null;
          return this.resolve(source, resolve(coreRoot, 'src/main.ts'), { skipSelf: true });
        },
      },
      {
        name: 'rv-embed-pro-draco',
        generateBundle() {
          for (const name of ['draco_decoder.js', 'draco_decoder.wasm', 'draco_wasm_wrapper.js']) {
            notices.registerAssetOrigin(`draco/${name}`, resolve(coreRoot, 'node_modules/three/examples/jsm/libs/draco/gltf', name));
            this.emitFile({ type: 'asset', fileName: `draco/${name}`, source: readFileSync(resolve(coreRoot, 'node_modules/three/examples/jsm/libs/draco/gltf', name)) });
          }
        },
      },
      notices.plugin(),
      { name: 'rv-embed-pro-no-source', writeBundle() { assertNoPublishableSource(outDir); } },
    ],
    resolve: { dedupe: ['three'], alias: {
      '@rv': resolve(coreRoot, 'src'), '@rv-private': resolve(privateRoot, 'src'),
      '@rv-projects': resolve(coreRoot, 'src/private-stubs/projects'),
    } },
    define: {
    __RV_KNOWN_GATES__: JSON.stringify(readGateIds()),
    __RV_AUDIENCE__: JSON.stringify('customer'),
    __RV_RELEASED_GATES__: JSON.stringify(readReleasedGates('customer')),
      __RV_HAS_PRIVATE__: 'true', __RV_DEV_SERVER__: 'false', __RV_PRIVATE_BUILD__: 'true', __RV_EMBED__: 'true',
      __RV_INTERNAL__: 'false', __RV_COMMERCIAL__: JSON.stringify(!!process.env.RV_COMMERCIAL),
      __RV_VERSION__: JSON.stringify(version), __RV_SERVE_INFO__: 'null', __RV_TERMS_GATE__: JSON.stringify('off'),
    },
    worker: { format: 'es', plugins: () => [notices.workerPlugin()] },
    build: {
      target: 'esnext', outDir, emptyOutDir: true, sourcemap: false,
      // Keep WASM ?url assets external so their URLs remain relative to the module.
      assetsInlineLimit: 0,
      lib: { entry: resolve(privateRoot, 'src/embed-pro/index.ts'), formats: ['es'], fileName: () => 'rv-embed-pro.js' },
      rollupOptions: { output: {
        banner: `/*! @license rv-embed-pro v${version} | realvirtual WEB | Commercial License | Copyright (C) 2026 realvirtual GmbH | https://realvirtual.io */`,
        chunkFileNames: 'chunks/[name]-[hash].js',
      } },
    },
  };
}
