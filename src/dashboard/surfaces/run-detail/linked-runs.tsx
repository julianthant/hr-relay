import { useRef, useState, type KeyboardEvent } from "react";
import { ArrowUpRight, GitBranch } from "lucide-react";
import { IconButton, Popover, PopoverContent, PopoverTrigger, Tooltip } from "../../ds/ui.js";
import { dsFocus } from "../../ds/theme/tokens.js";
import { cn } from "../../lib/class-names.js";
import type { LinkedRunWire } from "../queue/queue-model.js";
import type { LinkedRunEntry } from "./linked-runs-model.js";

function LinkedRunRow({ entry, onChoose }: Readonly<{ entry: LinkedRunEntry; onChoose: () => void }>) {
  return <button type="button" onClick={onChoose} className={cn("flex min-h-10 w-full items-center gap-3 rounded-md px-2 py-2 text-left text-body hover:bg-ui-hover", dsFocus)}>
    <span className="min-w-0 flex-1"><Tooltip content={entry.name} whenCut><span className="block truncate text-ui-primary">{entry.name}</span></Tooltip>
      <span className="flex gap-1 text-caption text-ui-muted"><span className="min-w-0 truncate">{entry.relation === "Parent" ? `Parent · ${entry.workflow}` : entry.relation}</span><span aria-hidden>·</span><span className="shrink-0">{entry.status}</span></span></span>
    <ArrowUpRight aria-hidden className="size-4 shrink-0 text-ui-muted" />
  </button>;
}

export function LinkedRunsButton({ entries, onOpen }: { entries: readonly LinkedRunEntry[]; onOpen?: (target: LinkedRunWire) => void }) {
  const [open, setOpen] = useState(false);
  const list = useRef<HTMLUListElement>(null);
  if (entries.length === 0) return null;
  const move = (event: KeyboardEvent<HTMLUListElement>) => {
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    const rows = [...list.current?.querySelectorAll<HTMLButtonElement>("button") ?? []];
    if (rows.length === 0) return;
    event.preventDefault();
    const at = rows.indexOf(document.activeElement as HTMLButtonElement), step = event.key === "ArrowDown" ? 1 : -1;
    rows[(at + step + rows.length) % rows.length]?.focus();
  };
  return <Popover open={open} onOpenChange={setOpen}>
    <PopoverTrigger asChild><IconButton size="md" label={`Linked runs (${entries.length})`} icon={<GitBranch aria-hidden className="size-4" />} /></PopoverTrigger>
    <PopoverContent title="Linked runs" align="end" width="md" hideClose>
      <ul ref={list} onKeyDown={move} className="m-0 list-none space-y-1 p-0">{entries.map(entry => <li key={entry.target.runId}>
        <LinkedRunRow entry={entry} onChoose={() => {
          setOpen(false);
          onOpen?.(entry.target);
        }} />
      </li>)}</ul>
    </PopoverContent>
  </Popover>;
}
