import { pkgExists } from '@docs-islands/utils/general';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { normalizePath, type Plugin } from 'vite';
import { SITE_DEVTOOLS_OPTIONAL_DEPENDENCY_BOOTSTRAP_PLUGIN_NAME } from '../constants/core/plugin-names';
import { resolveDependencyResolutionBase } from '../core/dependency-resolution';

interface ResolveOptionalDependencyFallbackPathOptions {
  builtRelativePath?: string;
  searchStartDir?: string;
  sourceRelativePath: string;
}

const optionalDependencySearchStartDir = path.dirname(
  fileURLToPath(import.meta.url),
);

function findNearestPackageRoot(searchStartDir: string): string | undefined {
  let currentDir = searchStartDir;

  while (true) {
    if (fs.existsSync(path.join(currentDir, 'package.json'))) {
      return currentDir;
    }

    const parentDir = path.dirname(currentDir);
    if (parentDir === currentDir) {
      return undefined;
    }

    currentDir = parentDir;
  }
}

export function resolveSiteDevToolsOptionalDependencyFallbackPath({
  builtRelativePath,
  searchStartDir = optionalDependencySearchStartDir,
  sourceRelativePath,
}: ResolveOptionalDependencyFallbackPathOptions): string {
  const packageRoot = findNearestPackageRoot(searchStartDir);

  if (!packageRoot) {
    return fileURLToPath(new URL(sourceRelativePath, import.meta.url));
  }

  if (builtRelativePath) {
    const builtPath = path.join(packageRoot, builtRelativePath);

    if (fs.existsSync(builtPath)) {
      return builtPath;
    }
  }

  return path.join(packageRoot, sourceRelativePath);
}

const themeDirectory = normalizePath(
  resolveSiteDevToolsOptionalDependencyFallbackPath({
    sourceRelativePath: 'theme',
  }),
);
const builtThemeDirectory = normalizePath(
  path.resolve(themeDirectory, '../dist/theme'),
);

const isSiteDevToolsModule = (id: string) => {
  const normalizedId = normalizePath(id);
  return (
    normalizedId.startsWith(`${themeDirectory}/`) ||
    normalizedId.startsWith(`${builtThemeDirectory}/`)
  );
};

const fallbackModules = new Map(
  [
    ['vue-json-pretty', 'vue-json-pretty'],
    ['vue-json-pretty/lib/styles.css', 'empty.css'],
    ['prettier/standalone', 'prettier-standalone'],
    ['prettier/plugins/babel', 'prettier-plugin'],
    ['prettier/plugins/estree', 'prettier-plugin'],
    ['prettier/plugins/html', 'prettier-plugin'],
    ['prettier/plugins/markdown', 'prettier-plugin'],
    ['prettier/plugins/postcss', 'prettier-plugin'],
    ['prettier/plugins/yaml', 'prettier-plugin'],
    ['shiki', 'shiki'],
  ].map(([specifier, file]) => {
    const base = `theme/optional-deps/${file}`;
    const replacement = file.endsWith('.css')
      ? normalizePath(path.join(themeDirectory, 'optional-deps', file))
      : normalizePath(
          resolveSiteDevToolsOptionalDependencyFallbackPath({
            builtRelativePath: `${base}.mjs`,
            sourceRelativePath: `${base}.ts`,
          }),
        );
    return [specifier, replacement] as const;
  }),
);

function createSiteDevToolsWorkerPlugin(
  resolveId: Plugin['resolveId'],
): Plugin {
  let isConsoleWorker = false;
  return {
    name: 'docs-islands:vitepress:site-devtools-worker',
    enforce: 'pre',
    resolveId,
    buildStart({ input }) {
      isConsoleWorker = Object.values(input).some((entry) =>
        isSiteDevToolsModule(entry),
      );
    },
    outputOptions(options) {
      return isConsoleWorker ? { ...options, format: 'es' } : null;
    },
  };
}

export function createSiteDevToolsBuildPlugin(): Plugin {
  let resolutionBase: string;
  const resolveId = (id: string, importer?: string) => {
    const fallback = fallbackModules.get(id);
    if (!fallback || !importer || !isSiteDevToolsModule(importer)) return null;

    return pkgExists(id.split('/')[0], resolutionBase) ? null : fallback;
  };

  return {
    name: SITE_DEVTOOLS_OPTIONAL_DEPENDENCY_BOOTSTRAP_PLUGIN_NAME,
    enforce: 'pre',
    resolveId,
    config: {
      order: 'post',
      handler(config) {
        resolutionBase = resolveDependencyResolutionBase(
          config.vitepress?.root ?? config.root ?? process.cwd(),
        );
        const userPlugins = config.worker?.plugins;
        return {
          worker: {
            plugins: () => [
              ...(typeof userPlugins === 'function'
                ? userPlugins()
                : (userPlugins ?? [])),
              createSiteDevToolsWorkerPlugin(resolveId),
            ],
          },
        };
      },
    },
  };
}
