import { REACT_DEV_ROOT_KEY } from '#shared/constants/react-hmr';
import type React from 'react';
import type { Root } from 'react-dom/client';

interface ManagedReactRenderState {
  component: React.ComponentType<Record<string, string>>;
  root: Root;
}

const reactRenderRootStore = new WeakMap<Element, ManagedReactRenderState>();
const initialRoot: unique symbol = Symbol.for(REACT_DEV_ROOT_KEY);
type ReactContainer = Element & { [initialRoot]?: ManagedReactRenderState };

const getReactRenderState = (element: ReactContainer) =>
  reactRenderRootStore.get(element) ?? element[initialRoot];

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
  getReactRenderState(element)?.root;

export const unmountReactRoot = (element: ReactContainer): void => {
  const root = getReactRenderRoot(element);
  reactRenderRootStore.delete(element);
  delete element[initialRoot];
  root?.unmount();
};

export const getReactRenderedComponent = (
  element: Element,
): React.ComponentType<Record<string, string>> | undefined =>
  getReactRenderState(element)?.component;
