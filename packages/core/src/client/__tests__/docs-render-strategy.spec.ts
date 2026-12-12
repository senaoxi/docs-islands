/**
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RENDER_STRATEGY_CONSTANTS } from '../../shared/constants/render-strategy';
import type { DocsRendererAdapter } from '../../types/client';
import type { RenderDirective } from '../../types/render';
import { createDocsClientIntegration } from '../docs-client-integration';
import {
  DocsRenderStrategy,
  type DocsRenderStrategyOptions,
} from '../docs-render-strategy';

vi.mock('@docs-islands/utils/logger', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@docs-islands/utils/logger')>();

  return {
    ...actual,
    createLogger: () => ({
      getLoggerByGroup: () => ({
        debug: vi.fn(),
        error: vi.fn(),
        info: vi.fn(),
        success: vi.fn(),
        warn: vi.fn(),
      }),
    }),
    formatErrorMessage: (error: unknown) =>
      error instanceof Error ? error.message : String(error),
  };
});

interface TestComponent {
  name: string;
}

type TestComponentManager =
  DocsRenderStrategyOptions<TestComponent>['componentManager'];
type TestRenderer = DocsRendererAdapter<TestComponent>;

describe('DocsRenderStrategy', () => {
  let strategy: DocsRenderStrategy<TestComponent>;
  let componentManager: TestComponentManager;
  let renderer: TestRenderer;

  beforeEach(() => {
    document.body.innerHTML = '';

    componentManager = {
      getComponent: vi.fn<TestComponentManager['getComponent']>(() => ({
        name: 'TestComponent',
      })),
      getPageComponentInfo: vi.fn<TestComponentManager['getPageComponentInfo']>(
        () => ({
          cssBundlePaths: [],
          loaderScript: '/assets/runtime.js',
          modulePreloads: [],
          pathname: '/test-page',
          ssrInjectScript: '/assets/ssr-inject.js',
        }),
      ),
      loadPageComponents: vi.fn<TestComponentManager['loadPageComponents']>(
        async () => true,
      ),
      subscribeComponent: vi.fn<TestComponentManager['subscribeComponent']>(
        async () => true,
      ),
    };
    renderer = {
      ensureRuntime: vi.fn<TestRenderer['ensureRuntime']>(async () => true),
      executeSsrInjectScript: vi.fn<
        NonNullable<TestRenderer['executeSsrInjectScript']>
      >(async () => true),
      framework: 'test',
      hydrate: vi.fn<TestRenderer['hydrate']>(async () => ({
        renderMode: 'hydrate',
      })),
      isRuntimeAvailable: vi.fn<TestRenderer['isRuntimeAvailable']>(() => true),
      render: vi.fn<TestRenderer['render']>(async () => {}),
    };

    strategy = new DocsRenderStrategy<TestComponent>({
      componentManager,
      framework: 'test',
      renderer,
      validateRenderElement: () => true,
    });
  });

  afterEach(() => {
    strategy.cleanup();
    document.body.innerHTML = '';
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('collects render containers and extracts component props', () => {
    const element = createMockElement(
      'feedbeef',
      'client:load',
      'TestComponent',
      'true',
    );
    element.dataset.test = 'test-value';
    document.body.append(element);

    const containers = strategy.collectRenderContainers();

    expect(containers).toHaveLength(1);
    expect(containers[0]).toMatchObject({
      renderComponent: 'TestComponent',
      renderDirective: 'client:load',
      renderId: 'feedbeef',
      renderWithSpaSync: true,
    });
    expect(containers[0]?.props['data-test']).toBe('test-value');
    expect(containers[0]?.props).not.toHaveProperty('__render_id__');
  });

  it('hydrates client:load containers and waits for client:visible containers to intersect', async () => {
    const loadElement = createMockElement(
      '12345678',
      'client:load',
      'LoadComponent',
      'true',
    );
    loadElement.innerHTML = '<div>SSR shell</div>';
    const visibleElement = createMockElement(
      'abcdef12',
      'client:visible',
      'VisibleComponent',
      'true',
    );
    visibleElement.innerHTML = '<div>SSR shell</div>';
    document.body.append(loadElement, visibleElement);

    const observer = {
      callback: null as
        | ((entries: { isIntersecting: boolean; target: Element }[]) => void)
        | null,
      disconnect: vi.fn<IntersectionObserver['disconnect']>(),
      observe: vi.fn<IntersectionObserver['observe']>(),
      unobserve: vi.fn<IntersectionObserver['unobserve']>(),
    };

    vi.stubGlobal(
      'IntersectionObserver',
      class {
        public constructor(
          callback: (
            entries: { isIntersecting: boolean; target: Element }[],
          ) => void,
        ) {
          observer.callback = callback;
        }

        public disconnect = observer.disconnect;
        public observe = observer.observe;
        public unobserve = observer.unobserve;
      },
    );

    await strategy.executeRuntime({
      isInitialLoad: true,
      pageId: '/test-page',
    });

    expect(componentManager.subscribeComponent).toHaveBeenCalledWith(
      '/test-page',
      'LoadComponent',
    );
    expect(renderer.hydrate).toHaveBeenCalledWith(
      expect.objectContaining({
        pageId: '/test-page',
        renderComponent: 'LoadComponent',
      }),
    );
    expect(observer.observe).toHaveBeenCalledWith(visibleElement);

    observer.callback?.([
      {
        isIntersecting: true,
        target: visibleElement,
      },
    ]);
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(observer.unobserve).toHaveBeenCalledWith(visibleElement);
    expect(componentManager.subscribeComponent).toHaveBeenCalledWith(
      '/test-page',
      'VisibleComponent',
    );
  });

  it('loads page components and executes SSR inject scripts on route updates', async () => {
    const element = createMockElement(
      '87654321',
      'client:load',
      'RouteComponent',
      'true',
    );
    element.innerHTML = '<div>SSR shell</div>';
    document.body.append(element);

    await strategy.executeRuntime({
      isInitialLoad: false,
      pageId: '/test-page',
    });

    expect(componentManager.loadPageComponents).toHaveBeenCalledWith(
      '/test-page',
      expect.any(Function),
    );
    expect(renderer.executeSsrInjectScript).toHaveBeenCalledWith(
      '/assets/ssr-inject.js',
      expect.any(Function),
    );
    expect(renderer.hydrate).toHaveBeenCalledTimes(1);
  });

  it('hydrates both visibility groups when the user scrolls after SPA navigation', async () => {
    type Dispatch = (
      entries: { isIntersecting: boolean; target: Element }[],
    ) => void;
    const targets = new Map<Element, () => void>();
    vi.stubGlobal(
      'IntersectionObserver',
      class {
        private readonly observed = new Set<Element>();
        private readonly dispatch: Dispatch;
        public constructor(dispatch: Dispatch) {
          this.dispatch = dispatch;
        }
        public observe(target: Element) {
          this.observed.add(target);
          targets.set(target, () =>
            this.dispatch([{ isIntersecting: true, target }]),
          );
        }
        public unobserve(target: Element) {
          this.observed.delete(target);
          targets.delete(target);
        }
        public disconnect() {
          for (const target of this.observed) targets.delete(target);
        }
      },
    );
    const sync = createMockElement(
      '11111111',
      'client:visible',
      'Sync',
      'true',
    );
    const deferred = createMockElement(
      '22222222',
      'client:visible',
      'Deferred',
      'false',
    );
    sync.textContent = 'Sync content';
    deferred.textContent = 'Deferred content';
    document.body.append(sync, deferred);

    await strategy.executeRuntime({ isInitialLoad: false, pageId: '/mixed' });
    expect(renderer.hydrate).not.toHaveBeenCalled();
    targets.get(sync)?.();
    targets.get(deferred)?.();
    await Promise.resolve();
    expect(
      vi.mocked(renderer.hydrate).mock.calls.map(([info]) => info.element),
    ).toEqual([sync, deferred]);
  });

  it('keeps a live root on same-page updates and replaces it when the document changes', async () => {
    let pageId = '/query';
    let contentUpdated: () => void = vi.fn();
    const unmount = vi.fn();
    renderer.unmount = unmount;
    const integration = createDocsClientIntegration({
      lifecycle: {
        getPageId: () => pageId,
        inBrowser: true,
        onContentUpdated: (callback) => {
          contentUpdated = callback;
        },
      },
      manager: {
        initialize: async () => {},
        ensureFrameworkRuntime: async () => true,
      },
      mode: 'prod',
      renderStrategy: strategy,
    });
    const original = createMockElement(
      '11111111',
      'client:only',
      'Probe',
      'false',
    );
    document.body.append(original);
    await integration.initialize();
    contentUpdated();
    expect(unmount).not.toHaveBeenCalled();
    expect(renderer.render).toHaveBeenCalledTimes(1);

    const replacement = original.cloneNode();
    original.replaceWith(replacement);
    contentUpdated();
    await vi.waitFor(() => expect(renderer.render).toHaveBeenCalledTimes(2));
    expect(vi.mocked(renderer.render).mock.calls[1]?.[0].element).toBe(
      replacement,
    );
    expect(unmount).toHaveBeenCalledExactlyOnceWith(original);

    pageId = '/plain';
    document.body.replaceChildren();
    contentUpdated();
    expect(unmount).toHaveBeenCalledTimes(2);
    expect(unmount).toHaveBeenLastCalledWith(replacement);
    expect(componentManager.loadPageComponents).toHaveBeenCalledWith(
      '/plain',
      expect.any(Function),
    );
    strategy.cleanup();
    expect(unmount).toHaveBeenCalledTimes(2);
  });

  it('ignores a late SSR injection after leaving and returning to the same page', async () => {
    const injection = Promise.withResolvers<boolean>();
    const started = Promise.withResolvers<void>();
    vi.mocked(renderer.executeSsrInjectScript!).mockImplementationOnce(() => {
      started.resolve();
      return injection.promise;
    });
    const old = createMockElement('11111111', 'client:only', 'Probe', 'false');
    document.body.append(old);
    const prior = strategy.executeRuntime({
      isInitialLoad: false,
      pageId: '/prior',
    });
    await started.promise;
    old.remove();
    await strategy.executeRuntime({ isInitialLoad: false, pageId: '/other' });
    const current = old.cloneNode();
    document.body.append(current);
    await strategy.executeRuntime({ isInitialLoad: false, pageId: '/prior' });
    injection.resolve(true);
    await prior;

    expect(renderer.render).toHaveBeenCalledTimes(1);
    expect(vi.mocked(renderer.render).mock.calls[0]?.[0].element).toBe(current);
  });

  it('does not mount a previous page when subscriptions finish after navigation', async () => {
    const pending = Promise.withResolvers<boolean>();
    vi.mocked(componentManager.subscribeComponent).mockReturnValue(
      pending.promise,
    );
    document.body.append(
      createMockElement('11111111', 'client:only', 'Client', 'false'),
      createMockElement('22222222', 'client:load', 'Hydrate', 'false'),
    );
    const initial = strategy.executeRuntime({
      isInitialLoad: true,
      pageId: '/prior',
    });
    expect(componentManager.subscribeComponent).toHaveBeenCalledTimes(2);
    document.body.replaceChildren();
    await strategy.executeRuntime({ isInitialLoad: false, pageId: '/plain' });
    pending.resolve(true);
    await initial;
    expect(renderer.hydrate).not.toHaveBeenCalled();
    expect(renderer.render).not.toHaveBeenCalled();
  });
});

function createMockElement(
  renderId: string,
  renderDirective: RenderDirective,
  renderComponent: string,
  renderWithSpaSync: string,
): HTMLElement {
  const element = document.createElement('div');
  element.setAttribute(
    RENDER_STRATEGY_CONSTANTS.renderId.toLowerCase(),
    renderId,
  );
  element.setAttribute(
    RENDER_STRATEGY_CONSTANTS.renderDirective.toLowerCase(),
    renderDirective,
  );
  element.setAttribute(
    RENDER_STRATEGY_CONSTANTS.renderComponent.toLowerCase(),
    renderComponent,
  );
  element.setAttribute(
    RENDER_STRATEGY_CONSTANTS.renderWithSpaSync.toLowerCase(),
    renderWithSpaSync,
  );
  return element;
}
