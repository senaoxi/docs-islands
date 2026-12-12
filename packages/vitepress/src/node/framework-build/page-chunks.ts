import type { ConfigType } from '#dep-types/utils';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { basename, join } from 'pathe';
import { resolveSafeOutputPath } from './shared';

interface PageChunkWriter {
  write: (outputPath: string, code: string, isImported?: boolean) => string;
  finish: () => ((html: string) => string) | null;
}

const hashMapScript = (hashes: Record<string, string>) =>
  `window.__VP_HASH_MAP__=JSON.parse(${JSON.stringify(JSON.stringify(hashes))});`;

const digest = (content: string) =>
  createHash('sha256').update(content).digest('hex').slice(0, 16);

export function createPageChunkWriter(
  {
    assetsDir,
    outDir,
    wrapBaseUrl,
  }: Pick<ConfigType, 'assetsDir' | 'outDir' | 'wrapBaseUrl'>,
  metaChunk = false,
): PageChunkWriter {
  const hashMapPath = join(outDir, 'hashmap.json');
  const hashes: Record<string, string> = JSON.parse(
    fs.readFileSync(hashMapPath, 'utf8'),
  );
  const original = hashMapScript(hashes);
  const urls = new Map<string, string>();

  const move = (
    from: string,
    to: string,
    code?: string,
    keepSource = false,
  ) => {
    const source = resolveSafeOutputPath(outDir, from);
    const destination = resolveSafeOutputPath(outDir, to);
    fs.renameSync(source, destination);
    if (code !== undefined) fs.writeFileSync(destination, code);
    if (keepSource) fs.copyFileSync(destination, source);
    else urls.set(wrapBaseUrl(join('/', from)), wrapBaseUrl(join('/', to)));
  };

  return {
    write(outputPath, code, isImported) {
      const match = /^(.*\.md)\.([\w-]+)\.js$/.exec(basename(outputPath));
      if (!match || hashes[match[1].toLowerCase()] !== match[2]) {
        throw new Error(
          `VitePress page chunk missing from hashmap.json: ${outputPath}`,
        );
      }
      const hash = digest(match[2] + code);
      const nextPath = join(assetsDir, `${match[1]}.${hash}.js`);
      move(outputPath, nextPath, code, isImported);
      move(
        outputPath.replace(/\.js$/, '.lean.js'),
        nextPath.replace(/\.js$/, '.lean.js'),
      );
      hashes[match[1].toLowerCase()] = hash;
      return nextPath;
    },
    finish() {
      if (urls.size === 0) return null;
      const updated = hashMapScript(hashes);
      if (metaChunk) {
        const directory = join(assetsDir, 'chunks');
        for (const file of fs.readdirSync(join(outDir, directory))) {
          if (!/^metadata\.[\da-f]+\.js$/.test(file)) continue;
          const path = join(directory, file);
          const code = fs.readFileSync(join(outDir, path), 'utf8');
          if (!code.startsWith(original)) continue;
          const content = updated + code.slice(original.length);
          move(
            path,
            join(directory, `metadata.${digest(content)}.js`),
            content,
          );
        }
      }
      fs.writeFileSync(hashMapPath, JSON.stringify(hashes));
      return (html) =>
        html
          .replace(original, () => updated)
          .replaceAll(
            /(<(?:link|script)\b[^>]*?\s(?:src|href)=")([^"]+)"/g,
            (tag: string, start: string, url: string) =>
              urls.has(url) ? `${start}${urls.get(url)}"` : tag,
          );
    },
  };
}
