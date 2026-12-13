import { GripVertical } from "lucide-react";
import { cn } from "../../lib/class-names.js";
import { IconButton } from "./primitives-core.js";
import {
  rankedHandleKeyDown,
  useRankedList,
  type DsRankedItem,
  type RankedListState,
} from "./ranked-list-model.js";
import { dsIcon } from "../theme/tokens.js";

function RankedRow({
  item,
  index,
  total,
  disabled,
  list,
}: {
  item: DsRankedItem;
  index: number;
  total: number;
  disabled: boolean;
  list: RankedListState;
}) {
  return (
    <li
      className="ds-ranked-item"
      data-dragging={list.draggedId === item.id ? "true" : undefined}
      data-drop-target={list.dropTargetId === item.id ? "true" : undefined}
      onDragOver={(event) => list.onItemDragOver(event, item.id)}
      onDrop={(event) => list.onItemDrop(event, item.id)}
    >
      <span className="ds-ranked-position" aria-hidden="true">{index + 1}</span>
      <IconButton
        type="button"
        label={`Move ${item.label}. Position ${index + 1} of ${total}. Use arrow keys to reorder.`}
        aria-keyshortcuts="ArrowUp ArrowDown"
        disabled={disabled}
        variant="ghost"
        size="sm"
        draggable={!disabled}
        onKeyDown={(event) => rankedHandleKeyDown(event, list.move, item.id, index)}
        onDragStart={(event) => list.onHandleDragStart(event, item.id)}
        onDragEnd={list.clearDrag}
        icon={<GripVertical aria-hidden className={dsIcon.sm} />}
        className="ds-ranked-handle"
      />
      <span className="ds-ranked-label">
        {item.content ?? item.label}
        {item.description && <span className="ds-field-description block">{item.description}</span>}
      </span>
      {item.role && <span className="ds-ranked-role">{item.role}</span>}
      {item.actions}
    </li>
  );
}

export function RankedList({
  label,
  items,
  onReorder,
  disabled = false,
  className,
}: {
  label: string;
  items: readonly DsRankedItem[];
  onReorder: (items: DsRankedItem[]) => void;
  disabled?: boolean;
  className?: string;
}) {
  const list = useRankedList({ items, onReorder, disabled });
  return (
    <>
      <ol aria-label={label} aria-disabled={disabled || undefined} className={cn("ds-ranked-list", className)}>
        {items.map((item, index) => (
          <RankedRow key={item.id} item={item} index={index} total={items.length} disabled={disabled} list={list} />
        ))}
      </ol>
      <span className="ds-ranked-live" role="status" aria-live="polite" aria-atomic="true">
        {list.announcement}
      </span>
    </>
  );
}
