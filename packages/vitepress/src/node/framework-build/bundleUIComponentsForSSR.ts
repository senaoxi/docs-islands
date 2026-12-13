import type {
  ComponentBundleInfo,
  UsedSnippetContainerType,
} from '#dep-types/component';
import type { ConfigType } from '#dep-types/utils';
import { VITEPRESS_BUILD_LOG_GROUPS } from '#shared/constants/log-groups/build';
import { createElapsedTimer, formatErrorMessage } from 'logaria/helper';
import fs from 'node:fs';
import { join } from 'pathe';
import { getVitePressGroupLogger } from '../logger';
import type { UIFrameworkBuildAdapter } from './adapter';
import {
  orchestrateSSRBundle,
  type SSRBundleCache,
} from './ssr-bundle/ssr-bundle-orchestrator.js';

export async function bundleUIComponentsForSSR(
  config: ConfigType,
  ssrComponents: ComponentBundleInfo[],
  usedSnippetContainer: Map<string, UsedSnippetContainerType>,
  adapter: UIFrameworkBuildAdapter,
  loggerScopeId: string,
  cache: SSRBundleCache = new Map(),
): Promise<{
  renderedComponents: Map<string, string>;
}> {
  const Logger = getVitePressGroupLogger(
    VITEPRESS_BUILD_LOG_GROUPS.frameworkSsrBundle,
    loggerScopeId,
  );
  const { base, srcDir, assetsDir, cacheDir } = config;
  if (ssrComponents.length === 0) {
    return { renderedComponents: new Map() };
  }

  Logger.info(`bundling ${adapter.framework} SSR components`);
  const bundleElapsed = createElapsedTimer();
  fs.mkdirSync(cacheDir, { recursive: true });
  const ssrTempDir = fs.mkdtempSync(join(cacheDir, 'ssr-temp-'));
  try {
    const renderedComponents = await orchestrateSSRBundle({
      srcDir,
      base,
      ssrTempDir,
      assetsDir,
      cacheDir,
      cache,
      adapter,
      loggerScopeId,
      ssrComponents,
      usedSnippetContainer,
    });

    return { renderedComponents };
  } catch (error) {
    Logger.error(
      `failed to bundle ${adapter.framework} SSR components: ${formatErrorMessage(error)}`,
      bundleElapsed(),
    );
    throw error;
  } finally {
    fs.rmSync(ssrTempDir, { recursive: true, force: true });
  }
}
