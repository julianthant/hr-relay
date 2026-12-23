import { createContext, useContext } from "react";

export interface PageRow {
  readonly title: HTMLElement | null;
  readonly actions: HTMLElement | null;
}

export const PageRowContext = createContext<PageRow | undefined>(undefined);

export function usePageRow(): PageRow | undefined {
  return useContext(PageRowContext);
}
