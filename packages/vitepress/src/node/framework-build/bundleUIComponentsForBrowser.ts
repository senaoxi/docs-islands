/**
 * Browser bundle orchestration for UI components.
 * This file contains complex build pipeline logic that coordinates Vite bundling,
 * asset processing, and metrics collection. Some functions exceed complexity limits
 * due to the inherent nature of build orchestration.
 */
/* eslint-disable max-lines */
import type {
  ComponentBundleInfo,
  UsedSnippetContainerType,
} from '#dep-types/component';
import type {
  BundleAssetMetric,
  BundleModuleMetric,
  ComponentBuildMetric,
  PageBuildMetrics,
  PageBuildRenderInstanceMetric,
  RuntimeBundleMetric,
  SpaSyncComponentSideEffectMetric,
} from '#dep-types/page';
import type { OutputChunk, RollupOutput } from '#dep-types/rollup';
import type { ConfigType } from '#dep-types/utils';
import { VITEPRESS_BUILD_LOG_GROUPS } from '#shared/constants/log-groups/build';
import { parse, type ParserPlugin } from '@babel/parser';
import { RENDER_STRATEGY_CONSTANTS } from '@docs-islands/core/shared/constants/render-strategy';
import { isNodeLikeBuiltin } from '@docs-islands/utils/builtin';
import { createElapsedTimer, formatErrorMessage } from 'logaria/helper';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { basename, dirname, extname, join, relative } from 'pathe';
import type { InlineConfig } from 'vite';
import { build } from 'vite';
import { createVitePressLoggerFacadePlugin } from '../core/vite-plugin-logger-facade';
import { createLoggerTreeShakingPlugin } from '../core/vite-plugin-logger-tree-shaking';
import { getVitePressGroupLogger } from '../logger';
import type {
  UIFrameworkBuildAdapter,
  UIFrameworkClientLoaderEntry,
} from './adapter';
import {
  createComponentEntryModules,
  getComponentGroupKey,
  getOrBuild,
  isGeneratedComponentEntryModule,
  isOutputAsset,
  isOutputChunk,
  resolveSafeOutputPath,
} from './shared';

type BuildOutputMetric = BundleAssetMetric & {
  dynamicImports?: string[];
  imports?: string[];
  modules?: BundleModuleMetric[];
};

interface ViteManifestEntry {
  file?: string;
  src?: string;
}

const getBundleAssetBytes = (source: string | Uint8Array): number =>
  typeof source === 'string' ? Buffer.byteLength(source) : source.byteLength;

const getBundleAssetType = (fileName: string): BuildOutputMetric['type'] => {
  if (fileName.endsWith('.css')) {
    return 'css';
  }

  if (fileName.endsWith('.js') || fileName.endsWith('.mjs')) {
    return 'js';
  }

  return 'asset';
};

const sortBundleMetrics = <T>(
  metrics: Iterable<T>,
  compare: (left: T, right: T) => number,
): T[] => {
  const sortedMetrics = [...metrics];

  // Keep a copied-array sort so emitted package output stays ES2020-compatible.
  // eslint-disable-next-line unicorn/no-array-sort
  return sortedMetrics.sort(compare);
};

const sortBundleAssetMetrics = (
  metrics: Iterable<BundleAssetMetric>,
): BundleAssetMetric[] =>
  sortBundleMetrics(metrics, (left, right) =>
    left.file.localeCompare(right.file),
  );

const aggregateUniqueBundleAssetMetrics = (
  componentBuildMetrics: Iterable<ComponentBuildMetric>,
): BundleAssetMetric[] => {
  const metricsByFile = new Map<string, BundleAssetMetric>();

  for (const componentBuildMetric of componentBuildMetrics) {
    for (const fileMetric of componentBuildMetric.files) {
      const existingMetric = metricsByFile.get(fileMetric.file);

      if (existingMetric) {
        existingMetric.bytes = Math.max(existingMetric.bytes, fileMetric.bytes);
        continue;
      }

      metricsByFile.set(fileMetric.file, { ...fileMetric });
    }
  }

  return sortBundleAssetMetrics(metricsByFile.values());
};

const sortBundleModuleMetrics = (
  metrics: Iterable<BundleModuleMetric>,
): BundleModuleMetric[] =>
  sortBundleMetrics(metrics, (left, right) => {
    if (right.bytes !== left.bytes) {
      return right.bytes - left.bytes;
    }

    if (left.file !== right.file) {
      return left.file.localeCompare(right.file);
    }

    return left.id.localeCompare(right.id);
  });

const writeDebugSourceAsset = ({
  assetsDir,
  sourcePath,
  outDir,
  sourceAssetCache,
}: {
  assetsDir: string;
  sourcePath: string;
  outDir: string;
  sourceAssetCache: Map<string, string | undefined>;
}): string | undefined => {
  if (sourceAssetCache.has(sourcePath)) {
    return sourceAssetCache.get(sourcePath);
  }

  if (!fs.existsSync(sourcePath) || !fs.statSync(sourcePath).isFile()) {
    sourceAssetCache.set(sourcePath, undefined);
    return undefined;
  }

  const extension = extname(sourcePath) || '.txt';
  const safeBaseName = basename(sourcePath, extension).replaceAll(
    /[^\w.-]/g,
    '_',
  );
  const hash = createHash('sha1').update(sourcePath).digest('hex').slice(0, 8);
  const relativeFileName = join(
    assetsDir,
    'debug-sources',
    `${safeBaseName}.${hash}${extension}`,
  );
  const publicFileName = join('/', relativeFileName);

  try {
    const source = fs.readFileSync(sourcePath, 'utf8');
    const targetPath = resolveSafeOutputPath(outDir, relativeFileName);

    if (!fs.existsSync(dirname(targetPath))) {
      fs.mkdirSync(dirname(targetPath), { recursive: true });
    }

    fs.writeFileSync(targetPath, source);
    sourceAssetCache.set(sourcePath, publicFileName);
    return publicFileName;
  } catch {
    sourceAssetCache.set(sourcePath, undefined);
    return undefined;
  }
};

const stripBundledModuleQuery = (moduleId: string) =>
  moduleId.replace(/[#?].*$/, '');

const STYLE_SOURCE_EXTENSIONS = new Set([
  '.css',
  '.less',
  '.pcss',
  '.postcss',
  '.sass',
  '.scss',
  '.styl',
  '.stylus',
]);
const SCRIPT_SOURCE_EXTENSIONS = new Set([
  '.cjs',
  '.cts',
  '.js',
  '.jsx',
  '.mjs',
  '.mts',
  '.ts',
  '.tsx',
]);
const LOCAL_SOURCE_RESOLVE_EXTENSIONS = [
  ...SCRIPT_SOURCE_EXTENSIONS,
  ...STYLE_SOURCE_EXTENSIONS,
  '.json',
];
const moduleGraphParserPlugins: ParserPlugin[] = [
  'jsx',
  'typescript',
  'importAttributes',
  'decorators-legacy',
  'topLevelAwait',
];

const isStyleSourcePath = (sourcePath: string) =>
  STYLE_SOURCE_EXTENSIONS.has(
    extname(stripBundledModuleQuery(sourcePath)).toLowerCase(),
  );

const isStaticAssetSourcePath = (sourcePath: string) => {
  const extension = extname(stripBundledModuleQuery(sourcePath)).toLowerCase();

  return (
    Boolean(extension) &&
    extension !== '.json' &&
    !STYLE_SOURCE_EXTENSIONS.has(extension) &&
    !SCRIPT_SOURCE_EXTENSIONS.has(extension)
  );
};

const shouldTraverseSourcePath = (sourcePath: string) =>
  SCRIPT_SOURCE_EXTENSIONS.has(
    extname(stripBundledModuleQuery(sourcePath)).toLowerCase(),
  );

const resolveBundledModuleSourcePath = (
  moduleId: string,
): string | undefined => {
  const candidates = [moduleId, stripBundledModuleQuery(moduleId)];

  for (const candidate of candidates) {
    if (!candidate || !fs.existsSync(candidate)) {
      continue;
    }

    if (fs.statSync(candidate).isFile()) {
      return candidate;
    }
  }

  return undefined;
};

const getSourceSizeHint = (sourcePath?: string) => {
  if (!sourcePath || !fs.existsSync(sourcePath)) {
    return 0;
  }

  try {
    return fs.statSync(sourcePath).size;
  } catch {
    return 0;
  }
};

const distributeAssetBytesAcrossModules = (
  totalBytes: number,
  sizeHints: number[],
) => {
  if (sizeHints.length === 0) {
    return [];
  }

  const normalizedSizeHints = sizeHints.some((value) => value > 0)
    ? sizeHints.map((value) => (value > 0 ? value : 1))
    : sizeHints.map(() => 1);
  const totalHints = normalizedSizeHints.reduce((sum, value) => sum + value, 0);

  let allocatedBytes = 0;

  return normalizedSizeHints.map((sizeHint, index) => {
    if (index === normalizedSizeHints.length - 1) {
      return Math.max(totalBytes - allocatedBytes, 0);
    }

    const nextBytes =
      totalHints > 0 ? Math.floor((totalBytes * sizeHint) / totalHints) : 0;
    allocatedBytes += nextBytes;
    return nextBytes;
  });
};

const createBundleModuleMetric = ({
  assetsDir,
  bytes,
  file,
  id,
  outDir,
  sourceAssetCache,
}: {
  assetsDir: string;
  bytes: number;
  file: string;
  id: string;
  outDir: string;
  sourceAssetCache: Map<string, string | undefined>;
}): BundleModuleMetric => {
  const sourcePath = resolveBundledModuleSourcePath(id);

  return {
    bytes,
    file,
    id,
    sourceAssetFile: sourcePath
      ? writeDebugSourceAsset({
          assetsDir,
          outDir,
          sourceAssetCache,
          sourcePath,
        })
      : undefined,
    sourcePath,
  };
};

const getOutputAssetModuleIds = (file: {
  originalFileName?: string | null;
  originalFileNames?: string[];
}) =>
  [
    ...new Set(
      file.originalFileNames?.length
        ? file.originalFileNames
        : file.originalFileName
          ? [file.originalFileName]
          : [],
    ),
  ].filter((value): value is string => Boolean(value));

const resolveManifestModuleId = (rootDir: string, moduleId: string) => {
  const candidates = [
    moduleId,
    join(rootDir, stripBundledModuleQuery(moduleId)),
  ];

  for (const candidate of candidates) {
    const resolvedPath = resolveBundledModuleSourcePath(candidate);

    if (resolvedPath) {
      return resolvedPath;
    }
  }

  return moduleId;
};

const resolveLocalSourceImportPath = (
  importerPath: string,
  importPath: string,
): string | null => {
  const normalizedImportPath = stripBundledModuleQuery(importPath);

  if (
    !normalizedImportPath ||
    normalizedImportPath.startsWith('\0') ||
    (!normalizedImportPath.startsWith('.') &&
      !normalizedImportPath.startsWith('/'))
  ) {
    return null;
  }

  const absoluteBasePath = normalizedImportPath.startsWith('/')
    ? normalizedImportPath
    : join(dirname(importerPath), normalizedImportPath);
  const candidatePaths = extname(absoluteBasePath)
    ? [absoluteBasePath]
    : [
        ...LOCAL_SOURCE_RESOLVE_EXTENSIONS.map(
          (extension) => `${absoluteBasePath}${extension}`,
        ),
        ...LOCAL_SOURCE_RESOLVE_EXTENSIONS.map((extension) =>
          join(absoluteBasePath, `index${extension}`),
        ),
      ];

  for (const candidatePath of candidatePaths) {
    if (!fs.existsSync(candidatePath)) {
      continue;
    }

    if (fs.statSync(candidatePath).isFile()) {
      return candidatePath;
    }
  }

  return null;
};

const collectStyleSourcePathsForModule = async (
  modulePath: string,
  seenPaths = new Set<string>(),
  styleSourcePaths = new Set<string>(),
): Promise<string[]> => {
  const resolvedModulePath = resolveBundledModuleSourcePath(modulePath);

  if (!resolvedModulePath || seenPaths.has(resolvedModulePath)) {
    return [...styleSourcePaths];
  }

  seenPaths.add(resolvedModulePath);

  if (!shouldTraverseSourcePath(resolvedModulePath)) {
    return [...styleSourcePaths];
  }

  let sourceCode = '';
  try {
    sourceCode = fs.readFileSync(resolvedModulePath, 'utf8');
  } catch {
    return [...styleSourcePaths];
  }

  let importPaths: string[] = [];
  try {
    const program = parse(sourceCode, {
      plugins: moduleGraphParserPlugins,
      sourceType: 'module',
    }).program;
    importPaths = program.body.flatMap((statement) => {
      if (
        statement.type === 'ImportDeclaration' &&
        statement.importKind !== 'type'
      ) {
        return [statement.source.value];
      }

      if (
        statement.type === 'ExportAllDeclaration' ||
        statement.type === 'ExportNamedDeclaration'
      ) {
        return statement.source ? [statement.source.value] : [];
      }

      return [];
    });
  } catch {
    return [...styleSourcePaths];
  }

  for (const importPath of importPaths) {
    const resolvedImportPath = resolveLocalSourceImportPath(
      resolvedModulePath,
      importPath,
    );

    if (!resolvedImportPath) {
      continue;
    }

    if (isStyleSourcePath(resolvedImportPath)) {
      styleSourcePaths.add(resolvedImportPath);
      continue;
    }

    if (shouldTraverseSourcePath(resolvedImportPath)) {
      await collectStyleSourcePathsForModule(
        resolvedImportPath,
        seenPaths,
        styleSourcePaths,
      );
    }
  }

  return sortBundleMetrics(styleSourcePaths, (left, right) =>
    left.localeCompare(right),
  );
};

const getOutputAssetModuleIdsByFile = (
  files: RollupOutput['output'],
  rootDir: string,
  isMatchingSourcePath: (sourcePath: string) => boolean,
) => {
  const manifestAsset = files.find(
    (
      file,
    ): file is Extract<RollupOutput['output'][number], { type: 'asset' }> =>
      isOutputAsset(file) &&
      file.fileName.endsWith('manifest.json') &&
      typeof file.source === 'string',
  );
  const moduleIdsByFile = new Map<string, string[]>();

  if (!manifestAsset || typeof manifestAsset.source !== 'string') {
    return moduleIdsByFile;
  }

  try {
    const manifest = JSON.parse(manifestAsset.source) as Record<
      string,
      ViteManifestEntry
    >;

    for (const [key, entry] of Object.entries(manifest)) {
      if (!entry || typeof entry.file !== 'string') {
        continue;
      }

      const rawModuleId =
        typeof entry.src === 'string' && isMatchingSourcePath(entry.src)
          ? entry.src
          : isMatchingSourcePath(key)
            ? key
            : undefined;

      if (!rawModuleId) {
        continue;
      }

      const nextModuleId = resolveManifestModuleId(rootDir, rawModuleId);
      const existingModuleIds = moduleIdsByFile.get(entry.file) ?? [];

      if (!existingModuleIds.includes(nextModuleId)) {
        existingModuleIds.push(nextModuleId);
        moduleIdsByFile.set(entry.file, existingModuleIds);
      }
    }
  } catch {
    return moduleIdsByFile;
  }

  return moduleIdsByFile;
};

const createModuleMetricsForAssetFile = ({
  assetBytes,
  assetsDir,
  moduleIds,
  outDir,
  outputFile,
  sourceAssetCache,
}: {
  assetBytes: number;
  assetsDir: string;
  moduleIds: string[];
  outDir: string;
  outputFile: string;
  sourceAssetCache: Map<string, string | undefined>;
}) => {
  if (moduleIds.length === 0) {
    return [];
  }

  const sizeHints = moduleIds.map((moduleId) =>
    getSourceSizeHint(resolveBundledModuleSourcePath(moduleId)),
  );
  const distributedBytes = distributeAssetBytesAcrossModules(
    assetBytes,
    sizeHints,
  );

  return moduleIds.map((moduleId, index) =>
    createBundleModuleMetric({
      assetsDir,
      bytes: distributedBytes[index] ?? 0,
      file: outputFile,
      id: moduleId,
      outDir,
      sourceAssetCache,
    }),
  );
};

const createCssAssetModuleMetrics = ({
  assetBytes,
  assetsDir,
  file,
  manifestModuleIds,
  outDir,
  sourceAssetCache,
}: {
  assetBytes: number;
  assetsDir: string;
  file: {
    fileName: string;
    originalFileName?: string | null;
    originalFileNames?: string[];
  };
  manifestModuleIds?: string[];
  outDir: string;
  sourceAssetCache: Map<string, string | undefined>;
}) => {
  if (getBundleAssetType(file.fileName) !== 'css') {
    return [];
  }

  const moduleIds = manifestModuleIds?.length
    ? manifestModuleIds
    : getOutputAssetModuleIds(file);

  if (moduleIds.length === 0) {
    return [];
  }

  return createModuleMetricsForAssetFile({
    assetBytes,
    assetsDir,
    moduleIds,
    outDir,
    outputFile: join('/', file.fileName),
    sourceAssetCache,
  }).filter((moduleMetric) =>
    isStyleSourcePath(moduleMetric.sourcePath || moduleMetric.id),
  );
};

const createStaticAssetModuleMetrics = ({
  assetBytes,
  assetsDir,
  file,
  manifestModuleIds,
  outDir,
  sourceAssetCache,
}: {
  assetBytes: number;
  assetsDir: string;
  file: {
    fileName: string;
    originalFileName?: string | null;
    originalFileNames?: string[];
  };
  manifestModuleIds?: string[];
  outDir: string;
  sourceAssetCache: Map<string, string | undefined>;
}) => {
  if (getBundleAssetType(file.fileName) !== 'asset') {
    return [];
  }

  const moduleIds = manifestModuleIds?.length
    ? manifestModuleIds
    : getOutputAssetModuleIds(file);

  if (moduleIds.length === 0) {
    return [];
  }

  return createModuleMetricsForAssetFile({
    assetBytes,
    assetsDir,
    moduleIds,
    outDir,
    outputFile: join('/', file.fileName),
    sourceAssetCache,
  });
};

function collectStaticCssBundles(
  entry: OutputChunk,
  chunks: ReadonlyMap<string, OutputChunk>,
): Set<string> {
  const css = new Set<string>();
  const reachable = new Set([entry]);
  for (const chunk of reachable) {
    for (const file of chunk.viteMetadata?.importedCss ?? []) {
      css.add(join('/', file));
    }
    for (const file of chunk.imports) {
      const dependency = chunks.get(file);
      if (dependency) reachable.add(dependency);
    }
  }
  return css;
}

function collectReferencedJsFiles(
  entryFile: string,
  outputMetricMap: Map<string, BuildOutputMetric>,
  seen = new Set<string>(),
): Set<string> {
  if (seen.has(entryFile)) {
    return seen;
  }

  const currentMetric = outputMetricMap.get(entryFile);
  if (!currentMetric || currentMetric.type !== 'js') {
    return seen;
  }

  seen.add(entryFile);

  for (const importFile of currentMetric.imports ?? []) {
    collectReferencedJsFiles(importFile, outputMetricMap, seen);
  }

  for (const importFile of currentMetric.dynamicImports ?? []) {
    collectReferencedJsFiles(importFile, outputMetricMap, seen);
  }

  return seen;
}

function createRuntimeBundleMetric(
  entryFile: string,
  outputMetricMap: Map<string, BuildOutputMetric>,
): RuntimeBundleMetric | null {
  const files = sortBundleAssetMetrics(
    [...collectReferencedJsFiles(entryFile, outputMetricMap)]
      .map((file) => outputMetricMap.get(file))
      .filter((metric): metric is BuildOutputMetric => Boolean(metric))
      .map(({ bytes, file, type }) => ({ bytes, file, type })),
  );

  if (files.length === 0) {
    return null;
  }

  return {
    entryFile,
    files,
    totalBytes: files.reduce((sum, metric) => sum + metric.bytes, 0),
  };
}

function createSpaSyncBuildEffects(
  usedSnippetContainer: Map<string, UsedSnippetContainerType>,
  outputMetricMap: Map<string, BuildOutputMetric>,
): PageBuildMetrics['spaSyncEffects'] {
  const componentEffectMap = new Map<
    string,
    SpaSyncComponentSideEffectMetric
  >();
  const blockingCssBytes = new Map<string, number>();

  for (const [renderId, usedSnippet] of usedSnippetContainer.entries()) {
    if (
      !usedSnippet.useSpaSyncRender ||
      usedSnippet.renderDirective === 'client:only'
    ) {
      continue;
    }

    const existing =
      componentEffectMap.get(usedSnippet.renderComponent) ??
      ({
        blockingCssBytes: 0,
        blockingCssCount: 0,
        blockingCssFiles: [],
        componentName: usedSnippet.renderComponent,
        embeddedHtmlPatches: [],
        embeddedHtmlBytes: 0,
        renderDirectives: [],
        renderIds: [],
        requiresCssLoadingRuntime: false,
      } satisfies SpaSyncComponentSideEffectMetric);

    existing.renderIds.push(renderId);

    if (!existing.renderDirectives.includes(usedSnippet.renderDirective)) {
      existing.renderDirectives.push(usedSnippet.renderDirective);
      existing.renderDirectives.sort();
    }

    if (usedSnippet.ssrHtml) {
      existing.embeddedHtmlPatches.push({
        bytes: getBundleAssetBytes(usedSnippet.ssrHtml),
        html: usedSnippet.ssrHtml,
        renderId,
      });
      existing.embeddedHtmlBytes += getBundleAssetBytes(usedSnippet.ssrHtml);
    }

    if (usedSnippet.ssrCssBundlePaths?.size) {
      existing.requiresCssLoadingRuntime = true;

      for (const cssFile of usedSnippet.ssrCssBundlePaths) {
        const metric = outputMetricMap.get(cssFile);

        if (!metric || metric.type !== 'css') {
          continue;
        }

        if (
          existing.blockingCssFiles.some((item) => item.file === metric.file)
        ) {
          continue;
        }

        existing.blockingCssFiles.push({
          bytes: metric.bytes,
          file: metric.file,
          type: metric.type,
        });
        blockingCssBytes.set(metric.file, metric.bytes);
        existing.blockingCssBytes += metric.bytes;
      }
    }

    existing.blockingCssFiles = sortBundleAssetMetrics(
      existing.blockingCssFiles,
    );
    existing.blockingCssCount = existing.blockingCssFiles.length;
    existing.embeddedHtmlPatches = sortBundleMetrics(
      existing.embeddedHtmlPatches,
      (left, right) => left.renderId.localeCompare(right.renderId),
    );
    componentEffectMap.set(usedSnippet.renderComponent, existing);
  }

  if (componentEffectMap.size === 0) {
    return null;
  }

  const components = sortBundleMetrics(
    componentEffectMap.values(),
    (left, right) => left.componentName.localeCompare(right.componentName),
  );

  return {
    components,
    enabledComponentCount: components.length,
    enabledRenderCount: components.reduce(
      (sum, component) => sum + component.renderIds.length,
      0,
    ),
    totalBlockingCssBytes: [...blockingCssBytes.values()].reduce(
      (sum, bytes) => sum + bytes,
      0,
    ),
    totalBlockingCssCount: blockingCssBytes.size,
    totalEmbeddedHtmlBytes: components.reduce(
      (sum, component) => sum + component.embeddedHtmlBytes,
      0,
    ),
    usesCssLoadingRuntime: components.some(
      (component) => component.requiresCssLoadingRuntime,
    ),
  };
}

function createRenderInstanceMetrics(
  componentEntries: {
    componentName: string;
    componentPath: string;
  }[],
  srcDir: string,
  usedSnippetContainer: Map<string, UsedSnippetContainerType>,
  outputMetricMap: Map<string, BuildOutputMetric>,
): PageBuildMetrics['renderInstances'] {
  const componentSourcePathByName = new Map(
    componentEntries.map((entry) => [
      entry.componentName,
      relative(srcDir, entry.componentPath),
    ]),
  );
  const renderInstances: PageBuildRenderInstanceMetric[] = [];

  for (const [sequenceIndex, [renderId, usedSnippet]] of [
    ...usedSnippetContainer.entries(),
  ].entries()) {
    const blockingCssFiles = sortBundleAssetMetrics(
      [...(usedSnippet.ssrCssBundlePaths ?? [])]
        .map((cssFile) => outputMetricMap.get(cssFile))
        .filter((metric): metric is BuildOutputMetric =>
          Boolean(metric && metric.type === 'css'),
        )
        .map(({ bytes, file, type }) => ({ bytes, file, type })),
    );
    const blockingCssBytes = blockingCssFiles.reduce(
      (sum, metric) => sum + metric.bytes,
      0,
    );
    const effectiveSpaSyncRender =
      usedSnippet.useSpaSyncRender &&
      usedSnippet.renderDirective !== 'client:only';

    renderInstances.push({
      blockingCssBytes,
      blockingCssCount: blockingCssFiles.length,
      blockingCssFiles,
      componentName: usedSnippet.renderComponent,
      embeddedHtmlBytes: usedSnippet.ssrHtml
        ? getBundleAssetBytes(usedSnippet.ssrHtml)
        : 0,
      renderDirective: usedSnippet.renderDirective,
      renderId,
      sequence: sequenceIndex + 1,
      sourcePath:
        usedSnippet.sourcePath ||
        componentSourcePathByName.get(usedSnippet.renderComponent),
      useSpaSyncRender: effectiveSpaSyncRender,
      usesCssLoadingRuntime:
        effectiveSpaSyncRender && Boolean(usedSnippet.ssrCssBundlePaths?.size),
    });
  }

  return renderInstances;
}

async function bundleRuntimeModuleWithVite(
  config: Pick<
    ConfigType,
    'root' | 'outDir' | 'assetsDir' | 'cacheDir' | 'base'
  >,
  loggerScopeId: string,
  runtimeModule: {
    entryFileBaseName: string;
    source: string;
  },
): Promise<{
  entryFile: string;
  metric: RuntimeBundleMetric | null;
}> {
  const tempEntryDir = join(
    config.cacheDir,
    `${runtimeModule.entryFileBaseName}-entry-${Date.now()}-${Math.random()
      .toString(16)
      .slice(2)}`,
  );
  const tempEntryPath = join(
    tempEntryDir,
    `${runtimeModule.entryFileBaseName}-entry.mjs`,
  );

  fs.mkdirSync(tempEntryDir, { recursive: true });
  fs.writeFileSync(tempEntryPath, runtimeModule.source);

  try {
    const result = (await build({
      root: config.root,
      base: config.base,
      cacheDir: join(config.cacheDir, 'vite-runtime-modules'),
      configFile: false,
      publicDir: false,
      logLevel: 'warn',
      plugins: [
        createVitePressLoggerFacadePlugin(loggerScopeId),
        createLoggerTreeShakingPlugin(loggerScopeId),
      ],
      build: {
        outDir: config.outDir,
        emptyOutDir: false,
        write: false,
        target: 'es2020',
        minify: true,
        rollupOptions: {
          input: tempEntryPath,
          preserveEntrySignatures: 'allow-extension',
          output: {
            format: 'esm',
            assetFileNames: `${config.assetsDir}/${runtimeModule.entryFileBaseName}.[hash].[ext]`,
            entryFileNames: `${config.assetsDir}/${runtimeModule.entryFileBaseName}.[hash].js`,
            chunkFileNames: `${config.assetsDir}/chunks/${runtimeModule.entryFileBaseName}.[hash].js`,
          },
        },
      },
    })) as RollupOutput | RollupOutput[];

    const output = Array.isArray(result) ? result[0] : result;
    if (!output?.output || output.output.length === 0) {
      throw new Error(
        `Expected ${runtimeModule.entryFileBaseName} bundle output`,
      );
    }

    let runtimeScriptRelativePath = '';
    const outputMetricMap = new Map<string, BuildOutputMetric>();

    for (const chunk of output.output) {
      const fullOutputPath = resolveSafeOutputPath(
        config.outDir,
        chunk.fileName,
      );
      if (!fs.existsSync(dirname(fullOutputPath))) {
        fs.mkdirSync(dirname(fullOutputPath), { recursive: true });
      }

      if (isOutputChunk(chunk)) {
        fs.writeFileSync(fullOutputPath, chunk.code);
        const relativePath = join('/', chunk.fileName);
        outputMetricMap.set(relativePath, {
          bytes: Buffer.byteLength(chunk.code),
          dynamicImports: chunk.dynamicImports.map((file) => join('/', file)),
          file: relativePath,
          imports: chunk.imports.map((file) => join('/', file)),
          type: 'js',
        });
        if (chunk.isEntry) {
          runtimeScriptRelativePath = relativePath;
        }
      } else if (isOutputAsset(chunk)) {
        fs.writeFileSync(fullOutputPath, chunk.source);
        const relativePath = join('/', chunk.fileName);
        outputMetricMap.set(relativePath, {
          bytes: getBundleAssetBytes(chunk.source),
          file: relativePath,
          type: getBundleAssetType(chunk.fileName),
        });
      }
    }

    if (!runtimeScriptRelativePath) {
      throw new Error(
        `Failed to locate ${runtimeModule.entryFileBaseName} entry output`,
      );
    }

    return {
      entryFile: runtimeScriptRelativePath,
      metric: createRuntimeBundleMetric(
        runtimeScriptRelativePath,
        outputMetricMap,
      ),
    };
  } finally {
    fs.rmSync(tempEntryDir, { recursive: true, force: true });
  }
}

// This module contains only selectors and rendered HTML. It has no imports
// to resolve or framework code to transform, so emit the ESM entry directly.
function writeSsrInjection(
  { assetsDir, outDir }: ConfigType,
  patches: string[],
): RuntimeBundleMetric | null {
  if (patches.length === 0) return null;

  const code = `export function __SSR_INJECT_CODE__(){let e;${patches.join('')}}\n`;
  const hash = createHash('sha256').update(code).digest('hex').slice(0, 8);
  const fileName = join(assetsDir, `ssr-inject-code.${hash}.js`);
  const output = resolveSafeOutputPath(outDir, fileName);
  fs.mkdirSync(dirname(output), { recursive: true });
  fs.writeFileSync(output, code);
  const entryFile = join('/', fileName);
  const totalBytes = Buffer.byteLength(code);
  return {
    entryFile,
    totalBytes,
    files: [{ file: entryFile, bytes: totalBytes, type: 'js' }],
  };
}

interface BrowserBundleAssets {
  componentBuildMetrics: ComponentBuildMetric[];
  componentEntries: { componentName: string; componentPath: string }[];
  cssBundlePaths: string[];
  modulePreloads: string[];
  preRenderComponentNameToCssBundlePathsMap: Map<string, Set<string>>;
  outputMetricMap: Map<string, BuildOutputMetric>;
  loaderBuildResult: Awaited<ReturnType<typeof bundleRuntimeModuleWithVite>>;
}

export type BrowserBundleCache = Map<string, Promise<BrowserBundleAssets>>;

// Complex build orchestration function that coordinates Vite bundling, asset processing,
// and metrics collection. The complexity is inherent to the build pipeline.
/* eslint-disable max-lines-per-function */
async function buildBrowserAssets(
  config: ConfigType,
  components: ComponentBundleInfo[],
  adapter: UIFrameworkBuildAdapter,
  loggerScopeId: string,
): Promise<BrowserBundleAssets> {
  const { base, srcDir, assetsDir, outDir, wrapBaseUrl, cleanUrls, cacheDir } =
    config;
  const preparedEntryModules = createComponentEntryModules({
    cacheDir,
    components,
    namespace: 'browser',
  });
  const entryNameToComponent = new Map(
    preparedEntryModules.entries.map(({ component, entryName }) => [
      entryName,
      component,
    ]),
  );

  try {
    const sourceAssetCache = new Map<string, string | undefined>();
    const viteConfig: InlineConfig = {
      root: srcDir,
      base,
      build: {
        ssr: false,
        rollupOptions: {
          input: preparedEntryModules.entryPoints,
          preserveEntrySignatures: 'allow-extension',
          external: (id) => {
            /**
             * Components using only the `ssr:only` directive will also go through the client-side build process,
             * so node modules need to be externalized.
             */
            if (isNodeLikeBuiltin(id)) {
              return true;
            }
            return false;
          },
          output: {
            format: 'esm',
            assetFileNames: `${assetsDir}/[name].[hash].[ext]`,
            entryFileNames: `${assetsDir}/[name].[hash].js`,
            chunkFileNames: `${assetsDir}/chunks/[name].[hash].js`,
          },
        },
        write: false,
        target: 'es2020',
        minify: true,
        manifest: true,
        assetsInlineLimit: 4096,
        cssCodeSplit: true,
      },
      plugins: [
        createVitePressLoggerFacadePlugin(loggerScopeId),
        createLoggerTreeShakingPlugin(loggerScopeId),
        ...adapter.browserBundlerPlugins(),
      ],
      logLevel: 'warn',
    };

    const output = await build(viteConfig);
    if (!output || !('output' in output) || !Array.isArray(output.output)) {
      throw new Error('Expected a array output bundle');
    }

    const cssAssetModuleIdsByFile = getOutputAssetModuleIdsByFile(
      output.output,
      srcDir,
      isStyleSourcePath,
    );
    const staticAssetModuleIdsByFile = getOutputAssetModuleIdsByFile(
      output.output,
      srcDir,
      isStaticAssetSourcePath,
    );
    const componentEntries: {
      componentPath: string;
      componentName: string;
      cssBundlePath: string[];
      assetsBundlePath: string[];
      loaderImportedName: UIFrameworkClientLoaderEntry['loaderImportedName'];
      modulePath: string;
      renderDirectives: ComponentBundleInfo['renderDirectives'];
      styleSourcePaths: string[];
    }[] = [];
    const modulePreloads: string[] = [];
    const cssBundlePaths: string[] = [];
    const preRenderComponentNameToCssBundlePathsMap = new Map<
      string,
      Set<string>
    >();
    const outputMetricMap = new Map<string, BuildOutputMetric>();
    const chunks = new Map(
      output.output
        .filter((chunk) => isOutputChunk(chunk))
        .map((chunk) => [chunk.fileName, chunk]),
    );

    for (const chunk of output.output) {
      if (isOutputChunk(chunk) && chunk.isEntry && chunk.facadeModuleId) {
        const clientComponentInfo = entryNameToComponent.get(chunk.name);

        if (!clientComponentInfo) continue;

        const componentModuleRelativePath = join('/', chunk.fileName);

        const publicCssBundlePaths = collectStaticCssBundles(chunk, chunks);

        /**
         * If the rendering component in the current page is NOT only rendered with client:only strategy,
         * it means that the rendering component needs server-side pre-rendering or other strategies.
         */
        if (
          !clientComponentInfo.renderDirectives.has('client:only') ||
          clientComponentInfo.renderDirectives.size > 1
        ) {
          preRenderComponentNameToCssBundlePathsMap.set(
            clientComponentInfo.componentName,
            publicCssBundlePaths,
          );
        }

        /**
         * If the component is ssr:only and the only directive is ssr:only,
         * At this time, we don't need to inject client code.
         */
        if (
          clientComponentInfo.renderDirectives.has('ssr:only') &&
          clientComponentInfo.renderDirectives.size === 1
        ) {
          continue;
        }

        const importedAssets = [...(chunk.viteMetadata?.importedAssets ?? [])];
        const publicAssetsBundlePaths = importedAssets.map((asset) =>
          join('/', asset),
        );
        const styleSourcePaths = await collectStyleSourcePathsForModule(
          clientComponentInfo.componentPath,
        );

        componentEntries.push({
          componentPath: clientComponentInfo.componentPath,
          componentName: clientComponentInfo.componentName,
          cssBundlePath: [...publicCssBundlePaths],
          assetsBundlePath: publicAssetsBundlePaths,
          loaderImportedName: 'default',
          modulePath: componentModuleRelativePath,
          renderDirectives: clientComponentInfo.renderDirectives,
          styleSourcePaths,
        });
      }

      if (isOutputChunk(chunk)) {
        const fullOutputPath = resolveSafeOutputPath(outDir, chunk.fileName);
        const code = chunk.code;
        if (!fs.existsSync(dirname(fullOutputPath))) {
          fs.mkdirSync(dirname(fullOutputPath), { recursive: true });
        }
        fs.writeFileSync(fullOutputPath, code);
        const relativeOutputPath = join('/', chunk.fileName);
        outputMetricMap.set(relativeOutputPath, {
          bytes: Buffer.byteLength(code),
          dynamicImports: chunk.dynamicImports.map((file) => join('/', file)),
          file: relativeOutputPath,
          imports: chunk.imports.map((file) => join('/', file)),
          modules: Object.entries(chunk.modules ?? {})
            .map(([id, moduleInfo]) =>
              createBundleModuleMetric({
                assetsDir,
                bytes:
                  typeof moduleInfo.renderedLength === 'number'
                    ? moduleInfo.renderedLength
                    : 0,
                file: relativeOutputPath,
                id,
                outDir,
                sourceAssetCache,
              }),
            )
            .filter(
              (metric) =>
                metric.bytes > 0 &&
                !isGeneratedComponentEntryModule(
                  metric.id,
                  preparedEntryModules.tempEntryDir,
                ),
            ),
          type: 'js',
        });
        modulePreloads.push(relativeOutputPath);
      }

      if (isOutputAsset(chunk)) {
        const fullOutputPath = resolveSafeOutputPath(outDir, chunk.fileName);
        const code = chunk.source;
        const assetType = getBundleAssetType(chunk.fileName);
        if (!fs.existsSync(dirname(fullOutputPath))) {
          fs.mkdirSync(dirname(fullOutputPath), { recursive: true });
        }
        fs.writeFileSync(fullOutputPath, code);
        const relativeOutputPath = join('/', chunk.fileName);
        outputMetricMap.set(relativeOutputPath, {
          bytes: getBundleAssetBytes(code),
          file: relativeOutputPath,
          modules:
            assetType === 'css'
              ? createCssAssetModuleMetrics({
                  assetBytes: getBundleAssetBytes(code),
                  assetsDir,
                  file: chunk,
                  manifestModuleIds: cssAssetModuleIdsByFile.get(
                    chunk.fileName,
                  ),
                  outDir,
                  sourceAssetCache,
                })
              : assetType === 'asset'
                ? createStaticAssetModuleMetrics({
                    assetBytes: getBundleAssetBytes(code),
                    assetsDir,
                    file: chunk,
                    manifestModuleIds: staticAssetModuleIdsByFile.get(
                      chunk.fileName,
                    ),
                    outDir,
                    sourceAssetCache,
                  })
                : [],
          type: assetType,
        });
        if (chunk.fileName.endsWith('.css')) {
          cssBundlePaths.push(relativeOutputPath);
        }
      }
    }

    const componentBuildMetrics: ComponentBuildMetric[] = componentEntries.map(
      (entry) => {
        const files = new Map<string, BundleAssetMetric>();
        const modules = new Map<string, BundleModuleMetric>();

        for (const jsFile of collectReferencedJsFiles(
          entry.modulePath,
          outputMetricMap,
        )) {
          const metric = outputMetricMap.get(jsFile);
          if (metric) {
            files.set(metric.file, {
              bytes: metric.bytes,
              file: metric.file,
              type: metric.type,
            });

            for (const moduleMetric of metric.modules ?? []) {
              modules.set(
                `${moduleMetric.file}::${moduleMetric.id}`,
                moduleMetric,
              );
            }
          }
        }

        for (const file of [
          ...entry.cssBundlePath,
          ...entry.assetsBundlePath,
        ]) {
          const metric = outputMetricMap.get(file);
          if (metric) {
            files.set(metric.file, {
              bytes: metric.bytes,
              file: metric.file,
              type: metric.type,
            });

            const fallbackCssModules =
              metric.type === 'css' &&
              entry.styleSourcePaths.length > 0 &&
              !(metric.modules ?? []).some((moduleMetric) =>
                isStyleSourcePath(moduleMetric.sourcePath || moduleMetric.id),
              )
                ? createModuleMetricsForAssetFile({
                    assetBytes: metric.bytes,
                    assetsDir,
                    moduleIds: entry.styleSourcePaths,
                    outDir,
                    outputFile: metric.file,
                    sourceAssetCache,
                  })
                : [];

            for (const moduleMetric of [
              ...(metric.modules ?? []),
              ...fallbackCssModules,
            ]) {
              modules.set(
                `${moduleMetric.file}::${moduleMetric.id}`,
                moduleMetric,
              );
            }
          }
        }

        const metricFiles = sortBundleAssetMetrics(files.values());
        const estimatedJsBytes = metricFiles
          .filter((file) => file.type === 'js')
          .reduce((sum, file) => sum + file.bytes, 0);
        const estimatedCssBytes = metricFiles
          .filter((file) => file.type === 'css')
          .reduce((sum, file) => sum + file.bytes, 0);
        const estimatedAssetBytes = metricFiles
          .filter((file) => file.type === 'asset')
          .reduce((sum, file) => sum + file.bytes, 0);

        return {
          componentName: entry.componentName,
          entryFile: entry.modulePath,
          estimatedAssetBytes,
          estimatedCssBytes,
          estimatedJsBytes,
          estimatedTotalBytes:
            estimatedJsBytes + estimatedCssBytes + estimatedAssetBytes,
          files: metricFiles,
          framework: adapter.framework,
          modules: sortBundleModuleMetrics(modules.values()),
          renderDirectives: sortBundleMetrics(
            entry.renderDirectives,
            (left, right) => left.localeCompare(right),
          ),
          sourcePath: relative(srcDir, entry.componentPath),
        };
      },
    );

    /**
     * Keep the framework-specific runtime source outside the shared framework
     * build layer so adding a new UI framework does not require changing
     * generic build logic.
     */
    const unifiedLoaderCode = adapter.createClientLoaderModuleSource({
      base,
      cleanUrls,
      componentEntries: componentEntries.map((entry) => ({
        componentName: entry.componentName,
        loaderImportedName: entry.loaderImportedName,
        modulePath: wrapBaseUrl(entry.modulePath),
      })),
    });
    const loaderBuildResult = await bundleRuntimeModuleWithVite(
      config,
      loggerScopeId,
      {
        entryFileBaseName: 'unified-loader',
        source: unifiedLoaderCode,
      },
    );

    return {
      componentBuildMetrics,
      componentEntries,
      cssBundlePaths,
      modulePreloads,
      preRenderComponentNameToCssBundlePathsMap,
      outputMetricMap,
      loaderBuildResult,
    };
  } finally {
    fs.rmSync(preparedEntryModules.tempEntryDir, {
      recursive: true,
      force: true,
    });
  }
}

export async function bundleUIComponentsForBrowser(
  config: ConfigType,
  components: ComponentBundleInfo[],
  usedSnippetContainer: Map<string, UsedSnippetContainerType>,
  adapter: UIFrameworkBuildAdapter,
  loggerScopeId: string,
  cache: BrowserBundleCache = new Map(),
): Promise<{
  buildMetrics: PageBuildMetrics;
  loaderScript: string;
  modulePreloads: string[];
  cssBundlePaths: string[];
  ssrInjectScript: string;
}> {
  if (components.length === 0) {
    return {
      buildMetrics: {
        components: [],
        framework: adapter.framework,
        loader: null,
        spaSyncEffects: null,
        ssrInject: null,
        totalEstimatedComponentBytes: 0,
      },
      loaderScript: '',
      modulePreloads: [],
      cssBundlePaths: [],
      ssrInjectScript: '',
    };
  }

  const Logger = getVitePressGroupLogger(
    VITEPRESS_BUILD_LOG_GROUPS.frameworkBrowserBundle,
    loggerScopeId,
  );
  const bundleElapsed = createElapsedTimer();
  Logger.info(`bundling ${adapter.framework} UI components for browser`);
  try {
    const {
      componentBuildMetrics,
      componentEntries,
      cssBundlePaths,
      modulePreloads,
      preRenderComponentNameToCssBundlePathsMap,
      outputMetricMap,
      loaderBuildResult,
    } = await getOrBuild(cache, getComponentGroupKey(components), () =>
      buildBrowserAssets(config, components, adapter, loggerScopeId),
    );

    // Rendering, SSR injection and metrics depend on this page's own snippets.
    const patches: string[] = [];
    for (const [renderId, snippet] of usedSnippetContainer) {
      if (snippet.ssrHtml && !snippet.useSpaSyncRender) {
        const selector = `[${RENDER_STRATEGY_CONSTANTS.renderId}="${renderId}"]`;
        // Escape template syntax so the HTML remains literal when imported.
        const html = snippet.ssrHtml
          .replaceAll(/[$\\`]/g, String.raw`\$&`)
          .replaceAll('\r', String.raw`\r`);
        patches.push(
          `e=document.querySelector(${JSON.stringify(selector)});if(e)e.innerHTML=\`${html}\`;`,
        );
      } else if (snippet.useSpaSyncRender) {
        const css = preRenderComponentNameToCssBundlePathsMap.get(
          snippet.renderComponent,
        );
        if (css) snippet.ssrCssBundlePaths = new Set(css);
      }
    }
    const ssrInjectMetric = writeSsrInjection(config, patches);
    const spaSyncEffects = createSpaSyncBuildEffects(
      usedSnippetContainer,
      outputMetricMap,
    );
    const renderInstances = createRenderInstanceMetrics(
      componentEntries,
      config.srcDir,
      usedSnippetContainer,
      outputMetricMap,
    );

    Logger.success(
      `Bundled ${adapter.framework} UI components for browser successfully`,
      bundleElapsed(),
    );

    const aggregatedPageFiles = aggregateUniqueBundleAssetMetrics(
      componentBuildMetrics,
    );

    return {
      buildMetrics: {
        components: componentBuildMetrics,
        framework: adapter.framework,
        loader: loaderBuildResult.metric,
        renderInstances,
        spaSyncEffects,
        ssrInject: ssrInjectMetric,
        totalEstimatedComponentBytes: aggregatedPageFiles.reduce(
          (sum, metric) => sum + metric.bytes,
          0,
        ),
      },
      loaderScript: loaderBuildResult.entryFile,
      modulePreloads,
      cssBundlePaths,
      ssrInjectScript: ssrInjectMetric?.entryFile ?? '',
    };
  } catch (error) {
    Logger.error(
      `failed to bundle ${adapter.framework} UI components for browser: ${formatErrorMessage(error)}`,
      bundleElapsed(),
    );
    throw error;
  }
}
