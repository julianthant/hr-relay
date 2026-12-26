import { nativeModifier } from "../../../lib/keyboard.js";
import { useCallback, useRef, useState } from "react";
import { ChevronDown, ChevronUp, Search, X } from "lucide-react";
import { IconButton, SearchInput } from "../../../ds/ui.js";
import type { LogTools } from "./log-feed.js";

export function LogSearch({ tools, onOpenChange }: { tools: LogTools; onOpenChange: (open: boolean) => void }) {
  const [open, setOpen] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const refocusIcon = useRef(false);
  const attachInput = useCallback((node: HTMLInputElement | null) => {
    input.current = node;
    node?.focus();
  }, []);
  const attachIcon = useCallback((node: HTMLButtonElement | null) => {
    if (node === null || !refocusIcon.current) return;
    refocusIcon.current = false;
    node.focus();
  }, []);
  const change = (next: boolean) => { setOpen(next); onOpenChange(next); };
  const close = () => {
    tools.setQuery("");
    refocusIcon.current = true;
    change(false);
  };
  const blocked = tools.searchBlocked;
  if (!open) return <IconButton ref={attachIcon} size="md" label="Search logs" disabled={blocked} icon={<Search aria-hidden className="size-4" />} onClick={() => change(true)} />;
  const none = tools.query.trim() !== "" && tools.total === 0;
  return <div role="search" className="w-[360px] min-w-[200px] max-w-full" onKeyDownCapture={event => {
    if (nativeModifier(event)) return;
    if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); close(); }
    else if (event.key === "Enter" && event.target === input.current) { event.preventDefault(); tools.step(event.shiftKey ? -1 : 1); }
  }}>
    <SearchInput ref={attachInput} aria-label="Search logs" placeholder="Search logs" className="w-full" disabled={blocked} value={tools.query} onChange={event => tools.setQuery(event.target.value)}
      trailing={<>
        {!blocked && tools.query.trim() !== "" && <span role="status" className={none || tools.searchFailed ? "shrink-0 whitespace-nowrap text-caption text-ui-danger" : "shrink-0 whitespace-nowrap text-caption tabular-nums text-ui-secondary"}>{tools.searchFailed ? "Search unavailable" : none ? "No matches" : `${tools.position} of ${tools.total}`}</span>}
        <IconButton size="xs" label="Previous match" icon={<ChevronUp aria-hidden className="size-4" />} disabled={tools.total === 0} onClick={() => tools.step(-1)} />
        <IconButton size="xs" label="Next match" icon={<ChevronDown aria-hidden className="size-4" />} disabled={tools.total === 0} onClick={() => tools.step(1)} />
        <IconButton size="xs" label="Close search" icon={<X aria-hidden className="size-4" />} onClick={close} />
      </>} />
  </div>;
}
