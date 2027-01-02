import { useCallback, useRef, useState, type RefObject } from "react";

export function useReadingPlace(settled: RefObject<number | undefined>) {
  const placed = useRef<number>(undefined);
  const reading = useRef<number>(undefined);
  const leave = useCallback((node: HTMLElement) => {
    if (settled.current === undefined) return;
    if (node.scrollTop === placed.current) settled.current = undefined;
    else reading.current = node.scrollTop;
  }, [settled]);
  const enter = useCallback((node: HTMLElement) => {
    if (reading.current !== undefined) node.scrollTop = reading.current;
    reading.current = undefined;
  }, []);
  return { placed, keep: { leave, enter } };
}

type ReadingPlace = Readonly<{ leave: (node: HTMLElement) => void; enter: (node: HTMLElement) => void }>;

export function useScrollerNode(scroller: RefObject<HTMLDivElement | null>, resized: () => void, { leave, enter }: ReadingPlace) {
  const [viewport, setViewport] = useState<HTMLDivElement | null>(null);
  const attachScroller = useCallback((node: HTMLDivElement | null) => {
    scroller.current = node;
    setViewport(node);
    if (node === null) return undefined;
    enter(node);
    const observer = new ResizeObserver(resized);
    observer.observe(node);
    return () => {
      leave(node);
      observer.disconnect();
      scroller.current = null;
      setViewport(null);
    };
  }, [scroller, resized, leave, enter]);
  return { viewport, attachScroller };
}
