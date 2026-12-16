import { useState } from "react";

const INTAKE_LIST_PAGE_SIZE = 10;

export type IntakeListPage<T> = Readonly<{
  items: readonly T[];
  pageIndex: number;
  pageCount: number;
  firstItem: number;
  lastItem: number;
  totalItems: number;
}>;

export type IntakeListPageController<T> = IntakeListPage<T> & Readonly<{
  goToPage: (pageIndex: number) => void;
}>;

export type IntakeListSelection = Readonly<{
  owner: string;
  totalItems: number;
  pageIndex: number;
}>;

function intakeListPageCount(totalItems: number): number {
  if (!Number.isInteger(totalItems) || totalItems < 0) {
    throw new Error(`intake list item count ${String(totalItems)} is not a non-negative integer`);
  }
  return Math.max(1, Math.ceil(totalItems / INTAKE_LIST_PAGE_SIZE));
}

function assertIntakeListPageIndex(totalItems: number, pageIndex: number): number {
  const pageCount = intakeListPageCount(totalItems);
  if (!Number.isInteger(pageIndex) || pageIndex < 0 || pageIndex >= pageCount) {
    throw new Error(
      `intake list page ${String(pageIndex + 1)} is outside ${String(pageCount)} ${pageCount === 1 ? "page" : "pages"} for ${String(totalItems)} ${totalItems === 1 ? "item" : "items"}`,
    );
  }
  return pageCount;
}

export function intakeListPage<T>(items: readonly T[], pageIndex: number): IntakeListPage<T> {
  const pageCount = assertIntakeListPageIndex(items.length, pageIndex);
  const start = pageIndex * INTAKE_LIST_PAGE_SIZE;
  const pageItems = items.slice(start, start + INTAKE_LIST_PAGE_SIZE);
  return {
    items: pageItems,
    pageIndex,
    pageCount,
    firstItem: items.length === 0 ? 0 : start + 1,
    lastItem: start + pageItems.length,
    totalItems: items.length,
  };
}

export function intakeListPageForSelection<T>(
  items: readonly T[],
  owner: string,
  selection: IntakeListSelection,
): IntakeListPage<T> {
  assertIntakeListPageIndex(selection.totalItems, selection.pageIndex);
  const pageCount = intakeListPageCount(items.length);
  const pageIndex = selection.owner === owner
    ? selection.totalItems === items.length
      ? selection.pageIndex
      : Math.min(selection.pageIndex, pageCount - 1)
    : 0;
  return intakeListPage(items, pageIndex);
}

export function useIntakeListPage<T>(owner: string, items: readonly T[]): IntakeListPageController<T> {
  const [selection, setSelection] = useState<IntakeListSelection>({ owner, totalItems: items.length, pageIndex: 0 });
  const page = intakeListPageForSelection(items, owner, selection);
  if (selection.owner !== owner || selection.totalItems !== items.length || selection.pageIndex !== page.pageIndex) {
    setSelection({ owner, totalItems: items.length, pageIndex: page.pageIndex });
  }
  return {
    ...page,
    goToPage: (nextPageIndex) => {
      intakeListPage(items, nextPageIndex);
      setSelection({ owner, totalItems: items.length, pageIndex: nextPageIndex });
    },
  };
}
