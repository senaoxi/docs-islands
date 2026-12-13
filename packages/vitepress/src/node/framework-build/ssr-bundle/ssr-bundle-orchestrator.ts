import type {
  ComponentBundleInfo,
  UsedSnippetContainerType,
} from '#dep-types/component';
import type { RollupOutput } from '#dep-types/rollup';
import fs from 'node:fs';
import { dirname } from 'pathe';
import { build } from 'vite';
import type { UIFrameworkBuildAdapter } from '../adapter';
import {
  createComponentEntryModules,
  getComponentGroupKey,
  getOrBuild,
  isOutputChunk,
  resolveSafeOutputPath,
} from '../shared';
import { createSSRBundleConfig } from './ssr-bundle-config.js';
import { executeSSRRender } from './ssr-render-executor.js';

export interface OrchestrateSSRBundleOptions {
  srcDir: string;
  base: string;
  ssrTempDir: string;
  assetsDir: string;
  cacheDir: string;
  cache: SSRBundleCache;
  adapter: UIFrameworkBuildAdapter;
  loggerScopeId: string;
  ssrComponents: ComponentBundleInfo[];
  usedSnippetContainer: Map<string, UsedSnippetContainerType>;
}

interface SSRBundle {
  files: { fileName: string; source: string | Uint8Array }[];
  entries: { fileName: string; name: string }[];
}

export type SSRBundleCache = Map<string, Promise<SSRBundle>>;

async function compileSSRBundle(
  options: OrchestrateSSRBundleOptions,
): Promise<SSRBundle> {
  const { entryPoints, tempEntryDir } = createComponentEntryModules({
    cacheDir: options.cacheDir,
    components: options.ssrComponents,
    namespace: 'ssr',
  });
  try {
    const viteConfig = createSSRBundleConfig({ ...options, entryPoints });
    const result = (await build(viteConfig)) as RollupOutput | RollupOutput[];
    const output = Array.isArray(result) ? result[0] : result;
    if (!output?.output?.length) {
      throw new Error('No output files generated for SSR bundle');
    }

    const bundle: SSRBundle = { files: [], entries: [] };
    for (const chunk of output.output) {
      bundle.files.push({
        fileName: chunk.fileName,
        source: isOutputChunk(chunk) ? chunk.code : chunk.source,
      });
      if (isOutputChunk(chunk) && chunk.isEntry) {
        bundle.entries.push({ fileName: chunk.fileName, name: chunk.name });
      }
    }
    return bundle;
  } finally {
    fs.rmSync(tempEntryDir, { recursive: true, force: true });
  }
}

export async function orchestrateSSRBundle(
  options: OrchestrateSSRBundleOptions,
): Promise<Map<string, string>> {
  const bundle = await getOrBuild(
    options.cache,
    getComponentGroupKey(options.ssrComponents),
    () => compileSSRBundle(options),
  );
  // A distinct URL for every entry and shared chunk keeps ESM module state
  // isolated across pages, even when their compiled bytes are identical.
  for (const { fileName, source } of bundle.files) {
    const path = resolveSafeOutputPath(options.ssrTempDir, fileName);
    fs.mkdirSync(dirname(path), { recursive: true });
    fs.writeFileSync(path, source);
  }

  const renderedComponents = new Map<string, string>();
  for (const chunk of bundle.entries) {
    await executeSSRRender(
      chunk,
      options.ssrComponents,
      options.ssrTempDir,
      options.adapter,
      options.usedSnippetContainer,
      options.loggerScopeId,
      renderedComponents,
    );
  }

  return renderedComponents;
}
