/**
 * @vitest-environment node
 */
import { runInNewContext } from 'node:vm';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ExtractedProps } from '../ssr-container-integration-processor';
import { transformSSRContainerIntegrationCode } from '../ssr-container-integration-processor';

describe('SSRContainerIntegrationProcessor', () => {
  let mockCallback: (props: ExtractedProps) => {
    clientRuntimeFileName: string;
    ssrCssBundlePaths?: Set<string>;
    ssrHtml?: string;
  };

  beforeEach(() => {
    mockCallback = vi.fn((props) => ({
      clientRuntimeFileName: 'runtime.12345678.js',
      ssrHtml: `<div>SSR Content for ${props.__render_component__}</div>`,
    }));
    vi.clearAllMocks();
  });

  it('transforms spa-sync render containers and forwards extracted props', () => {
    const sourceCode = `
      import { createVNode as _createVNode } from "vue";
      const _component_TestComponent = () => _createVNode("div", {
        "__render_id__": "12345678",
        "__render_component__": "TestComponent",
        "__render_directive__": "client:load",
        "__spa_sync_render__": "true",
        "title": "Test Title"
      });
    `;

    const result = transformSSRContainerIntegrationCode(
      sourceCode,
      mockCallback,
    );

    expect(result.transformCount).toBe(1);
    expect(result.stats.totalTransformations).toBe(1);
    expect(result.code).toContain('innerHTML');
    expect(mockCallback).toHaveBeenCalledWith({
      __render_component__: 'TestComponent',
      __render_directive__: 'client:load',
      __render_id__: '12345678',
      __spa_sync_render__: 'true',
      title: 'Test Title',
    });
  });

  it('skips client:only containers and non spa-sync containers', () => {
    const sourceCode = `
      _createVNode("div", {
        "__render_id__": "client-only",
        "__render_component__": "OnlyComponent",
        "__render_directive__": "client:only",
        "__spa_sync_render__": "true"
      });
      _createVNode("div", {
        "__render_id__": "no-sync",
        "__render_component__": "NoSyncComponent",
        "__render_directive__": "client:load",
        "__spa_sync_render__": "false"
      });
    `;

    const result = transformSSRContainerIntegrationCode(
      sourceCode,
      mockCallback,
    );

    expect(result.transformCount).toBe(0);
    expect(result.stats.totalTransformations).toBe(0);
    expect(mockCallback).not.toHaveBeenCalled();
  });

  it.each(['div', 'span'])(
    'keeps object bindings and supplies static HTML to merged %s props',
    (tag) => {
      const source = `
      const create = (tag, props) => props;
      const merge = (...sources) => Object.assign({}, ...sources);
      const bound = { value: 'fruit' };
      create("${tag}", merge({
        __render_id__: "12345678",
        __render_component__: "Badge",
        __render_directive__: "ssr:only",
        __spa_sync_render__: "true"
      }, bound))
    `;
      const result = transformSSRContainerIntegrationCode(source, mockCallback);
      expect(runInNewContext(result.code)).toMatchObject({
        value: 'fruit',
        innerHTML: '<div>SSR Content for Badge</div>',
      });
    },
  );

  it.each([true, false])(
    'restores distinct loop instances on every render with sync=%s',
    (sync) => {
      const source = `
      const create = (tag, props) => props;
      const list = (items, renderItem) => items.map(renderItem);
      const render = () => list(["apple", "pear"], value => create("div", {
        __render_id__: "12345678",
        __render_component__: "Badge",
        __render_directive__: "client:load",
        __spa_sync_render__: "${sync}",
        value
      }));
      [render(), render()]
    `;
      const instances = [
        { renderId: '12345678', ssrHtml: sync ? '<b>apple</b>' : undefined },
        { renderId: 'abcd1234', ssrHtml: sync ? '<b>pear</b>' : undefined },
      ];
      const result = transformSSRContainerIntegrationCode(source, () => ({
        clientRuntimeFileName: 'runtime.js',
        instances,
      }));
      const renders = runInNewContext(result.code) as Record<
        string,
        string
      >[][];
      for (const rendered of renders) {
        expect(
          rendered.map((props) => [
            props.__render_id__,
            props.value,
            props.innerHTML,
          ]),
        ).toEqual([
          ['12345678', 'apple', sync ? '<b>apple</b>' : undefined],
          ['abcd1234', 'pear', sync ? '<b>pear</b>' : undefined],
        ]);
      }
    },
  );

  it.each(['<div>SSR</div>', ''])(
    'injects CSS loading runtime for SSR content %j',
    (ssrHtml) => {
      const sourceCode = `
      import { createVNode as _createVNode } from "vue";
      const _component_TestComponent = () => _createVNode("div", {
        "__render_id__": "12345678",
        "__render_component__": "TestComponent",
        "__render_directive__": "client:load",
        "__spa_sync_render__": "true"
      });
    `;

      const result = transformSSRContainerIntegrationCode(sourceCode, () => ({
        clientRuntimeFileName: 'runtime.12345678.js',
        ssrCssBundlePaths: new Set(['/assets/test.css']),
        ssrHtml,
      }));

      expect(result.transformCount).toBe(1);
      expect(result.code).toContain(
        'import { __CSS_LOADING_RUNTIME__ } from "./chunks/runtime.12345678.js";',
      );
      expect(result.code).toContain(
        'await __CSS_LOADING_RUNTIME__(["/assets/test.css"]);',
      );
    },
  );
});
