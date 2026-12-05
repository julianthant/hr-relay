import { useLayoutEffect, type RefObject } from "react";

/** Slides `indicator` under the item of `list` marked `data-state="active"`; the pill switcher passes its own `item` selector. */
export function useTabIndicator(list: RefObject<HTMLElement | null>, indicator: RefObject<HTMLSpanElement | null>, item = '[role="tab"]'): void {
  useLayoutEffect(() => {
    const container = list.current, marker = indicator.current;
    if (container === null || marker === null) return undefined;
    const update = () => {
      const active = container.querySelector<HTMLElement>(`${item}[data-state="active"]`);
      if (active === null || active.getClientRects().length === 0) { marker.hidden = true; return; }
      marker.hidden = false;
      marker.style.setProperty("--indicator-x", `${active.offsetLeft}px`);
      marker.style.setProperty("--indicator-w", `${active.offsetWidth}`);
    };
    const resize = new ResizeObserver(update);
    const observe = () => {
      resize.disconnect(); resize.observe(container);
      for (const tab of container.querySelectorAll(item)) resize.observe(tab);
      update();
    };
    const mutations = new MutationObserver(observe);
    mutations.observe(container, { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ["data-state"] });
    observe();
    container.dataset.indicatorReady = "true";
    return () => { resize.disconnect(); mutations.disconnect(); delete container.dataset.indicatorReady; };
  }, [list, indicator, item]);
}
