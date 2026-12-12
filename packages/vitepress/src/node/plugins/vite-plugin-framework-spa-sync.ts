import type { RenderController } from '@docs-islands/core/node/render-controller';
import { PAGE_CSS_LOADER } from '@docs-islands/core/shared/constants/runtime';
import MagicString from 'magic-string';
import type { Plugin, Rollup } from 'vite';

const pageLoader = '__DOCS_ISLANDS_LOAD_PAGE__';

export function createFrameworkSpaSyncPlugin({
  framework,
  isTrackedChunk,
  name,
  renderController,
}: {
  framework: string;
  isTrackedChunk: (
    name: string,
    chunk: Rollup.OutputAsset | Rollup.OutputChunk,
  ) => chunk is Rollup.OutputChunk & { facadeModuleId: string };
  name: string;
  renderController: RenderController;
}): Plugin {
  let ssr = false;

  return {
    name,
    enforce: 'post',
    apply: 'build',
    configResolved(config) {
      ssr = Boolean(config.build.ssr);
    },
    renderDynamicImport({ chunk, format, moduleId, targetModuleId }) {
      if (
        ssr ||
        format !== 'es' ||
        targetModuleId !== null ||
        !chunk.isEntry ||
        chunk.name !== 'app' ||
        chunk.facadeModuleId !== moduleId
      ) {
        return null;
      }
      return {
        left: `${pageLoader}(import(`,
        right: '))',
      };
    },
    renderChunk(code, chunk, options) {
      if (
        ssr ||
        !chunk.isEntry ||
        chunk.name !== 'app' ||
        !code.includes(pageLoader)
      ) {
        return null;
      }
      const source = new MagicString(code);
      source.prepend(`
let __DOCS_ISLANDS_PENDING_PAGE__;
async function ${pageLoader}(request) {
  __DOCS_ISLANDS_PENDING_PAGE__ = request;
  const page = await request;
  if (__DOCS_ISLANDS_PENDING_PAGE__ === request) {
    await page.${PAGE_CSS_LOADER}?.();
  }
  return page;
}
`);
      return {
        code: source.toString(),
        map: options.sourcemap ? source.generateMap({ hires: true }) : null,
      };
    },
    generateBundle(_, bundles) {
      if (ssr) {
        return;
      }

      const imported = new Set<string>();
      for (const chunk of Object.values(bundles)) {
        if (chunk.type !== 'chunk') continue;
        for (const path of chunk.imports) imported.add(path);
        for (const path of chunk.dynamicImports) imported.add(path);
      }

      for (const [name, chunk] of Object.entries(bundles)) {
        if (!isTrackedChunk(name, chunk)) {
          continue;
        }

        renderController.setClientChunkByFacadeModuleId(
          framework,
          chunk.facadeModuleId,
          {
            outputPath: name,
            code: chunk.code,
            isImported: imported.has(name),
          },
        );
      }
    },
  };
}
