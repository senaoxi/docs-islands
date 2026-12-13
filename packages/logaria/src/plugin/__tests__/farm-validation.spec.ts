import { configSchema } from '@farmfe/core';
import { expect, it } from 'vitest';

// The Farm patch must preserve both kinds of hooks and validate their results.
it('keeps synchronous Farm config hooks synchronous and passes the environment', () => {
  const hook = configSchema.parse((config: object, env: { mode: string }) => ({
    ...config,
    mode: env.mode,
  }));

  expect(hook?.({ root: '.' }, { mode: 'production' })).toEqual({
    root: '.',
    mode: 'production',
  });
  const invalid = configSchema.parse(() => false);
  expect(() => invalid?.({})).toThrow();
});

it('validates asynchronous Farm config hooks after their promises settle', async () => {
  const hook = configSchema.parse(async () => ({ root: '.' }));
  const invalid = configSchema.parse(async () => false);

  await expect(hook?.({})).resolves.toEqual({ root: '.' });
  await expect(invalid?.({})).rejects.toThrow();
});
