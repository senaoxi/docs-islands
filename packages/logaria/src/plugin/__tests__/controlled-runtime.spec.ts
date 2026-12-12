import { build } from 'esbuild';
import { loggerPlugin } from 'logaria/plugin';
import type { LoggerConfig } from 'logaria/types';
import vm from 'node:vm';
import { describe, expect, it, vi } from 'vitest';

const loadRuntime = async (context: vm.Context, config?: LoggerConfig) => {
  const result = await build({
    stdin: {
      resolveDir: process.cwd(),
      sourcefile: 'controlled-runtime.ts',
      loader: 'ts',
      contents:
        "export * from './src/index.ts'; export * from './src/core/index.ts'; export {DEFAULT_LOGGER_SCOPE_ID} from './src/core/helper/index.ts';",
    },
    bundle: true,
    write: false,
    platform: 'browser',
    format: 'iife',
    globalName: 'FixtureRuntime',
    plugins: config ? [loggerPlugin.esbuild({ config })] : [],
  });
  vm.runInContext(result.outputFiles[0].text, context);
  return context.FixtureRuntime as typeof import('logaria') &
    typeof import('logaria/core') &
    typeof import('logaria/core/helper');
};

const logContext = { main: 'fixture-app', group: 'build' };

describe('bundler-controlled default scope', () => {
  it('keeps the injected policy when a plain copy reads and resets its default scope', async () => {
    const context = vm.createContext({});
    const plain = await loadRuntime(context);
    expect(plain.shouldSuppressLog('info', logContext)).toBe(false);
    const controlled = await loadRuntime(context, { levels: ['error'] });
    expect(controlled.shouldSuppressLog('info', logContext)).toBe(true);
    expect(controlled.shouldSuppressLog('error', logContext)).toBe(false);
    plain.setLoggerConfig({ levels: ['info'] });
    expect(plain.shouldSuppressLog('error', logContext)).toBe(true);
    expect(
      controlled.getScopedLoggerConfig(controlled.DEFAULT_LOGGER_SCOPE_ID),
    ).toEqual({ levels: ['error'] });
    plain.resetLoggerConfig();
    expect(controlled.shouldSuppressLog('info', logContext)).toBe(true);
    plain.setScopedLoggerConfig('fixture-host', { levels: ['info'] });
    expect(
      controlled.shouldSuppressLog('info', logContext, 'fixture-host'),
    ).toBe(false);
  });

  it('guards every public default-scope mutation while keeping explicit scopes configurable', async () => {
    const context = vm.createContext({
      console: { log: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
    });
    const api = await loadRuntime(context, { levels: [] });
    expect(api.shouldSuppressLog('info', logContext)).toBe(true);
    expect(() => api.setLoggerConfig({ levels: ['info'] })).toThrow(
      'controlled',
    );
    expect(() => api.resetLoggerConfig()).toThrow('controlled');
    for (const id of [api.DEFAULT_LOGGER_SCOPE_ID, '', '   ']) {
      expect(() => api.setScopedLoggerConfig(id, { levels: ['info'] })).toThrow(
        'controlled',
      );
      expect(() => api.resetScopedLoggerConfig(id)).toThrow('controlled');
    }
    expect(api.shouldSuppressLog('info', logContext)).toBe(true);
    api.setScopedLoggerConfig('fixture-host', { levels: ['info'] });
    expect(api.shouldSuppressLog('info', logContext, 'fixture-host')).toBe(
      false,
    );
    api.resetScopedLoggerConfig('fixture-host');
    expect(() =>
      api.shouldSuppressLog('info', logContext, 'fixture-host'),
    ).toThrow('not registered');
  });
});
