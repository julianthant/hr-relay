import { useContext, useState, type ComponentProps } from "react";
import { Disclosure } from "../../../ds/ui.js";
import { SettingsSearchTargetContext } from "./settings-search-target-model.js";

export function SettingsSearchDisclosure({ paths, defaultOpen, ...props }: Omit<ComponentProps<typeof Disclosure>, "open" | "onOpenChange" | "meta" | "summaryClassName" | "title"> & {
  paths: readonly string[];
}) {
  const [open, setOpen] = useState(defaultOpen ?? false);
  const [arrival, setArrival] = useState<{ readonly target: string; readonly visit: number } | undefined | null>(null);
  const { target: searchTarget, visit } = useContext(SettingsSearchTargetContext);
  const matched = searchTarget !== undefined && paths.some(path => searchTarget === path || searchTarget.startsWith(`${path}.`));
  const current = matched ? { target: searchTarget, visit } : undefined;
  if (arrival === null || arrival?.target !== current?.target || arrival?.visit !== current?.visit) {
    setArrival(current);
    if (current !== undefined) setOpen(true);
  }
  return <Disclosure {...props} open={open} onOpenChange={setOpen} />;
}
