import { useViewState } from "../../../app/navigation/view-route-model.js";
import { shortcutActionForEvent, shortcutLabel, useShortcutPreferences } from "../../settings/navigation/keyboard-preferences-model.js";
import { useContext, useEffect, useRef, useState } from "react";
import { FirstScreenRevealedContext } from "../../../app/startup/first-screen.js";
import { Search } from "lucide-react";
import { IconButton, Tooltip } from "../../../ds/ui.js";
import type { NavbarData, NavbarSearchResult } from "./navbar-view-model.js";
import { visibleFocusTarget } from "../mac-window-model.js";
import { SearchPalette } from "./search-palette.js";
import type { PaletteAction, PaletteWorkflow } from "./search-palette-model.js";

export function RailSearch({ data, workflows, startKey, onAction, onWorkflow, onResult }: {
  data: NavbarData; workflows: readonly PaletteWorkflow[]; startKey?: string;
  onAction: (action: PaletteAction, spreadsheet?: string, close?: () => void) => void; onWorkflow: (id: string) => void;
  onResult: (result: NavbarSearchResult, opened: () => void, refused: (message: string) => void) => void;
}) {
  const preferences = useShortcutPreferences();
  const [open, setOpen] = useViewState("search", false);
  const [query, setQuery] = useViewState("searchQuery", "", "replace");
  const [notice, setNotice] = useState("");
  const trigger = useRef<HTMLElement | null>(null);
  const revealed = useContext(FirstScreenRevealedContext);
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const target = event.target;
      if (target instanceof HTMLElement && target.closest("input, textarea, select, [contenteditable=true], [role=dialog], [role=menu]")) return;
      if (!revealed || event.defaultPrevented || event.isComposing || shortcutActionForEvent(event, preferences) !== "search") return;
      event.preventDefault();
      if (target instanceof HTMLElement && target !== document.body) trigger.current = target;
      setQuery("");
      setOpen(true);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [preferences, setOpen, setQuery, revealed]);
  return <div className="rail-search">
    <Tooltip side="bottom" content="Search" shortcut={preferences.bindings.search[0] && shortcutLabel(preferences.bindings.search[0])}>
      <IconButton ref={node => { if (node && !trigger.current?.isConnected) trigger.current = node; }} variant="ghost" size="sm" label="Search" title="" aria-haspopup="dialog" aria-expanded={open}
        icon={<Search aria-hidden className="size-4" />} onClick={event => {
          trigger.current = event.currentTarget;
          setQuery("");
          setOpen(true);
        }} />
    </Tooltip>
    <SearchPalette open={open && revealed} onOpenChange={next => { setOpen(next); setQuery(""); if (!next) setNotice(""); }} query={query} onQuery={value => { setQuery(value); setNotice(""); }}
      data={data} workflows={workflows} startKey={startKey} notice={notice}
      handlers={{ onAction, onWorkflow, onRun: result => onResult(result, () => { setOpen(false); setNotice(""); }, setNotice) }}
      onCloseAutoFocus={event => {
        event.preventDefault();
        if (trigger.current !== null) visibleFocusTarget(trigger.current).focus();
      }} />
  </div>;
}
