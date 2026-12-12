import { useState, type DragEvent, type KeyboardEvent, type ReactNode } from "react";

export interface DsRankedItem {
  id: string;
  label: string;
  content?: ReactNode;
  actions?: ReactNode;
  description?: string;
  role?: string;
}

interface RankedListOptions {
  items: readonly DsRankedItem[];
  onReorder: (items: DsRankedItem[]) => void;
  disabled: boolean;
}

type MoveItem = (fromId: string, toIndex: number) => void;

function reorderItems(items: readonly DsRankedItem[], fromId: string, toIndex: number) {
  const fromIndex = items.findIndex((item) => item.id === fromId);
  if (fromIndex < 0 || toIndex < 0 || toIndex >= items.length || fromIndex === toIndex) return null;
  const next = [...items];
  const [item] = next.splice(fromIndex, 1);
  if (!item) return null;
  next.splice(toIndex, 0, item);
  return { next, item };
}

function dropFinalIndex(items: readonly DsRankedItem[], sourceId: string, targetId: string, event: DragEvent<HTMLLIElement>) {
  const fromIndex = items.findIndex((item) => item.id === sourceId);
  const targetIndex = items.findIndex((item) => item.id === targetId);
  const targetRect = event.currentTarget.getBoundingClientRect();
  const afterTarget = event.clientY >= targetRect.top + targetRect.height / 2;
  return targetIndex + Number(afterTarget) - Number(fromIndex < targetIndex);
}

export function rankedHandleKeyDown(event: KeyboardEvent<HTMLButtonElement>, move: MoveItem, id: string, index: number) {
  if (event.key === "ArrowUp") {
    event.preventDefault();
    move(id, index - 1);
  } else if (event.key === "ArrowDown") {
    event.preventDefault();
    move(id, index + 1);
  }
}

function useRankedMove({ items, onReorder, disabled }: RankedListOptions) {
  const [announcement, setAnnouncement] = useState("");
  const move: MoveItem = (fromId, toIndex) => {
    if (disabled) return;
    const moved = reorderItems(items, fromId, toIndex);
    if (!moved) return;
    onReorder(moved.next);
    setAnnouncement(`${moved.item.label} moved to position ${toIndex + 1} of ${items.length}.`);
  };
  return { move, announcement };
}

export function useRankedList(options: RankedListOptions) {
  const { items, disabled } = options;
  const { move, announcement } = useRankedMove(options);
  const [draggedId, setDraggedId] = useState<string | null>(null);
  const [dropTargetId, setDropTargetId] = useState<string | null>(null);

  const clearDrag = () => {
    setDraggedId(null);
    setDropTargetId(null);
  };

  const onHandleDragStart = (event: DragEvent<HTMLButtonElement>, id: string) => {
    if (disabled) {
      event.preventDefault();
      return;
    }
    setDraggedId(id);
    event.dataTransfer.effectAllowed = "move";
    event.dataTransfer.setData("text/plain", id);
  };

  const onItemDrop = (event: DragEvent<HTMLLIElement>, targetId: string) => {
    event.preventDefault();
    const sourceId = event.dataTransfer.getData("text/plain") || draggedId;
    if (disabled || !sourceId || sourceId === targetId) {
      clearDrag();
      return;
    }
    move(sourceId, dropFinalIndex(items, sourceId, targetId, event));
    clearDrag();
  };

  const onItemDragOver = (event: DragEvent<HTMLLIElement>, id: string) => {
    if (!disabled && draggedId) {
      event.preventDefault();
      setDropTargetId(id);
    }
  };

  return { move, announcement, draggedId, dropTargetId, clearDrag, onHandleDragStart, onItemDrop, onItemDragOver };
}

export type RankedListState = ReturnType<typeof useRankedList>;
