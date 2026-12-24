import { createElement, lazy, useState, type ComponentType } from "react";

export function preloadable<Props extends object>(load: () => Promise<ComponentType<Props>>) {
  let loaded: ComponentType<Props> | undefined;
  let pending: Promise<ComponentType<Props>> | undefined;
  const preload = () => pending ??= load().then(
    component => (loaded = component),
    (error: unknown) => {
      pending = undefined;
      throw error;
    },
  );
  const Lazy = lazy(() => preload().then(component => ({ default: component })));
  function Preloadable(props: Props) {
    const [Shown] = useState<ComponentType<Props> | typeof Lazy>(() => loaded ?? Lazy);
    return createElement(Shown, props);
  }
  return { Component: Preloadable, preload, ready: () => loaded !== undefined };
}
