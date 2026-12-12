import type React from 'react';
import type { Root } from 'react-dom/client';

interface ManagedReactRenderState {
  component: React.ComponentType<Record<string, string>>;
  root: Root;
}

const reactRenderRootStore = new WeakMap<Element, ManagedReactRenderState>();

export const rememberReactRenderState = (
  element: Element,
  root: Root,
  component: React.ComponentType<Record<string, string>>,
): void => {
  reactRenderRootStore.set(element, {
    component,
    root,
  });
};

export const getReactRenderRoot = (element: Element): Root | undefined =>
  reactRenderRootStore.get(element)?.root;

export const unmountReactRoot = (element: Element): void => {
  const root = getReactRenderRoot(element);
  reactRenderRootStore.delete(element);
  root?.unmount();
};

export const getReactRenderedComponent = (
  element: Element,
): React.ComponentType<Record<string, string>> | undefined =>
  reactRenderRootStore.get(element)?.component;
