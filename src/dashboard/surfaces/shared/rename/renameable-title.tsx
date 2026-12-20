import { useRef, useState, type HTMLAttributes, type ReactNode } from "react";
import { Input } from "../../../ds/ui.js";
import { cn } from "../../../lib/class-names.js";

export function RenameableTitle({
  name,
  onRename,
  heading = false,
  className,
  inputClassName,
  children,
  ...props
}: Omit<HTMLAttributes<HTMLElement>, "onDoubleClick"> & {
  name: string;
  onRename?: (name: string) => void;
  heading?: boolean;
  children?: ReactNode;
  inputClassName?: string;
}) {
  const [draft, setDraft] = useState<string>();
  const closed = useRef(false);
  const input = useRef<HTMLInputElement>(null);
  if (draft !== undefined && onRename === undefined) setDraft(undefined);
  if (draft !== undefined && onRename !== undefined) {
    const finish = (save: boolean) => {
      if (closed.current) return;
      closed.current = true;
      if (save) onRename(draft.trim());
      setDraft(undefined);
    };
    return (
      <Input
        ref={input}
        autoFocus
        aria-label="Run name"
        value={draft}
        className={cn("h-7 min-w-0 flex-1 font-semibold", inputClassName)}
        onChange={(event) => setDraft(event.target.value)}
        onClick={(event) => event.stopPropagation()}
        onFocus={(event) => event.currentTarget.select()}
        onBlur={(event) => {
          if (input.current === event.currentTarget) finish(true);
        }}
        onKeyDown={(event) => {
          event.stopPropagation();
          if (event.key === "Enter") {
            event.preventDefault();
            finish(true);
          }
          if (event.key === "Escape") {
            event.preventDefault();
            finish(false);
          }
        }}
      />
    );
  }
  const Tag = heading ? "h2" : "span";
  return (
    <Tag
      {...props}
      className={className}
      onDoubleClick={onRename === undefined ? undefined : (event) => {
        event.stopPropagation();
        closed.current = false;
        setDraft(name);
      }}
    >
      {children ?? name}
    </Tag>
  );
}
