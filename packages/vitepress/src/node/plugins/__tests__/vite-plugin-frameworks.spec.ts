/**
 * @vitest-environment node
 */
import { REACT_HMR_EVENT_NAMES } from '#shared/constants/react-hmr';
import {
  createEmptyCompilationContainer,
  RenderController,
} from '@docs-islands/core/node/render-controller';
import { transformSSRContainerIntegrationCode } from '@docs-islands/core/node/ssr-container-integration-processor';
import { resetScopedLoggerConfig, setScopedLoggerConfig } from 'logaria/core';
import type { HmrContext, ModuleNode, Plugin, Rollup } from 'vite';
import { build } from 'vite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DIRNAME_VARIABLE_INJECTION_PLUGIN_NAME } from '../../constants/plugins/plugin-names';
import type { RenderingFrameworkParserManager } from '../../core/framework-parser';
import type { RenderingModuleResolution } from '../../core/module-resolution';
import { createDirnameVarInjectionPlugin } from '../vite-plugin-dirname-var-injection';
import { createFrameworkComponentHmrPlugin } from '../vite-plugin-framework-component-hmr';
import { createFrameworkMarkdownHmrPlugin } from '../vite-plugin-framework-markdown-hmr';
import { createFrameworkSpaSyncPlugin } from '../vite-plugin-framework-spa-sync';

const mockSuccess = vi.fn();
const moduleUrl = (code: string) =>
  `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;

vi.mock('../../logger', () => ({
  getVitePressGroupLogger: () => ({
    debug: vi.fn(),
    error: vi.fn(),
    info: vi.fn(),
    success: mockSuccess,
    warn: vi.fn(),
  }),
}));

afterEach(() => {
  vi.restoreAllMocks();
  mockSuccess.mockReset();
});

function getHotUpdateHandler(plugin: Plugin) {
  const hook = plugin.handleHotUpdate;

  if (!hook || typeof hook !== 'object' || !('handler' in hook)) {
    throw new Error(`Plugin ${plugin.name} does not expose handleHotUpdate`);
  }

  return hook.handler;
}

function callTransform(plugin: Plugin, code: string, id: string) {
  const hook = plugin.transform;

  if (!hook) {
    return null;
  }

  return typeof hook === 'function'
    ? hook.call({} as never, code, id)
    : hook.handler.call({} as never, code, id);
}

describe('node/plugins', () => {
  it('injects dirname references through the shared Vite transform plugin', () => {
    const plugin = createDirnameVarInjectionPlugin({
      name: DIRNAME_VARIABLE_INJECTION_PLUGIN_NAME,
      variableName: '__DIRNAME__',
    });

    const result = callTransform(
      plugin,
      'export const dir = __DIRNAME__;',
      '/workspace/src/demo.ts',
    );

    expect(result).toBe('export const dir = "/workspace/src";');
  });

  it('completes an ordinary Markdown update without waiting for a future compilation', async () => {
    const renderController = new RenderController();
    const plugin = createFrameworkMarkdownHmrPlugin({
      framework: 'react',
      frameworkParserManager: {
        transformMarkdown: async (code: string) => ({ code, map: null }),
      } as unknown as RenderingFrameworkParserManager,
      loggerScopeId: 'test-logger-scope',
      name: 'test:markdown-hmr',
      renderController,
      resolution: {
        createRuntimeResolver: () => ({}),
      } as unknown as RenderingModuleResolution,
      siteConfig: { srcDir: '/docs' } as never,
      wsEvent: REACT_HMR_EVENT_NAMES.markdownPrepare,
    });
    const ctx = {
      file: '/docs/guide.md',
      modules: [],
      read: async () => '# Plain Markdown',
      server: {
        pluginContainer: { resolveId: vi.fn() },
        ws: { send: vi.fn() },
      },
    } as unknown as HmrContext;
    await expect(getHotUpdateHandler(plugin)(ctx)).resolves.toBe(ctx.modules);
    expect(
      renderController.hasCompilationContainerByMarkdownModuleId(
        'react',
        ctx.file,
      ),
    ).toBe(false);
    expect(ctx.server.ws.send).not.toHaveBeenCalled();
  });

  it('reuses the shared markdown HMR plugin to refresh framework import state', async () => {
    const framework = 'react';
    const renderController = new RenderController();
    const markdownModuleId = '/workspace/docs/page.md';
    renderController.setCompilationContainer(framework, markdownModuleId, {
      ...createEmptyCompilationContainer(),
      importsByLocalName: new Map([
        [
          'OldCard',
          {
            identifier: '/workspace/docs/components/OldCard.tsx',
            importedName: 'default',
          },
        ],
      ]),
    });

    const frameworkParserManager = {
      transformMarkdown: vi.fn(async () => {
        renderController.setCompilationContainer(framework, markdownModuleId, {
          ...createEmptyCompilationContainer(),
          importsByLocalName: new Map([
            [
              'NewCard',
              {
                identifier: '/workspace/docs/components/NewCard.tsx',
                importedName: 'default',
              },
            ],
          ]),
        });

        return {
          code: '# transformed',
          map: null,
        };
      }),
    } as unknown as RenderingFrameworkParserManager;
    const resolution = {
      createRuntimeResolver: vi.fn(() => ({})),
    } as unknown as RenderingModuleResolution;

    const plugin = createFrameworkMarkdownHmrPlugin({
      framework,
      frameworkParserManager,
      loggerScopeId: 'test-logger-scope',
      name: 'test:framework-markdown-hmr',
      renderController,
      resolution,
      siteConfig: {
        srcDir: '/workspace/docs',
      } as never,
      wsEvent: REACT_HMR_EVENT_NAMES.markdownPrepare,
    });
    const send = vi.fn();
    const ctx = {
      file: markdownModuleId,
      modules: [],
      read: vi.fn(async () => '# source'),
      server: {
        pluginContainer: {
          resolveId: vi.fn(),
        },
        ws: {
          send,
        },
      },
    } as unknown as HmrContext;

    await getHotUpdateHandler(plugin)(ctx);

    expect(mockSuccess).toHaveBeenCalledWith(
      '/page.md changed, container script content will be re-parsed...',
      expect.objectContaining({
        elapsedTimeMs: expect.any(Number),
      }),
    );
    expect(send).toHaveBeenCalledWith({
      type: 'custom',
      event: REACT_HMR_EVENT_NAMES.markdownPrepare,
      data: {
        updates: {
          NewCard: {
            path: '/components/NewCard.tsx',
            importedName: 'default',
            sourcePath: '/workspace/docs/components/NewCard.tsx',
          },
        },
        missingImports: ['OldCard'],
      },
    });
    await expect(ctx.read()).resolves.toBe('# transformed');
  });

  it('reuses the shared component HMR plugin to broadcast page-scoped updates', async () => {
    const framework = 'react';
    const renderController = new RenderController();
    renderController.setCompilationContainer(
      framework,
      '/workspace/docs/page.md',
      {
        ...createEmptyCompilationContainer(),
        importsByLocalName: new Map([
          [
            'FastCard',
            {
              identifier: '/workspace/docs/components/FastCard.tsx',
              importedName: 'default',
            },
          ],
          [
            'ServerCard',
            {
              identifier: '/workspace/docs/components/ServerCard.tsx',
              importedName: 'default',
            },
          ],
        ]),
        ssrOnlyComponentNames: new Set(['ServerCard']),
      },
    );

    const resolution = {
      createRuntimeResolver: vi.fn(() => ({
        resolveDocumentModuleIdToPagePath: vi
          .fn()
          .mockResolvedValue('/docs/guide/page'),
      })),
    } as unknown as RenderingModuleResolution;

    const plugin = createFrameworkComponentHmrPlugin({
      fastRefreshEvent: 'framework-fast-refresh',
      framework,
      name: 'test:framework-component-hmr',
      renderController,
      resolution,
      siteConfig: {
        base: '/docs/',
      } as never,
      ssrOnlyEvent: 'framework-ssr-only',
    });
    const fastModule = {
      id: '/workspace/docs/components/FastCard.tsx',
      importers: new Set<ModuleNode>(),
    } as ModuleNode;
    const serverOnlyModule = {
      id: '/workspace/docs/components/ServerCard.tsx',
      importers: new Set<ModuleNode>(),
    } as ModuleNode;
    const send = vi.fn();
    const ctx = {
      file: '/workspace/docs/components/FastCard.tsx',
      modules: [fastModule, serverOnlyModule],
      server: {
        pluginContainer: {
          resolveId: vi.fn(),
        },
        ws: {
          send,
        },
      },
    } as unknown as HmrContext;

    const result = await getHotUpdateHandler(plugin)(ctx);

    expect(send).toHaveBeenNthCalledWith(1, {
      type: 'custom',
      event: 'framework-fast-refresh',
      data: {
        updates: {
          '/guide/page': [
            {
              componentName: 'FastCard',
              importedName: 'FastCard',
              sourcePath: '/workspace/docs/components/FastCard.tsx',
            },
          ],
        },
      },
    });
    expect(send).toHaveBeenNthCalledWith(2, {
      type: 'custom',
      event: 'framework-ssr-only',
      data: {
        updates: {
          '/guide/page': [
            {
              componentName: 'ServerCard',
              importedName: 'ServerCard',
              sourcePath: '/workspace/docs/components/ServerCard.tsx',
            },
          ],
        },
      },
    });
    expect(result).toEqual([fastModule]);
  });

  it('waits for ordered blocking CSS on every import of a cached page', async ({
    onTestFinished,
  }) => {
    setScopedLoggerConfig('test:spa-sync', {});
    onTestFinished(() => resetScopedLoggerConfig('test:spa-sync'));
    const entry = '/virtual/client-entry.js';
    const bundle = await build({
      configFile: false,
      logLevel: 'silent',
      build: {
        write: false,
        rollupOptions: {
          input: { app: entry },
          preserveEntrySignatures: 'strict',
        },
      },
      plugins: [
        {
          name: 'test:page-import',
          resolveId: (id) => (id === entry ? entry : null),
          load: (id) =>
            id === entry ? 'export const load = file => import(file)' : null,
        },
        createFrameworkSpaSyncPlugin({
          framework: 'react',
          isTrackedChunk: (
            name,
            chunk,
          ): chunk is Rollup.OutputChunk & {
            facadeModuleId: string;
          } => name.endsWith('.md.js') && chunk.type === 'chunk',
          name: 'test:spa-sync',
          renderController: new RenderController(),
        }),
      ],
    });
    if (!('output' in bundle)) throw new Error('Expected an ESM bundle');
    const runtime = moduleUrl(`
      export const calls = [];
      export async function __CSS_LOADING_RUNTIME__(urls) {
        await new Promise(resolve => setTimeout(resolve, 0));
        calls.push(urls);
      }
    `);
    const { code } = transformSSRContainerIntegrationCode(
      `export default () => createVNode("div", {
        "__render_id__": "card",
        "__render_component__": "Card",
        "__render_directive__": "ssr:only",
        "__spa_sync_render__": "true"
      });`,
      () => ({
        clientRuntimeFileName: 'runtime.js',
        ssrCssBundlePaths: new Set(['/red.css', '/blue.css']),
        ssrHtml: '<span>Card</span>',
      }),
      'test:spa-sync',
      ['/blue.css', '/async.css', '/red.css'],
    );
    const page = moduleUrl(code.replace('./chunks/runtime.js', runtime));
    const { load } = await import(moduleUrl(bundle.output[0].code));
    const { calls } = await import(runtime);
    const first = await load(page);
    expect(calls).toEqual([['/blue.css', '/red.css']]);
    await expect(load(page)).resolves.toBe(first);
    const superseded = load(page);
    const plain = load(moduleUrl('export default "plain"'));
    await expect(plain).resolves.toMatchObject({ default: 'plain' });
    await expect(superseded).resolves.toBe(first);
    expect(calls).toEqual([
      ['/blue.css', '/red.css'],
      ['/blue.css', '/red.css'],
    ]);
  });

  it('marks a page chunk imported by another page for URL preservation', async () => {
    const renderController = new RenderController();
    const plugin = createFrameworkSpaSyncPlugin({
      framework: 'react',
      isTrackedChunk(
        name,
        chunk,
      ): chunk is Rollup.OutputChunk & { facadeModuleId: string } {
        return name === 'assets/page.js' && chunk.type === 'chunk';
      },
      name: 'test:framework-spa-sync',
      renderController,
    });

    const pageId = '/workspace/docs/page.md';
    const parentId = '/workspace/docs/parent.md';
    const bundle = await build({
      configFile: false,
      logLevel: 'silent',
      build: {
        write: false,
        rollupOptions: {
          input: { page: pageId, parent: parentId },
          output: { entryFileNames: 'assets/[name].js' },
          preserveEntrySignatures: 'strict',
        },
      },
      plugins: [
        {
          name: 'test:cross-page-import',
          resolveId: (id) => (id === pageId || id === parentId ? id : null),
          load(id) {
            if (id === pageId) return 'export const label = "page"';
            if (id === parentId) return `export { label } from "${pageId}"`;
            return null;
          },
        },
        plugin,
      ],
    });
    if (!('output' in bundle)) throw new Error('Expected an ESM bundle');
    const page = bundle.output.find(
      (entry) => entry.fileName === 'assets/page.js',
    );
    if (page?.type !== 'chunk') throw new Error('Expected the page chunk');

    expect(
      renderController.getClientChunkByFacadeModuleId('react', pageId),
    ).toEqual({
      outputPath: 'assets/page.js',
      code: page.code,
      isImported: true,
    });
  });
});
