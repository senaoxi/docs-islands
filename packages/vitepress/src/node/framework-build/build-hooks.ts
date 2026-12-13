import type {
  ComponentBundleInfo,
  UsedSnippetContainerType,
} from '#dep-types/component';
import type {
  BundleAssetMetric,
  PageBuildMetrics,
  PageBuildRenderInstanceMetric,
  PageMetafile,
  RuntimeBundleMetric,
  SpaSyncComponentSideEffectMetric,
} from '#dep-types/page';
import type { RenderDirective } from '#dep-types/render';
import type { ConfigType } from '#dep-types/utils';
import { VITEPRESS_BUILD_LOG_GROUPS } from '#shared/constants/log-groups/build';
import {
  getHtmlOutputPathByPathname,
  getPathnameByPagePath,
} from '#shared/path';
import type { RenderController } from '@docs-islands/core/node/render-controller';
import {
  type ExtractedProps,
  transformSSRContainerIntegrationCode,
} from '@docs-islands/core/node/ssr-container-integration-processor';
import { createRenderId } from '@docs-islands/core/node/transform';
import {
  ALLOWED_RENDER_DIRECTIVES,
  RENDER_STRATEGY_ATTRS,
  RENDER_STRATEGY_CONSTANTS,
} from '@docs-islands/core/shared/constants/render-strategy';
import type { CheerioAPI } from 'cheerio';
import { load } from 'cheerio';
import { createElapsedTimer, formatErrorMessage } from 'logaria/helper';
import fs from 'node:fs';
import { dirname, join, relative } from 'pathe';
import { normalizePath } from 'vite';
import type { DefaultTheme, UserConfig } from 'vitepress';
import type {
  RenderingModuleResolution,
  RenderingStaticPageResolver,
} from '../core/module-resolution';
import { getVitePressGroupLogger } from '../logger';
import { generateSiteDevToolsAiBuildReports } from '../site-devtools/ai-build-reports';
import type { UIFrameworkBuildAdapter } from './adapter';
import { buildUIFrameworkIntegrationInMPA } from './buildUIFrameworkIntegrationInMPA';
import {
  type BrowserBundleCache,
  bundleUIComponentsForBrowser,
} from './bundleUIComponentsForBrowser';
import { bundleUIComponentsForSSR } from './bundleUIComponentsForSSR';
import { createPageChunkWriter } from './page-chunks';
import {
  createPageMetafileArtifacts,
  injectPageMetafileReferences,
  resolveSiteDevToolsBuildReportPageContext,
} from './page-metafile';
import { getComponentBundleKey, getOrBuild } from './shared';
import { getSharedClientRuntimeMetafile } from './shared-client-runtime';
import type { SSRBundleCache } from './ssr-bundle/ssr-bundle-orchestrator';

const wrapBundleAssetMetrics = (
  metrics: BundleAssetMetric[],
  wrapBaseUrl: (value: string) => string,
): BundleAssetMetric[] =>
  metrics.map((metric) => ({
    ...metric,
    file: wrapBaseUrl(metric.file),
  }));

const wrapRuntimeBundleMetric = (
  metric: RuntimeBundleMetric | null,
  wrapBaseUrl: (value: string) => string,
): RuntimeBundleMetric | null => {
  if (!metric) {
    return null;
  }

  return {
    ...metric,
    entryFile: wrapBaseUrl(metric.entryFile),
    files: wrapBundleAssetMetrics(metric.files, wrapBaseUrl),
  };
};

const wrapPageBuildMetrics = (
  metrics: PageBuildMetrics,
  wrapBaseUrl: (value: string) => string,
): PageBuildMetrics => ({
  ...metrics,
  components: metrics.components.map((componentMetric) => ({
    ...componentMetric,
    entryFile: wrapBaseUrl(componentMetric.entryFile),
    files: wrapBundleAssetMetrics(componentMetric.files, wrapBaseUrl),
    modules: componentMetric.modules.map((moduleMetric) => ({
      ...moduleMetric,
      file: wrapBaseUrl(moduleMetric.file),
      sourceAssetFile: moduleMetric.sourceAssetFile
        ? wrapBaseUrl(moduleMetric.sourceAssetFile)
        : undefined,
    })),
  })),
  loader: wrapRuntimeBundleMetric(metrics.loader, wrapBaseUrl),
  renderInstances: metrics.renderInstances?.map(
    (renderInstance): PageBuildRenderInstanceMetric => ({
      ...renderInstance,
      blockingCssFiles: wrapBundleAssetMetrics(
        renderInstance.blockingCssFiles,
        wrapBaseUrl,
      ),
    }),
  ),
  spaSyncEffects: metrics.spaSyncEffects
    ? {
        ...metrics.spaSyncEffects,
        pageClientChunkFile: metrics.spaSyncEffects.pageClientChunkFile
          ? wrapBaseUrl(metrics.spaSyncEffects.pageClientChunkFile)
          : undefined,
        components: metrics.spaSyncEffects.components.map(
          (component): SpaSyncComponentSideEffectMetric => ({
            ...component,
            blockingCssFiles: wrapBundleAssetMetrics(
              component.blockingCssFiles,
              wrapBaseUrl,
            ),
          }),
        ),
      }
    : null,
  ssrInject: wrapRuntimeBundleMetric(metrics.ssrInject, wrapBaseUrl),
});

const writeSpaSyncRenderedPageClientChunks = ({
  clientRuntimeFileName,
  config,
  framework,
  getPageMetafile,
  loggerScopeId,
  markdownModuleIdToSpaSyncRenderMap,
  metaChunk,
}: {
  clientRuntimeFileName: string;
  config: ConfigType;
  framework: string;
  getPageMetafile: (markdownModuleId: string) => PageMetafile | undefined;
  loggerScopeId: string;
  markdownModuleIdToSpaSyncRenderMap: ReturnType<
    RenderController<PageBuildMetrics>['getMarkdownModuleIdToSpaSyncRenderMap']
  >;
  metaChunk?: boolean;
}) => {
  if (markdownModuleIdToSpaSyncRenderMap.size === 0) {
    return null;
  }

  const Logger = getVitePressGroupLogger(
    VITEPRESS_BUILD_LOG_GROUPS.frameworkBuildSsrIntegration,
    loggerScopeId,
  );
  const chunks = createPageChunkWriter(config, metaChunk);

  for (const [
    markdownModuleId,
    spaSyncRender,
  ] of markdownModuleIdToSpaSyncRenderMap.entries()) {
    const transformElapsed = createElapsedTimer();
    const { outputPath, code, isImported, renderIdToSpaSyncRenderMap } =
      spaSyncRender;
    const pageMetafile = getPageMetafile(markdownModuleId);
    const { code: transformedCode, stats } =
      transformSSRContainerIntegrationCode(
        code,
        (props: ExtractedProps) => {
          const renderId =
            props[RENDER_STRATEGY_CONSTANTS.renderId.toLowerCase()];
          if (
            typeof renderId === 'string' &&
            renderIdToSpaSyncRenderMap.has(renderId)
          ) {
            return {
              clientRuntimeFileName,
              loggerScopeId,
              ...renderIdToSpaSyncRenderMap.get(renderId),
            };
          }
          return {
            clientRuntimeFileName,
            loggerScopeId,
            ssrCssBundlePaths: new Set(),
            ssrHtml: '',
          };
        },
        loggerScopeId,
        pageMetafile?.cssBundlePaths,
      );

    let pageClientChunkFile = outputPath;
    if (stats.totalTransformations > 0) {
      pageClientChunkFile = chunks.write(
        outputPath,
        transformedCode,
        isImported,
      );
      Logger.success(
        `
          Complete ${stats.totalTransformations} pre-rendering injections for ${framework} page ${markdownModuleId}

          ${stats.transformedNodes.map((node) => `- Line ${node.line}, Column ${node.column}`).join('\n')}
        `,
        transformElapsed(),
      );
    } else {
      Logger.info(
        `no transformations performed, preserving original code for ${framework} page ${markdownModuleId}`,
      );
    }
    if (pageMetafile?.buildMetrics?.spaSyncEffects) {
      pageMetafile.buildMetrics.spaSyncEffects.pageClientChunkFile =
        config.wrapBaseUrl(join('/', pageClientChunkFile));
    }
  }
  return chunks.finish();
};

const collectPageComponentBundles = ({
  $,
  elementsToRender,
  framework,
  id,
  importsByLocalName,
  loggerScopeId,
  renderController,
  resolvedId,
  srcDir,
}: {
  $: CheerioAPI;
  elementsToRender: ReturnType<CheerioAPI>;
  framework: string;
  id: string;
  importsByLocalName: Awaited<
    ReturnType<
      RenderController<PageBuildMetrics>['getCompilationContainerByMarkdownModuleId']
    >
  >['importsByLocalName'];
  loggerScopeId: string;
  renderController: RenderController<PageBuildMetrics>;
  resolvedId: string;
  srcDir: string;
}): {
  clientComponentsToBundle: Map<string, ComponentBundleInfo>;
  ssrComponentsToBundle: Map<string, ComponentBundleInfo>;
  usedSnippetContainer: Map<string, UsedSnippetContainerType>;
} => {
  const collectElapsed = createElapsedTimer();
  const Logger = getVitePressGroupLogger(
    VITEPRESS_BUILD_LOG_GROUPS.frameworkBuildTransformHtml,
    loggerScopeId,
  );
  // Multiple islands on the same page can share one loader entry, so dedupe at the page boundary.
  const clientComponentsToBundle = new Map<string, ComponentBundleInfo>();
  const ssrComponentsToBundle = new Map<string, ComponentBundleInfo>();
  const templates =
    renderController.getUsedSnippetContainerByMarkdownModuleId(
      framework,
      resolvedId,
    ) || new Map<string, UsedSnippetContainerType>();
  const usedSnippetContainer = new Map<string, UsedSnippetContainerType>();
  const occurrences = new Map<string, number>();
  const idAttribute = RENDER_STRATEGY_CONSTANTS.renderId.toLowerCase();

  renderController.setUsedSnippetContainer(
    framework,
    resolvedId,
    usedSnippetContainer,
  );

  for (const el of elementsToRender.toArray()) {
    const $el = $(el);
    const templateId = $el.attr(idAttribute);
    const componentName = $el.attr(
      RENDER_STRATEGY_CONSTANTS.renderComponent.toLowerCase(),
    );
    const renderDirective = ($el.attr(
      RENDER_STRATEGY_CONSTANTS.renderDirective.toLowerCase(),
    ) || 'ssr:only') as RenderDirective;

    if (
      !componentName ||
      !templateId ||
      !ALLOWED_RENDER_DIRECTIVES.includes(renderDirective)
    ) {
      continue;
    }

    const importReference = importsByLocalName.get(componentName);
    if (!importReference) {
      Logger.warn(
        `${framework} component "${componentName}" import not found for page ${id}.`,
        collectElapsed(),
      );
      continue;
    }

    const occurrence = occurrences.get(templateId) ?? 0;
    occurrences.set(templateId, occurrence + 1);
    const renderId =
      occurrence === 0 ? templateId : createRenderId(templateId, occurrence);
    if (renderId !== templateId) {
      $el.attr(idAttribute, renderId);
    }
    const template = templates.get(templateId);
    if (template) {
      usedSnippetContainer.set(renderId, {
        renderComponent: componentName,
        renderDirective,
        renderId,
        templateId,
        props: new Map(),
        useSpaSyncRender: template.useSpaSyncRender,
      });
    }

    if (renderDirective !== 'client:only') {
      const componentBundleKey = getComponentBundleKey({
        componentName,
        importReference,
      });

      if (!ssrComponentsToBundle.has(componentBundleKey)) {
        ssrComponentsToBundle.set(componentBundleKey, {
          componentPath: importReference.identifier,
          componentName,
          importReference,
          pendingRenderIds: new Set(),
          renderDirectives: new Set(),
        });
      }

      const ssrComponentBundle = ssrComponentsToBundle.get(componentBundleKey);
      if (ssrComponentBundle) {
        ssrComponentBundle.pendingRenderIds.add(renderId);
        ssrComponentBundle.renderDirectives.add(renderDirective);
      }

      /**
       * Collect the current element's props during the transform phase so SSR output
       * and later client-side reconciliation share the same attribute snapshot.
       */
      const usedSnippet = usedSnippetContainer.get(renderId);
      if (usedSnippet) {
        const elementProps = new Map<string, string>();
        const attrs = $el.attr();
        if (attrs) {
          for (const [key, value] of Object.entries(attrs)) {
            if (!RENDER_STRATEGY_ATTRS.includes(key)) {
              elementProps.set(key, value);
            }
          }
        }
        usedSnippet.props = elementProps;
        usedSnippet.sourcePath = relative(srcDir, importReference.identifier);
      }
    }

    /**
     * Even for `ssr:only` components, we still generate static resources so SSR output,
     * page metadata, and downstream preload/caching behavior remain consistent.
     */
    const componentBundleKey = getComponentBundleKey({
      componentName,
      importReference,
    });
    if (!clientComponentsToBundle.has(componentBundleKey)) {
      clientComponentsToBundle.set(componentBundleKey, {
        componentPath: importReference.identifier,
        componentName,
        importReference,
        pendingRenderIds: new Set(),
        renderDirectives: new Set(),
      });
    }

    const componentBundle = clientComponentsToBundle.get(componentBundleKey);
    if (componentBundle) {
      componentBundle.pendingRenderIds.add(renderId);
      componentBundle.renderDirectives.add(renderDirective);
    }
  }

  return {
    clientComponentsToBundle,
    ssrComponentsToBundle,
    usedSnippetContainer,
  };
};

export interface RegisterUIFrameworkBuildHooksOptions {
  adapter: UIFrameworkBuildAdapter;
  loggerScopeId: string;
  preloadFrameworkRuntimeOnEveryPage?: boolean;
  siteDevtoolsEnabled: boolean;
}

// Complex build orchestration function that coordinates multiple build phases
// eslint-disable-next-line max-lines-per-function
export function registerUIFrameworkBuildHooks(
  vitepressConfig: UserConfig<DefaultTheme.Config>,
  config: ConfigType,
  resolution: RenderingModuleResolution,
  renderController: RenderController<PageBuildMetrics>,
  options: RegisterUIFrameworkBuildHooksOptions,
): void {
  const {
    adapter,
    loggerScopeId,
    preloadFrameworkRuntimeOnEveryPage = false,
    siteDevtoolsEnabled,
  } = options;
  const { framework } = adapter;
  const renderedHtmlPaths = new Set<string>();
  let pageResolver: RenderingStaticPageResolver | null = null;
  const browserBundles: BrowserBundleCache = new Map();
  const ssrBundles: SSRBundleCache = new Map();
  const preloads = new Map<string, Promise<string>>();
  const mpaBundles = new Map<
    string,
    ReturnType<typeof buildUIFrameworkIntegrationInMPA>
  >();

  const { buildEnd, transformHtml } = vitepressConfig;
  /**
   * Preload framework runtimes plus the shared client runtime so the page can begin
   * resolving adapter-wide dependencies before the actual per-page loader executes.
   */
  const frameworkPreloadTags = () =>
    getOrBuild(preloads, framework, async () => {
      const { assetsDir, wrapBaseUrl } = config;
      const { fileName } = await getSharedClientRuntimeMetafile(loggerScopeId);
      const frameworkModulePreloads =
        (await adapter.buildModulePreloadPaths?.({
          assetsDir,
        })) ?? [];
      const preloadPaths = [
        ...frameworkModulePreloads,
        join('/', assetsDir, `chunks/${fileName}`),
      ];

      return preloadPaths
        .map(
          (src) =>
            `<link rel="modulepreload" href="${wrapBaseUrl(src)}" crossorigin="">`,
        )
        .join('\n');
    });

  const transformWithoutIslands = async (html: string) => {
    const tags =
      !config.mpa && preloadFrameworkRuntimeOnEveryPage
        ? await frameworkPreloadTags()
        : '';
    // Only splice a complete, unambiguous VitePress document. Fragments and
    // custom HTML (including literal </head> in a script) retain DOM handling.
    const end = html.indexOf('</head>');
    if (
      end !== -1 &&
      html.startsWith('<!DOCTYPE html>') &&
      html.includes('<head>') &&
      /^<\/head>\s*<body[\s>]/.test(html.slice(end)) &&
      !html.includes('</head>', end + 7)
    ) {
      return tags ? html.slice(0, end) + tags + html.slice(end) : html;
    }
    const $ = load(html);
    if (tags) $('head').append(tags);
    return $.html();
  };

  // Complex HTML transformation hook that coordinates SSR integration and metrics collection
  // eslint-disable-next-line complexity
  vitepressConfig.transformHtml = async (html, id, ctx) => {
    const { cleanUrls, mpa, srcDir, wrapBaseUrl } = config;
    const source =
      (await transformHtml?.call(ctx.siteConfig, html, id, ctx)) || html;
    renderedHtmlPaths.add(id);

    if (!pageResolver) {
      pageResolver = resolution.createStaticResolver(ctx.siteConfig);
    }
    const pageUrl = wrapBaseUrl(getPathnameByPagePath(ctx.page, cleanUrls));
    const resolvedId = pageResolver.resolvePagePathToDocumentModuleId(pageUrl);

    if (
      !resolvedId ||
      !renderController.hasCompilationContainerByMarkdownModuleId(
        framework,
        resolvedId,
      )
    ) {
      return transformWithoutIslands(source);
    }

    const compilationContainer =
      await renderController.getCompilationContainerByMarkdownModuleId(
        framework,
        resolvedId,
      );
    const importsByLocalName = compilationContainer.importsByLocalName;

    if (importsByLocalName.size === 0) {
      return transformWithoutIslands(source);
    }

    const $ = load(source);
    const elementsToRender = $(
      `[${RENDER_STRATEGY_CONSTANTS.renderComponent.toLowerCase()}]`,
    );

    if (elementsToRender.length === 0) {
      if (!mpa && preloadFrameworkRuntimeOnEveryPage) {
        $('head').append(await frameworkPreloadTags());
      }
      return $.html();
    }

    const Logger = getVitePressGroupLogger(
      VITEPRESS_BUILD_LOG_GROUPS.frameworkBuildTransformHtml,
      loggerScopeId,
    );
    const clientScripts = new Set<string>();
    const {
      clientComponentsToBundle,
      ssrComponentsToBundle,
      usedSnippetContainer,
    } = collectPageComponentBundles({
      $,
      elementsToRender,
      framework,
      id,
      importsByLocalName,
      loggerScopeId,
      renderController,
      resolvedId,
      srcDir,
    });

    const pageMetafile: PageMetafile = {
      cssBundlePaths: [],
      loaderScript: '',
      modulePreloads: [],
      ssrInjectScript: '',
    };

    // Complete SSR first to enable `spa:sync-render` optimizations in the client script.
    if (ssrComponentsToBundle.size > 0) {
      const ssrBundleElapsed = createElapsedTimer();
      try {
        const { renderedComponents } = await bundleUIComponentsForSSR(
          config,
          [...ssrComponentsToBundle.values()],
          usedSnippetContainer,
          adapter,
          loggerScopeId,
          ssrBundles,
        );

        for (const [renderId, html] of renderedComponents.entries()) {
          const targetElement = $(
            `[${RENDER_STRATEGY_CONSTANTS.renderId.toLowerCase()}="${renderId}"]`,
          );
          if (targetElement) {
            targetElement.html(html);
            Logger.success(
              `Injected ${framework} SSR HTML for render ID: ${renderId}`,
              ssrBundleElapsed(),
            );
          }
        }
      } catch (error) {
        Logger.error(
          `failed to bundle and render ${framework} SSR components for page ${id}: ${formatErrorMessage(error)}`,
          ssrBundleElapsed(),
        );
        throw error;
      }
    }

    if (clientComponentsToBundle.size > 0) {
      const clientElapsed = createElapsedTimer();
      try {
        const {
          buildMetrics,
          cssBundlePaths,
          loaderScript,
          modulePreloads,
          ssrInjectScript,
        } = await bundleUIComponentsForBrowser(
          config,
          [...clientComponentsToBundle.values()],
          usedSnippetContainer,
          adapter,
          loggerScopeId,
          browserBundles,
        );

        for (const [, usedSnippet] of usedSnippetContainer) {
          if (usedSnippet.ssrCssBundlePaths) {
            const wrapCssBundlePaths = new Set<string>();
            for (const cssBundlePath of usedSnippet.ssrCssBundlePaths) {
              wrapCssBundlePaths.add(wrapBaseUrl(cssBundlePath));
            }
            usedSnippet.ssrCssBundlePaths = wrapCssBundlePaths;
          }
        }

        pageMetafile.buildMetrics = wrapPageBuildMetrics(
          buildMetrics,
          wrapBaseUrl,
        );

        if (loaderScript) {
          clientScripts.add(loaderScript);

          // Inject page-required preload scripts at build time to accelerate subsequent script loading.
          if (modulePreloads.length > 0) {
            const preloadTags = modulePreloads
              .map((src) => {
                pageMetafile.modulePreloads.push(wrapBaseUrl(src));
                return `<link rel="modulepreload" href="${wrapBaseUrl(src)}">`;
              })
              .join('\n');
            $('head').append(preloadTags);
          }
          if (ssrInjectScript) {
            pageMetafile.ssrInjectScript = wrapBaseUrl(ssrInjectScript);
            $('head').append(`
              <link rel="modulepreload" href="${wrapBaseUrl(ssrInjectScript)}" crossorigin>
            `);
          }
          if (cssBundlePaths.length > 0) {
            const cssBundleTags = cssBundlePaths
              .map((src) => {
                pageMetafile.cssBundlePaths.push(wrapBaseUrl(src));
                return `<link data-vrite-css-bundle="${wrapBaseUrl(src)}" rel="stylesheet" href="${wrapBaseUrl(src)}" crossorigin>`;
              })
              .join('\n');
            $('head').append(cssBundleTags);
          }
          pageMetafile.loaderScript = wrapBaseUrl(loaderScript);
          $('head').append(`
            <link rel="modulepreload" href="${wrapBaseUrl(loaderScript)}" crossorigin>
          `);
        }
      } catch (error) {
        Logger.error(
          `failed to bundle ${framework} components for page ${id}: ${formatErrorMessage(error)}`,
          clientElapsed(),
        );
        throw error;
      }
    }

    if (
      pageMetafile.loaderScript ||
      pageMetafile.modulePreloads.length > 0 ||
      pageMetafile.cssBundlePaths.length > 0 ||
      pageMetafile.ssrInjectScript
    ) {
      renderController.setPageMetafile(ctx.page, pageMetafile);
    }

    if (clientScripts.size > 0) {
      if (mpa) {
        const { entryPoint, modulePreloads } = await getOrBuild(
          mpaBundles,
          framework,
          () =>
            buildUIFrameworkIntegrationInMPA(config, adapter, loggerScopeId),
        );
        if (modulePreloads.length > 0) {
          const preloadTags = modulePreloads
            .map(
              (src) => `<link rel="modulepreload" href="${wrapBaseUrl(src)}">`,
            )
            .join('\n');
          $('head').append(preloadTags);
        }
        if (entryPoint) {
          $('head').append(
            `<script type="module" src="${wrapBaseUrl(entryPoint)}"></script>`,
          );
        }
      }

      const scriptTags = [...clientScripts]
        .map(
          (src) => `<script src="${wrapBaseUrl(src)}" type="module"></script>`,
        )
        .join('\n');
      $('head').append(scriptTags);
    }

    // Keep the fast path cheap by skipping framework preloads unless the adapter
    // explicitly opts into site-wide runtime preloads or the page actually uses the framework.
    if (!mpa) {
      $('head').append(await frameworkPreloadTags());
    }

    return $.html();
  };

  vitepressConfig.buildEnd = async (siteConfig) => {
    browserBundles.clear();
    ssrBundles.clear();
    preloads.clear();
    mpaBundles.clear();
    const buildFinalizeElapsed = createElapsedTimer();
    const {
      assetsDir,
      cacheDir,
      cleanUrls,
      outDir,
      root,
      siteDevtools,
      srcDir,
      wrapBaseUrl,
    } = config;
    const metafileDir = join(outDir, assetsDir);
    const Logger = getVitePressGroupLogger(
      VITEPRESS_BUILD_LOG_GROUPS.frameworkBuildFinalize,
      loggerScopeId,
    );
    const { content, fileName } =
      await getSharedClientRuntimeMetafile(loggerScopeId);
    const clientRuntimeFilePath = join(metafileDir, `chunks/${fileName}`);
    fs.mkdirSync(dirname(clientRuntimeFilePath), { recursive: true });
    fs.writeFileSync(clientRuntimeFilePath, content);
    let pageMetafileReferences: {
      currentPagePublicPathByHtmlPath: Map<string, string>;
      indexPublicPath: string;
    } | null = null;

    const transformedPageMetafileMap =
      renderController.getTransformedPageMetafile(cleanUrls);
    const markdownModuleIdToSpaSyncRenderMap =
      renderController.getMarkdownModuleIdToSpaSyncRenderMap(framework);
    const pageContexts = Object.fromEntries(
      Object.keys(transformedPageMetafileMap).map((pageId) => [
        pageId,
        resolveSiteDevToolsBuildReportPageContext({
          cleanUrls,
          pageId,
          pageResolver,
          srcDir,
          wrapBaseUrl,
        }),
      ]),
    );
    const pageIdByNormalizedMarkdownModuleId = new Map<string, string>(
      Object.entries(pageContexts).map(([pageId, pageContext]) => [
        pageContext.filePath,
        pageId,
      ]),
    );

    const transformPageHtml = writeSpaSyncRenderedPageClientChunks({
      clientRuntimeFileName: fileName,
      config,
      framework,
      getPageMetafile(markdownModuleId) {
        const normalizedMarkdownModuleId = normalizePath(
          markdownModuleId,
        ).replace(/[#?].*$/, '');
        const pagePath = relative(srcDir, normalizedMarkdownModuleId);
        const derivedPageId = getPathnameByPagePath(pagePath, cleanUrls);
        const pageId = transformedPageMetafileMap[derivedPageId]
          ? derivedPageId
          : (pageIdByNormalizedMarkdownModuleId.get(
              normalizedMarkdownModuleId,
            ) ?? derivedPageId);
        return transformedPageMetafileMap[pageId];
      },
      loggerScopeId,
      markdownModuleIdToSpaSyncRenderMap,
      metaChunk: siteConfig.metaChunk,
    });

    if (Object.keys(transformedPageMetafileMap).length > 0) {
      if (siteDevtoolsEnabled) {
        await generateSiteDevToolsAiBuildReports({
          aiConfig: siteDevtools.analysis,
          assetsDir,
          cacheDir,
          loggerScopeId,
          outDir,
          pageContexts,
          pageMetafiles: transformedPageMetafileMap,
          root,
          wrapBaseUrl,
        });
      }

      const pageMetafileArtifacts = createPageMetafileArtifacts({
        assetsDir,
        pageMetafiles: transformedPageMetafileMap,
        wrapBaseUrl,
      });

      for (const pageMetafileAsset of pageMetafileArtifacts.pages) {
        const pageMetafileFilePath = join(
          metafileDir,
          pageMetafileAsset.filePath,
        );
        fs.mkdirSync(dirname(pageMetafileFilePath), { recursive: true });
        fs.writeFileSync(pageMetafileFilePath, pageMetafileAsset.content);
      }

      const pageMetafileManifestFilePath = join(
        metafileDir,
        pageMetafileArtifacts.manifest.filePath,
      );
      fs.mkdirSync(dirname(pageMetafileManifestFilePath), { recursive: true });
      fs.writeFileSync(
        pageMetafileManifestFilePath,
        pageMetafileArtifacts.manifest.content,
      );

      pageMetafileReferences = {
        currentPagePublicPathByHtmlPath: new Map(
          pageMetafileArtifacts.pages.map((pageMetafileAsset) => [
            getHtmlOutputPathByPathname(
              pageMetafileAsset.pathname,
              cleanUrls,
            ).replaceAll('\\', '/'),
            pageMetafileAsset.publicPath,
          ]),
        ),
        indexPublicPath: pageMetafileArtifacts.manifest.publicPath,
      };
    }

    if (pageMetafileReferences) {
      injectPageMetafileReferences({
        ...pageMetafileReferences,
        outDir,
        renderedHtmlPaths,
        transformPageHtml: transformPageHtml ?? undefined,
      });

      Logger.success(
        `Generated hashed page metafile manifest with ${Object.keys(transformedPageMetafileMap).length} ${framework} pages`,
        buildFinalizeElapsed(),
      );
    }
    renderedHtmlPaths.clear();
    await buildEnd?.call(siteConfig, siteConfig);
  };
}
