import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { it, type TestContext } from 'node:test';

const { join } = path;

function docsFixture(context: TestContext, prefix: string) {
  const root = mkdtempSync(join(tmpdir(), prefix));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, 'package.json'), '{"type":"module"}');
  cpSync(
    join(import.meta.dirname, 'merge-docs.ts'),
    join(root, 'scripts/merge-docs.ts'),
  );
  symlinkSync(
    join(import.meta.dirname, '../node_modules'),
    join(root, 'node_modules'),
    'junction',
  );
  for (const site of ['docs', 'packages/logaria/docs']) {
    const dist = join(root, site, '.vitepress/dist');
    mkdirSync(dist, { recursive: true });
    cpSync(
      join(import.meta.dirname, '..', site, 'package.json'),
      join(root, site, 'package.json'),
    );
    writeFileSync(join(dist, 'index.html'), site);
  }
  return {
    dist: join(root, 'docs/.vitepress/dist'),
    merge: () =>
      spawnSync(
        process.execPath,
        ['--import', 'tsx', 'scripts/merge-docs.ts'],
        {
          cwd: root,
          encoding: 'utf8',
        },
      ),
  };
}

it('merges a site when the entry path contains URL-special characters', (context) => {
  const { dist, merge } = docsFixture(context, 'docs 文档#');
  const result = merge();
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal(readFileSync(join(dist, 'index.html'), 'utf8'), 'docs');
  assert.equal(
    readFileSync(join(dist, 'logaria/index.html'), 'utf8'),
    'packages/logaria/docs',
  );
});

it('fails the build when a root asset blocks a package destination', (context) => {
  const { dist, merge } = docsFixture(context, 'docs-merge-');
  writeFileSync(join(dist, 'logaria'), 'root asset');
  const result = merge();
  const output = result.stdout + result.stderr;
  assert.equal(result.status, 1, output);
  assert.match(output, /failed to merge @docs-islands\/logaria-docs/u);
  assert.doesNotMatch(output, /docs merge finished/u);
  assert.equal(readFileSync(join(dist, 'logaria'), 'utf8'), 'root asset');
});
