import { createLogger } from '@docs-islands/utils/logger';
import { createElapsedTimer, formatErrorMessage } from 'logaria/helper';
import type { LoggerElapsedLogOptions } from 'logaria/types';
import { getFrameworkRenderStrategyLogGroup } from '../shared/constants/log-groups/runtime';
import type {
  DocsRendererAdapter,
  DocsRenderMode,
  DocsRenderStrategyHooks,
  DocsRuntimeContext,
  RenderContainerInfo,
} from '../types/client';
import type { PageMetafile } from '../types/page';
import { collectRenderContainers } from './dom';

const loggerInstance = createLogger({
  main: '@docs-islands/core',
});

const getRuntimeNow = (): number =>
  typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now();

export interface DocsRenderStrategyOptions<
  TComponent,
  TBuildMetrics = unknown,
> {
  componentManager: {
    clearPageSubscriptions?: (pageId: string) => void;
    getComponent: (pageId: string, componentName: string) => TComponent | null;
    getPageComponentInfo: (
      pathname: string,
    ) => PageMetafile<TBuildMetrics> | null;
    loadPageComponents: (
      pageId?: string,
      isCurrent?: () => boolean,
    ) => Promise<boolean>;
    subscribeComponent: (
      pageId: string,
      componentName: string,
      timeout?: number,
    ) => Promise<boolean>;
  };
  framework: string;
  hooks?: DocsRenderStrategyHooks<TBuildMetrics>;
  renderer: DocsRendererAdapter<TComponent>;
  validateRenderElement?: (element: Element) => boolean;
}

interface RenderPage {
  pageId: string;
  containers: Map<Element, RenderContainerInfo>;
  mounted: Set<Element>;
  observer?: IntersectionObserver;
}

export class DocsRenderStrategy<TComponent, TBuildMetrics = unknown> {
  private readonly Logger;
  private readonly options: DocsRenderStrategyOptions<
    TComponent,
    TBuildMetrics
  >;
  private activePage: RenderPage | null = null;

  public constructor(
    options: DocsRenderStrategyOptions<TComponent, TBuildMetrics>,
  ) {
    this.options = options;
    this.Logger = loggerInstance.getLoggerByGroup(
      getFrameworkRenderStrategyLogGroup(options.framework),
    );
  }

  private emitEvent(
    level: 'error' | 'info' | 'warn',
    message: string,
    payload?: unknown,
    elapsed?: () => LoggerElapsedLogOptions,
  ): void {
    if (level === 'error') {
      this.Logger.error(message, elapsed?.());
    } else {
      this.Logger[level](message, elapsed?.());
    }
    this.options.hooks?.onEvent?.({
      level,
      message,
      payload,
      scope: getFrameworkRenderStrategyLogGroup(this.options.framework),
    });
  }

  private updateRenderState(
    info: RenderContainerInfo,
    patch: Parameters<
      NonNullable<DocsRenderStrategyHooks<TBuildMetrics>['onRenderStateChange']>
    >[1],
  ): void {
    this.options.hooks?.onRenderStateChange?.(info, patch);
  }

  private getRenderMode(
    info: RenderContainerInfo,
    hasSsrContent: boolean,
  ): DocsRenderMode {
    if (info.renderDirective === 'ssr:only') {
      return 'ssr-only';
    }

    return info.renderDirective === 'client:only' || !hasSsrContent
      ? 'render'
      : 'hydrate';
  }

  private registerDetectedRender(info: RenderContainerInfo): void {
    const detectedAt = getRuntimeNow();
    const hasSsrContent = info.element.innerHTML.trim().length > 0;

    this.updateRenderState(info, {
      detectedAt,
      hasSsrContent,
      renderMode: this.getRenderMode(info, hasSsrContent),
      status:
        info.renderDirective === 'client:visible'
          ? 'waiting-visible'
          : 'detected',
      updatedAt: detectedAt,
    });
  }

  private async renderContainer(
    page: RenderPage,
    info: RenderContainerInfo,
    renderMode: 'hydrate' | 'render',
  ): Promise<void> {
    const { mounted, pageId } = page;
    const renderStart = getRuntimeNow();
    const hasSsrContent = info.element.innerHTML.trim().length > 0;

    this.updateRenderState(info, {
      hasSsrContent,
      renderMode,
      status: 'subscribing',
      updatedAt: renderStart,
    });

    try {
      const subscribed = await this.options.componentManager.subscribeComponent(
        pageId,
        info.renderComponent,
      );
      if (page !== this.activePage || !info.element.isConnected) {
        return;
      }
      const subscribeDurationMs = Number(
        (getRuntimeNow() - renderStart).toFixed(2),
      );

      if (!subscribed) {
        this.updateRenderState(info, {
          errorMessage: 'Component subscription failed',
          hasSsrContent,
          renderMode,
          status: 'failed',
          subscribeDurationMs,
          totalDurationMs: subscribeDurationMs,
        });
        return;
      }

      this.updateRenderState(info, {
        hasSsrContent,
        renderMode,
        status: 'rendering',
        subscribeDurationMs,
      });

      const component = this.options.componentManager.getComponent(
        pageId,
        info.renderComponent,
      );
      if (!component) {
        this.updateRenderState(info, {
          errorMessage: 'Component module missing',
          hasSsrContent,
          renderMode,
          status: 'skipped',
          subscribeDurationMs,
          totalDurationMs: Number((getRuntimeNow() - renderStart).toFixed(2)),
        });
        return;
      }

      if (!this.options.renderer.isRuntimeAvailable()) {
        this.updateRenderState(info, {
          errorMessage: 'Framework runtime is missing',
          hasSsrContent,
          renderMode,
          status: 'skipped',
          subscribeDurationMs,
          totalDurationMs: Number((getRuntimeNow() - renderStart).toFixed(2)),
        });
        return;
      }

      const invokeStart = getRuntimeNow();
      const invocation = { ...info, component, pageId };
      const result = this.options.renderer[renderMode](invocation);
      mounted.add(info.element);
      const renderResult = await result;
      if (page !== this.activePage) {
        return;
      }
      const invokeDurationMs = Number(
        (getRuntimeNow() - invokeStart).toFixed(2),
      );
      const totalDurationMs = Number(
        (getRuntimeNow() - renderStart).toFixed(2),
      );

      this.updateRenderState(info, {
        errorMessage: renderResult?.errorMessage,
        hasSsrContent,
        invokeDurationMs,
        renderMode: renderResult?.renderMode ?? renderMode,
        status: 'completed',
        subscribeDurationMs,
        totalDurationMs,
      });
    } catch (error) {
      if (page !== this.activePage) {
        return;
      }
      this.updateRenderState(info, {
        errorMessage: formatErrorMessage(error),
        hasSsrContent,
        renderMode,
        status: 'failed',
        totalDurationMs: Number((getRuntimeNow() - renderStart).toFixed(2)),
      });
    }
  }

  private observeContainer(
    page: RenderPage,
    container: RenderContainerInfo,
  ): void {
    page.observer ??= new IntersectionObserver((entries) => {
      if (page !== this.activePage) {
        return;
      }

      for (const { isIntersecting, target } of entries) {
        const info = page.containers.get(target);
        if (!isIntersecting || !info || !target.isConnected) {
          continue;
        }

        page.observer?.unobserve(target);
        const hasSsrContent = target.innerHTML.trim().length > 0;
        const renderMode = hasSsrContent ? 'hydrate' : 'render';
        this.updateRenderState(info, {
          hasSsrContent,
          renderMode,
          status: 'subscribing',
          visibleAt: getRuntimeNow(),
        });

        const renderVisibleElapsed = createElapsedTimer();
        this.renderContainer(page, info, renderMode).catch((error) => {
          this.emitEvent(
            'error',
            'visibility rendering failed',
            { message: formatErrorMessage(error) },
            renderVisibleElapsed,
          );
        });
      }
    });
    page.observer.observe(container.element);
  }

  private async renderContainers(
    page: RenderPage,
    containers: RenderContainerInfo[],
  ): Promise<void> {
    const tasks: Promise<void>[] = [];
    for (const info of containers) {
      switch (info.renderDirective) {
        case 'client:visible': {
          this.observeContainer(page, info);
          break;
        }
        case 'client:load': {
          tasks.push(this.renderContainer(page, info, 'hydrate'));
          break;
        }
        case 'client:only': {
          tasks.push(this.renderContainer(page, info, 'render'));
          break;
        }
      }
    }
    await Promise.allSettled(tasks);
  }

  public collectRenderContainers(): RenderContainerInfo[] {
    return collectRenderContainers({
      validateElement: this.options.validateRenderElement,
    });
  }

  public async executeRuntime(context: DocsRuntimeContext): Promise<void> {
    const renderContainers = this.collectRenderContainers();
    const previous = this.activePage;
    if (
      previous?.pageId === context.pageId &&
      previous.containers.size === renderContainers.length &&
      renderContainers.every((info) => previous.containers.has(info.element))
    ) {
      return;
    }

    this.cleanup();
    const page: RenderPage = {
      pageId: context.pageId,
      containers: new Map(renderContainers.map((info) => [info.element, info])),
      mounted: new Set(),
    };
    this.activePage = page;
    const isCurrent = () => page === this.activePage;
    for (const info of renderContainers) {
      this.registerDetectedRender(info);
    }

    const runtimeElapsed = createElapsedTimer();
    try {
      if (renderContainers.length === 0) {
        this.emitEvent(
          'info',
          'no framework render containers on current page',
          {
            pageId: context.pageId,
          },
        );
        if (!context.isInitialLoad) {
          await this.options.componentManager.loadPageComponents(
            context.pageId,
            isCurrent,
          );
        }
        return;
      }

      if (context.isInitialLoad) {
        await this.renderContainers(page, renderContainers);
        return;
      }

      const sync: RenderContainerInfo[] = [];
      const deferred: RenderContainerInfo[] = [];
      for (const info of renderContainers) {
        if (info.renderWithSpaSync && info.renderDirective !== 'client:only') {
          sync.push(info);
        } else {
          deferred.push(info);
        }
      }

      await Promise.all([
        this.options.componentManager.loadPageComponents(
          context.pageId,
          isCurrent,
        ),
        this.renderContainers(page, sync),
      ]);
      if (!isCurrent()) {
        return;
      }
      const componentInfo = this.options.componentManager.getPageComponentInfo(
        context.pageId,
      );
      if (componentInfo?.ssrInjectScript) {
        await this.options.renderer.executeSsrInjectScript?.(
          componentInfo.ssrInjectScript,
          isCurrent,
        );
      }
      if (isCurrent()) {
        await this.renderContainers(page, deferred);
      }
    } catch (error) {
      if (!isCurrent()) {
        return;
      }
      this.emitEvent(
        'error',
        'runtime execution failed',
        {
          componentCount: renderContainers.length,
          isInitialLoad: context.isInitialLoad,
          message: formatErrorMessage(error),
          pageId: context.pageId,
        },
        runtimeElapsed,
      );
    }
  }

  public cleanup(): void {
    const page = this.activePage;
    if (!page) {
      return;
    }
    this.activePage = null;
    page.observer?.disconnect();
    this.options.componentManager.clearPageSubscriptions?.(page.pageId);
    for (const element of page.mounted) {
      this.options.renderer.unmount?.(element);
    }
  }
}
