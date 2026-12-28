import { Component, createElement, lazy, useState, type ComponentType } from "react";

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
  const deferred = () => lazy(() => preload().then(component => ({ default: component })));
  let Lazy = deferred();
  class Deferred extends Component<Props> {
    private readonly shown = Lazy;

    override componentDidCatch(error: Error) {
      if (!loaded && this.shown === Lazy) Lazy = deferred();
      throw error;
    }

    override render() {
      return createElement(this.shown, this.props);
    }
  }
  function Preloadable(props: Props) {
    const [Shown] = useState<ComponentType<Props>>(() => loaded ?? Deferred);
    return createElement(Shown, props);
  }
  const subscribe = (changed: () => void) => {
    let active = true;
    preload().then(() => { if (active) changed(); }, (error: unknown) => { window.reportError(error); });
    return () => { active = false; };
  };
  return { Component: Preloadable, preload, subscribe, ready: () => loaded !== undefined };
}
