import { nativeModifier } from "../../../lib/keyboard.js";
import { useCallback, useRef } from "react";
import { ChevronDown, ChevronUp, X } from "lucide-react";
import { cn } from "../../../lib/class-names.js";
import { dsElev, dsLayer } from "../../../ds/theme/tokens.js";
import { IconButton, SearchInput } from "../../../ds/ui.js";
import type { LogTools } from "./log-feed.js";

export function LogSearch({ tools, onClose }: { tools: LogTools; onClose: () => void }) {
  const input = useRef<HTMLInputElement>(null);
  const attachInput = useCallback((node: HTMLInputElement | null) => {
    input.current = node;
    node?.focus();
  }, []);
  const blocked = tools.searchBlocked;
  const none = tools.query.trim() !== "" && tools.total === 0;
  return <div role="search" className={cn("absolute right-4 top-full mt-1.5 w-88 max-w-[calc(100%-32px)] rounded-full", dsElev.mid, dsLayer.sticky)} onKeyDownCapture={event => {
    if (nativeModifier(event)) return;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      onClose();
    } else if (event.key === "Enter" && event.target === input.current) {
      event.preventDefault();
      tools.step(event.shiftKey ? -1 : 1);
    }
  }}>
    <SearchInput ref={attachInput} aria-label="Search logs" placeholder="Search logs" className="w-full" disabled={blocked} value={tools.query} onChange={event => tools.setQuery(event.target.value)}
      trailing={<>
        {!blocked && tools.query.trim() !== "" && <span role="status" className={none || tools.searchFailed ? "shrink-0 whitespace-nowrap text-caption text-ui-danger" : "shrink-0 whitespace-nowrap text-caption tabular-nums text-ui-secondary"}>{tools.searchFailed ? "Search unavailable" : none ? "No matches" : `${tools.position} of ${tools.total}`}</span>}
        <span className="flex shrink-0 gap-0.5">
          <IconButton size="xs" label="Previous match" icon={<ChevronUp aria-hidden className="size-4" />} disabled={tools.total === 0} onClick={() => tools.step(-1)} />
          <IconButton size="xs" label="Next match" icon={<ChevronDown aria-hidden className="size-4" />} disabled={tools.total === 0} onClick={() => tools.step(1)} />
          <IconButton size="xs" label="Close search" icon={<X aria-hidden className="size-4" />} onClick={onClose} />
        </span>
      </>} />
  </div>;
}
