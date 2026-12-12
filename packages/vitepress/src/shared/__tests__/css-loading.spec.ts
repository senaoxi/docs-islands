/**
 * @vitest-environment jsdom
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { VITEPRESS_RUNTIME_LOG_GROUPS } from '../constants/log-groups/runtime';
import cssLoadingRuntime from '../runtime/css-loading';

const normalizeConsoleMessage = (value: unknown): string =>
  String(value).replaceAll('%c', '');

const captureConsoleOutput = (): string[] => {
  const output: string[] = [];
  const capture = (firstArg: unknown) => {
    output.push(normalizeConsoleMessage(firstArg));
  };

  vi.spyOn(console, 'debug').mockImplementation(capture);
  vi.spyOn(console, 'error').mockImplementation(capture);
  vi.spyOn(console, 'log').mockImplementation(capture);
  vi.spyOn(console, 'warn').mockImplementation(capture);

  return output;
};

afterEach(() => {
  document.head.innerHTML = '';
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('cssLoadingRuntime', () => {
  it.each(['stylesheet', 'preload'])(
    'waits for an applied stylesheet when a matching %s is pending',
    async (rel) => {
      vi.useFakeTimers();
      vi.stubGlobal('__DEBUG__', false);
      const existing = document.createElement('link');
      existing.rel = rel;
      existing.href = '/pending.css';
      if (rel === 'preload') existing.as = 'style';
      document.head.append(existing);
      const completed = vi.fn();

      const loading = cssLoadingRuntime(['/pending.css']).then(completed);
      await vi.advanceTimersByTimeAsync(0);
      expect(completed).not.toHaveBeenCalled();
      const styles = document.querySelectorAll('link[rel="stylesheet"]');
      expect(styles).toHaveLength(1);
      expect(styles[0] === existing).toBe(rel === 'stylesheet');
      expect(existing.isConnected).toBe(true);
      styles[0].dispatchEvent(new Event('load'));
      await loading;
      expect(completed).toHaveBeenCalledWith(
        expect.objectContaining({ loadedCount: 1, timedOut: false }),
      );
    },
  );

  it('logs duplicate CSS loading diagnostics through the light vitepress logger', async () => {
    vi.stubGlobal('__DEBUG__', true);
    const output = captureConsoleOutput();
    const link = document.createElement('link');

    link.rel = 'stylesheet';
    link.href = '/style.css';
    Object.defineProperty(link, 'sheet', { value: new CSSStyleSheet() });
    document.head.append(link);

    const result = await cssLoadingRuntime(['/style.css']);

    expect(result).toMatchObject({
      failedCount: 0,
      loadedCount: 1,
      success: true,
      timedOut: false,
      totalCount: 1,
    });
    expect(
      output.some(
        (message) =>
          message.includes('@docs-islands/vitepress') &&
          message.includes(VITEPRESS_RUNTIME_LOG_GROUPS.cssLoading) &&
          message.includes('Success rate: 1/1'),
      ),
    ).toBe(true);
    expect(
      output.some(
        (message) =>
          message.includes('@docs-islands/vitepress') &&
          message.includes(VITEPRESS_RUNTIME_LOG_GROUPS.cssLoading) &&
          message.includes('Detected and skipped 1 duplicate CSS files'),
      ),
    ).toBe(true);
  });
});
