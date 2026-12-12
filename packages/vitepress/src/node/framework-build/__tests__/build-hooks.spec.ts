/**
 * @vitest-environment node
 */
import type {
  ComponentBundleInfo,
  UsedSnippetContainerType,
} from '#dep-types/component';
import type { PageBuildMetrics } from '#dep-types/page';
import type { ConfigType } from '#dep-types/utils';
import {
  createEmptyCompilationContainer,
  RenderController,
} from '@docs-islands/core/node/render-controller';
import { RENDER_STRATEGY_CONSTANTS } from '@docs-islands/core/shared/constants/render-strategy';
import { load } from 'cheerio';
import { resetScopedLoggerConfig, setScopedLoggerConfig } from 'logaria/core';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'pathe';
import type { SiteConfig, UserConfig } from 'vitepress';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRenderingModuleResolution } from '../../core/module-resolution';
import type { UIFrameworkBuildAdapter } from '../adapter';
import { registerUIFrameworkBuildHooks } from '../build-hooks';

const mocks = vi.hoisted(() => ({
  bundleBrowser: vi.fn(),
  bundleSSR: vi.fn(),
}));

vi.mock('../bundleUIComponentsForSSR', () => ({
  bundleUIComponentsForSSR: mocks.bundleSSR,
}));

vi.mock('../bundleUIComponentsForBrowser', () => ({
  bundleUIComponentsForBrowser: mocks.bundleBrowser,
}));

vi.mock('../shared-client-runtime', () => ({
  getSharedClientRuntimeMetafile: async () => ({
    content: 'export {}',
    fileName: 'shared.js',
  }),
}));

const TEST_LOGGER_SCOPE_ID = 'build-hooks-test-scope';
const markdownModuleId = '/project/docs/guide/page.md';
const htmlId = '/project/docs/.vitepress/dist/guide/page.html';

const createConfig = (): ConfigType =>
  ({
    assetsDir: 'assets',
    base: '/',
    cacheDir: '/project/docs/.vitepress/cache',
    cleanUrls: false,
    mpa: false,
    outDir: '/project/docs/.vitepress/dist',
    publicDir: '/project/docs/public',
    root: '/project/docs',
    siteDevtools: {},
    srcDir: '/project/docs',
    wrapBaseUrl: (value: string) => value,
  }) as ConfigType;

const createAdapter = (): UIFrameworkBuildAdapter => ({
  browserBundlerPlugins: () => [],
  clientEntryImportName: () => 'clientEntry',
  clientEntryModule: () => '/virtual/client-entry',
  createClientLoaderModuleSource: () => '',
  framework: 'react',
  renderToString: async () => '<div>unused</div>',
  ssrBundlerPlugins: () => [],
});

const createResolution = () =>
  ({
    createStaticResolver: () => ({
      resolvePagePathToDocumentModuleId: () => markdownModuleId,
    }),
  }) as any;

const createRenderController = () => {
  const renderController = new RenderController<PageBuildMetrics>();
  const compilationContainer = createEmptyCompilationContainer();

  compilationContainer.importsByLocalName.set('Demo', {
    identifier: '/project/docs/components/Demo.tsx',
    importedName: 'default',
  });
  renderController.setCompilationContainer(
    'react',
    markdownModuleId,
    compilationContainer,
  );

  return renderController;
};

const createHtml = (renderDirective: string) => `
<html>
  <head></head>
  <body>
    <div
      ${RENDER_STRATEGY_CONSTANTS.renderId.toLowerCase()}="demo-render-id"
      ${RENDER_STRATEGY_CONSTANTS.renderDirective.toLowerCase()}="${renderDirective}"
      ${RENDER_STRATEGY_CONSTANTS.renderComponent.toLowerCase()}="Demo"
      ${RENDER_STRATEGY_CONSTANTS.renderWithSpaSync.toLowerCase()}="true"
    ></div>
  </body>
</html>
`;

const runTransformHtml = async (
  renderDirective: string,
  renderController = createRenderController(),
) => {
  const vitepressConfig: any = {};

  registerUIFrameworkBuildHooks(
    vitepressConfig,
    createConfig(),
    createResolution(),
    renderController,
    {
      adapter: createAdapter(),
      loggerScopeId: TEST_LOGGER_SCOPE_ID,
      siteDevtoolsEnabled: false,
    },
  );

  return vitepressConfig.transformHtml(createHtml(renderDirective), htmlId, {
    page: 'guide/page.md',
    siteConfig: {},
  });
};

beforeEach(() => {
  mocks.bundleBrowser.mockReset();
  mocks.bundleSSR.mockReset();
  setScopedLoggerConfig(TEST_LOGGER_SCOPE_ID, {});
});

afterEach(() => {
  resetScopedLoggerConfig(TEST_LOGGER_SCOPE_ID);
});

describe('registerUIFrameworkBuildHooks', () => {
  it.each([
    ['guide/page.md', '/', false],
    ['guide/page.md', '/guide/', true],
    ['guide/index.md', '/guide/', false],
  ] as const)(
    'renders %s under %s with cleanUrls=%s',
    async (page, base, cleanUrls) => {
      const config = createConfig();
      config.base = base;
      config.cleanUrls = cleanUrls;
      config.wrapBaseUrl = (path) => join(base, path);
      const site: UserConfig = {};
      const source = 'guide/page.md';
      const siteConfig = {
        pages: [source],
        rewrites: { inv: { [page]: source }, map: { [source]: page } },
        site: { base, cleanUrls },
        srcDir: config.srcDir,
      };
      registerUIFrameworkBuildHooks(
        site,
        config,
        createRenderingModuleResolution(() => TEST_LOGGER_SCOPE_ID),
        createRenderController(),
        {
          adapter: createAdapter(),
          loggerScopeId: TEST_LOGGER_SCOPE_ID,
          siteDevtoolsEnabled: false,
        },
      );
      mocks.bundleSSR.mockResolvedValue({
        renderedComponents: new Map([
          ['demo-render-id', '<button>Ready</button>'],
        ]),
      });
      mocks.bundleBrowser.mockResolvedValue({
        buildMetrics: { components: [], loader: null, ssrInject: null },
        cssBundlePaths: [],
        loaderScript: '/assets/loader.js',
        modulePreloads: [],
      });
      const output = await site.transformHtml!(
        createHtml('client:load'),
        htmlId,
        {
          page,
          siteConfig,
        } as never,
      );
      expect(output).toContain('<button>Ready</button>');
      expect(output).toContain(`src="${base}assets/loader.js"`);
    },
  );

  it('preserves HTML on a void transform and awaits the original build check after emitting assets', async ({
    onTestFinished,
  }) => {
    const config = createConfig();
    config.outDir = fs.mkdtempSync(join(tmpdir(), 'islands-build-'));
    onTestFinished(() =>
      fs.rmSync(config.outDir, { recursive: true, force: true }),
    );
    const siteConfig = { outDir: config.outDir } as SiteConfig;
    const htmlPath = join(config.outDir, 'index.html');
    const publicPath = join(config.outDir, 'demo.html');
    const demo = '<!doctype html><title>Demo</title>';
    const site: UserConfig = {
      transformHtml: async () => {},
      async buildEnd(resolved) {
        const html = await fs.promises.readFile(
          join(resolved.outDir, 'index.html'),
          'utf8',
        );
        expect(html).toContain('page-metafiles/manifest.');
        expect(fs.readFileSync(publicPath, 'utf8')).toBe(demo);
        throw new Error('failed site check');
      },
    };
    const controller = new RenderController<PageBuildMetrics>();
    controller.setPageMetafile('guide/page.md', {
      cssBundlePaths: [],
      loaderScript: '/assets/loader.js',
      modulePreloads: [],
      ssrInjectScript: '',
    });
    registerUIFrameworkBuildHooks(
      site,
      config,
      createResolution(),
      controller,
      {
        adapter: createAdapter(),
        loggerScopeId: TEST_LOGGER_SCOPE_ID,
        siteDevtoolsEnabled: false,
      },
    );
    const html =
      '<!DOCTYPE html><html><head></head><body>Original</body></html>';
    const transformed = await site.transformHtml!(html, htmlPath, {
      page: 'index.md',
      siteConfig,
    } as never);
    expect(transformed).toBe(html);
    fs.writeFileSync(htmlPath, html);
    fs.writeFileSync(publicPath, demo);
    await expect(site.buildEnd!(siteConfig)).rejects.toThrow(
      'failed site check',
    );
  });

  it('finishes a Markdown-only MPA without an existing chunks directory', async ({
    onTestFinished,
  }) => {
    const config = createConfig();
    config.mpa = true;
    config.outDir = fs.mkdtempSync(join(tmpdir(), 'islands-mpa-'));
    onTestFinished(() =>
      fs.rmSync(config.outDir, { recursive: true, force: true }),
    );
    const site: UserConfig = {};
    registerUIFrameworkBuildHooks(
      site,
      config,
      createResolution(),
      new RenderController(),
      {
        adapter: createAdapter(),
        loggerScopeId: TEST_LOGGER_SCOPE_ID,
        siteDevtoolsEnabled: false,
      },
    );
    await expect(
      site.buildEnd!({ outDir: config.outDir } as SiteConfig),
    ).resolves.toBeUndefined();
  });

  it('renders each occurrence of one template with its own props and stable ID', async () => {
    const controller = createRenderController();
    const templateId = '12345678';
    controller.setUsedSnippetContainer(
      'react',
      markdownModuleId,
      new Map([
        [
          templateId,
          {
            props: new Map(),
            renderComponent: 'Demo',
            renderDirective: 'ssr:only',
            renderId: templateId,
            useSpaSyncRender: true,
          },
        ],
      ]),
    );
    const site: UserConfig = {};
    registerUIFrameworkBuildHooks(
      site,
      createConfig(),
      createResolution(),
      controller,
      {
        adapter: createAdapter(),
        loggerScopeId: TEST_LOGGER_SCOPE_ID,
        siteDevtoolsEnabled: false,
      },
    );
    mocks.bundleSSR.mockImplementation(
      (
        _config: ConfigType,
        [component]: ComponentBundleInfo[],
        snippets: Map<string, UsedSnippetContainerType>,
      ) => {
        const renderedComponents = new Map<string, string>();
        for (const renderId of component.pendingRenderIds) {
          const snippet = snippets.get(renderId)!;
          snippet.ssrHtml = `<b>${snippet.props.get('value')}</b>`;
          renderedComponents.set(renderId, snippet.ssrHtml);
        }
        return { renderedComponents };
      },
    );
    mocks.bundleBrowser.mockResolvedValue({
      buildMetrics: { components: [], loader: null, ssrInject: null },
      cssBundlePaths: [],
      loaderScript: '',
      modulePreloads: [],
    });
    const values = ['apple', 'pear', 'mango'];
    const source = values
      .map(
        (value) =>
          `<div __render_id__="${templateId}" __render_directive__="ssr:only" __render_component__="Demo" __spa_sync_render__="true" value="${value}"></div>`,
      )
      .join('');
    const render = async () => {
      const html = await site.transformHtml!(source, htmlId, {
        page: 'guide/page.md',
        siteConfig: {},
      } as never);
      const page = load(String(html));
      expect(
        page('b')
          .toArray()
          .map((element) => page(element).text()),
      ).toEqual(values);
      return page('[__render_id__]')
        .toArray()
        .map((element) => page(element).attr('__render_id__'));
    };
    const ids = await render();
    expect(new Set(ids).size).toBe(3);
    await expect(render()).resolves.toEqual(ids);
  });

  it('rethrows SSR bundle failures from transformHtml', async () => {
    mocks.bundleSSR.mockRejectedValueOnce(new Error('ssr exploded'));

    await expect(runTransformHtml('ssr:only')).rejects.toThrow('ssr exploded');
    expect(mocks.bundleBrowser).not.toHaveBeenCalled();
  });

  it('rethrows browser bundle failures from transformHtml', async () => {
    mocks.bundleBrowser.mockRejectedValueOnce(new Error('browser exploded'));

    await expect(runTransformHtml('client:only')).rejects.toThrow(
      'browser exploded',
    );
  });
});
