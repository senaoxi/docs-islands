import { build } from 'esbuild';
import { loggerPlugin, type LoggerPluginOptions } from 'logaria/plugin';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { rolldown } from 'rolldown';
import { rollup, type RollupOutput } from 'rollup';
import { type PluginOption, build as viteBuild } from 'vite';
import { describe, expect, it } from 'vitest';

const fixture = path.join(
  import.meta.dirname,
  'fixtures/controlled-runtime/entry.ts',
);
const options = {
  config: { levels: ['success'] },
  treeshake: true,
} satisfies LoggerPluginOptions;

const execute = (code: string) =>
  execFileSync(process.execPath, ['--input-type=module'], {
    cwd: import.meta.dirname,
    encoding: 'utf8',
    input: code,
  })
    .trim()
    .split(/\r?\n/);

const expected = [
  'fixture[build]: visible',
  'controlled',
  '{"__DOCS_ISLANDS_DEFAULT_LOGGER_CONTROLLED__":"__DOCS_ISLANDS_DEFAULT_LOGGER_CONFIG__"}',
];

describe('bundler runtime configuration', () => {
  it.each([false, true])(
    'preserves esbuild loaders with treeshake=%s',
    async (treeshake) => {
      const root = await mkdtemp(path.join(tmpdir(), 'logaria-loaders-'));
      try {
        await writeFile(path.join(root, 'data.json'), '{"ok":true}');
        await writeFile(path.join(root, 'icon.svg'), '<svg/>');
        await writeFile(
          path.join(root, 'bytes.bin'),
          new Uint8Array([0, 1, 255]),
        );
        await writeFile(path.join(root, 'source.js'), 'plain text');
        const result = await build({
          stdin: {
            resolveDir: root,
            contents: `
            import json from './data.json'
            import icon from './icon.svg'
            import bytes from './bytes.bin'
            import source from './source.js'
            import {value} from 'data:text/javascript,export%20const%20value%3D42'
            console.log(JSON.stringify([json, icon, [...bytes], source, value]))
          `,
          },
          bundle: true,
          target: 'node22',
          loader: {
            '.json': 'text',
            '.svg': 'text',
            '.bin': 'binary',
            '.js': 'text',
          },
          plugins: [loggerPlugin.esbuild({ treeshake })],
          write: false,
          logLevel: 'silent',
        });
        expect(execute(result.outputFiles[0].text)).toEqual([
          JSON.stringify([
            '{"ok":true}',
            '<svg/>',
            [0, 1, 255],
            'plain text',
            42,
          ]),
        ]);
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    },
  );

  it.each([false, true])(
    'controls Vite SSR with treeshake=%s',
    async (treeshake) => {
      const result = (await viteBuild({
        root: import.meta.dirname,
        resolve: { preserveSymlinks: true },
        build: { ssr: fixture, write: false },
        configFile: false,
        logLevel: 'silent',
        plugins: [
          loggerPlugin.vite({
            ...options,
            treeshake,
          }) as unknown as PluginOption,
        ],
      })) as RollupOutput;
      expect(execute(result.output[0].code)).toEqual(expected);
    },
  );

  it('rejects external Logaria imports in esbuild', async () => {
    await expect(
      build({
        entryPoints: [fixture],
        external: ['logaria'],
        bundle: true,
        write: false,
        logLevel: 'silent',
        plugins: [loggerPlugin.esbuild(options)],
      }),
    ).rejects.toThrow(/external.*logaria/i);
  });

  it('reports explicit Vite SSR externalization instead of overriding it', async () => {
    await expect(
      viteBuild({
        root: import.meta.dirname,
        ssr: { external: ['logaria'] },
        build: { ssr: fixture, write: false },
        configFile: false,
        logLevel: 'silent',
        plugins: [loggerPlugin.vite(options) as unknown as PluginOption],
      }),
    ).rejects.toThrow(/external.*logaria/i);
  });

  it.each(['rollup', 'rolldown'])(
    'keeps user strings and keys while injecting the %s runtime',
    async (bundler) => {
      const resolver = {
        name: 'fixture-runtime',
        resolveId: (id: string) =>
          id === 'logaria' ? fileURLToPath(import.meta.resolve(id)) : null,
      };
      const input = { input: fixture, external: ['picomatch', 'picocolors'] };
      const bundle =
        bundler === 'rollup'
          ? await rollup({
              ...input,
              plugins: [resolver, loggerPlugin.rollup(options)],
            })
          : await rolldown({
              ...input,
              plugins: [resolver, loggerPlugin.rolldown(options)],
            });
      try {
        const result = await bundle.generate({ format: 'esm' });
        expect(execute(result.output[0].code)).toEqual(expected);
      } finally {
        await bundle.close();
      }
    },
  );
});
