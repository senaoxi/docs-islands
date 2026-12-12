/**
 * @vitest-environment jsdom
 */
import type { RenderDirective } from '#dep-types/render';
import { RENDER_STRATEGY_CONSTANTS } from '@docs-islands/core/shared/constants/render-strategy';
import React from 'react';
import * as ReactDOMClient from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { reactAdapter } from '../../../../node/adapters/react/adapter';
import { ReactRenderStrategy } from '../react-render-strategy';

vi.mock('@docs-islands/utils/logger', () => ({
  createLogger: () => ({
    getLoggerByGroup: () => ({
      debug: vi.fn(),
      error: vi.fn(),
      info: vi.fn(),
      success: vi.fn(),
      warn: vi.fn(),
    }),
  }),
}));

vi.mock('@docs-islands/vitepress/logger', () => ({
  createLogger: () => ({
    getLoggerByGroup: () => ({
      debug: vi.fn(),
      error: vi.fn(),
      info: vi.fn(),
      success: vi.fn(),
      warn: vi.fn(),
    }),
  }),
}));

vi.mock('../../../../shared/runtime', () => ({
  getCleanPathname: vi.fn(() => '/test-page'),
}));

vi.mock('../../../../shared/utils', () => ({
  validateLegalRenderElements: vi.fn(() => true),
}));

// Mock ReactComponentManager (hoisted).
const mockReactComponentManager = vi.hoisted(() => ({
  subscribeComponent: vi.fn(async () => true),
  getComponent: vi.fn<() => React.ComponentType<Record<string, string>>>(() =>
    vi.fn(),
  ),
  loadPageComponents: vi.fn(async () => true),
  getPageComponentInfo: vi.fn(() => ({
    ssrInjectScript: '/assets/ssr-inject.js',
  })),
}));

vi.mock('../react-component-manager', () => ({
  reactComponentManager: mockReactComponentManager,
}));

describe('ReactRenderStrategy', () => {
  let strategy: ReactRenderStrategy;
  let mockElements: HTMLElement[];

  beforeEach(() => {
    strategy = new ReactRenderStrategy();

    // Set up the DOM environment.
    document.body.innerHTML = '';

    // Mock window React globals.
    vi.stubGlobal('React', {
      createElement: vi.fn(() => ({ type: 'div', props: {} })),
    });

    vi.stubGlobal('ReactDOM', {
      createRoot: vi.fn(() => ({
        render: vi.fn(),
        unmount: vi.fn(),
      })),
      hydrateRoot: vi.fn(() => ({ render: vi.fn(), unmount: vi.fn() })),
    });

    // Reset all mocks.
    vi.clearAllMocks();
  });

  afterEach(() => {
    strategy.cleanup();
    vi.unstubAllGlobals();
    document.body.innerHTML = '';
  });

  it('keeps labels linked to their own fields across SSR and hydration', async () => {
    vi.stubGlobal('React', React);
    vi.stubGlobal('ReactDOM', ReactDOMClient);
    const mountedIds = new Map<string, string>();
    function Field({ label }: Record<string, string>) {
      const id = React.useId();
      React.useEffect(() => {
        mountedIds.set(label, id);
        return () => {
          mountedIds.delete(label);
        };
      }, [label, id]);
      return React.createElement(
        React.Fragment,
        null,
        React.createElement('label', { htmlFor: id }, label),
        React.createElement('input', { id, type: 'checkbox' }),
      );
    }
    for (const [label, renderId] of [
      ['A', '12345678'],
      ['B', 'abcdef12'],
    ]) {
      const host = createMockElement(renderId, 'client:load', 'Field', 'true');
      host.setAttribute('label', label);
      host.innerHTML = await reactAdapter.renderToString(
        Field,
        { label },
        renderId,
      );
      document.body.append(host);
      mockReactComponentManager.getComponent.mockReturnValueOnce(Field);
    }
    const fields = [...document.querySelectorAll('input')];
    expect(fields[0].id).not.toBe(fields[1].id);
    await strategy.executeReactRuntime({
      pageId: '/test-page',
      isInitialLoad: true,
    });
    await vi.waitFor(() => expect(mountedIds.size).toBe(2));
    expect(fields.map((field) => field.id)).toEqual([
      mountedIds.get('A'),
      mountedIds.get('B'),
    ]);
    document.querySelectorAll('label')[1].click();
    expect(fields.map((field) => field.checked)).toEqual([false, true]);
    document.body.replaceChildren();
    strategy.cleanup();
    expect(mountedIds.size).toBe(0);
  });

  it.each([false, true])(
    'only injects SSR content while its page is current (leave during import: %s)',
    async (leaveDuringImport) => {
      document.body.append(
        createMockElement('12345678', 'ssr:only', 'Static', 'false'),
      );
      mockReactComponentManager.getPageComponentInfo.mockImplementationOnce(
        () => {
          if (leaveDuringImport) {
            queueMicrotask(() => strategy.cleanup());
          }
          return {
            ssrInjectScript:
              'data:text/javascript,export function __SSR_INJECT_CODE__(){document.body.append("injected")}',
          };
        },
      );
      await strategy.executeReactRuntime({
        pageId: '/test-page',
        isInitialLoad: false,
      });
      expect(document.body.textContent).toBe(
        leaveDuringImport ? '' : 'injected',
      );
    },
  );

  describe('component discovery and rendering', () => {
    beforeEach(() => {
      // Create test elements.
      mockElements = [
        createMockElement('12345678', 'client:load', 'TestComponent', 'true'),
        createMockElement(
          'abcdef12',
          'client:visible',
          'AnotherComponent',
          'false',
        ),
        createMockElement('87654321', 'ssr:only', 'ServerComponent', 'true'),
      ];

      for (const el of mockElements) document.body.append(el);
    });

    it('should collect all render components', () => {
      const components = strategy.collectLegalRenderComponents();
      expect(components).toHaveLength(3);
      expect(components[0].renderComponent).toBe('TestComponent');
    });

    it('should extract component props correctly', () => {
      const element = createMockElement(
        'feedbeef',
        'client:load',
        'TestComponent',
        'true',
      );
      element.dataset.test = 'test-value';
      document.body.append(element);

      const components = strategy.collectLegalRenderComponents();
      const component = components.find((c) => c.renderId === 'feedbeef');

      expect(component?.props['data-test']).toBe('test-value');
      expect(component?.props).not.toHaveProperty('__render_id__');
    });
  });

  describe('React runtime execution', () => {
    beforeEach(() => {
      const mockElement = createMockElement(
        '12345678',
        'client:load',
        'TestComponent',
        'true',
      );
      document.body.append(mockElement);
    });

    it('should execute initial load runtime', async () => {
      await strategy.executeReactRuntime({
        pageId: '/test-page',
        isInitialLoad: true,
      });

      // On initial load, loadPageComponents is not called directly.
      expect(
        mockReactComponentManager.loadPageComponents,
      ).not.toHaveBeenCalled();
      // subscribeComponent will be called but may timeout due to components not being loaded.
      expect(mockReactComponentManager.subscribeComponent).toHaveBeenCalledWith(
        '/test-page',
        'TestComponent',
      );
    });

    it('should handle component hydration', async () => {
      await strategy.executeReactRuntime({
        pageId: '/test-page',
        isInitialLoad: true,
      });

      expect(globalThis.React?.createElement).toHaveBeenCalled();
      expect(globalThis.ReactDOM?.hydrateRoot).toHaveBeenCalled();
    });

    it('should fallback to client render on hydration failure', async () => {
      const mockRoot = { render: vi.fn(), unmount: vi.fn() };
      if (globalThis.ReactDOM) {
        vi.spyOn(globalThis.ReactDOM, 'hydrateRoot').mockImplementation(() => {
          throw new Error('Hydration failed');
        });
        vi.spyOn(globalThis.ReactDOM, 'createRoot').mockReturnValue(mockRoot);
      }

      await strategy.executeReactRuntime({
        pageId: '/test-page',
        isInitialLoad: true,
      });

      expect(globalThis.ReactDOM?.createRoot).toHaveBeenCalled();
      expect(mockRoot.render).toHaveBeenCalled();
    });
  });

  describe('client:visible intersection observer', () => {
    let intersectionObserverConstructor: ReturnType<
      typeof vi.fn<
        (
          callback: IntersectionObserverCallback,
          options?: IntersectionObserverInit,
        ) => void
      >
    >;
    let mockIntersectionObserver: {
      callback?: IntersectionObserverCallback;
      disconnect: ReturnType<typeof vi.fn<IntersectionObserver['disconnect']>>;
      observe: ReturnType<typeof vi.fn<IntersectionObserver['observe']>>;
      unobserve: ReturnType<typeof vi.fn<IntersectionObserver['unobserve']>>;
    };
    let mockElement: HTMLElement;

    beforeEach(() => {
      mockElement = createMockElement(
        '12345678',
        'client:visible',
        'VisibleComponent',
        'true',
      );
      document.body.append(mockElement);

      mockIntersectionObserver = {
        disconnect: vi.fn<IntersectionObserver['disconnect']>(),
        observe: vi.fn<IntersectionObserver['observe']>(),
        unobserve: vi.fn<IntersectionObserver['unobserve']>(),
      };
      intersectionObserverConstructor =
        vi.fn<
          (
            callback: IntersectionObserverCallback,
            options?: IntersectionObserverInit,
          ) => void
        >();

      vi.stubGlobal(
        'IntersectionObserver',
        class {
          public constructor(
            callback: IntersectionObserverCallback,
            options?: IntersectionObserverInit,
          ) {
            intersectionObserverConstructor(callback, options);
            mockIntersectionObserver.callback = callback;
          }

          public disconnect = mockIntersectionObserver.disconnect;
          public observe = mockIntersectionObserver.observe;
          public unobserve = mockIntersectionObserver.unobserve;
        },
      );
    });

    it('should setup visibility observer for client:visible components', async () => {
      await strategy.executeReactRuntime({
        pageId: '/test-page',
        isInitialLoad: true,
      });

      expect(intersectionObserverConstructor).toHaveBeenCalled();
      expect(mockIntersectionObserver.observe).toHaveBeenCalledWith(
        mockElement,
      );
    });

    it('should trigger hydration when element becomes visible', async () => {
      await strategy.executeReactRuntime({
        pageId: '/test-page',
        isInitialLoad: true,
      });

      mockIntersectionObserver.callback?.(
        [
          {
            boundingClientRect: mockElement.getBoundingClientRect(),
            intersectionRatio: 1,
            intersectionRect: mockElement.getBoundingClientRect(),
            isIntersecting: true,
            rootBounds: null,
            target: mockElement,
            time: 0,
          },
        ],
        mockIntersectionObserver as unknown as IntersectionObserver,
      );

      await new Promise((resolve) => setTimeout(resolve, 0));

      expect(mockIntersectionObserver.unobserve).toHaveBeenCalledWith(
        mockElement,
      );
      expect(mockReactComponentManager.subscribeComponent).toHaveBeenCalledWith(
        '/test-page',
        'VisibleComponent',
      );
    });
  });

  // Helper function to create mock elements.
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
});
