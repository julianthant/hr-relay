import { CornerDownRight } from "lucide-react";
import { cn } from "../../lib/class-names.js";
import { dsIcon } from "../../ds/theme/tokens.js";
import { workflowHarnessOfName, type WorkflowHarnessMarking } from "../workflows/workflow-category.js";

export function WorkflowHarnessTag({
  harness,
  className,
}: {
  harness: WorkflowHarnessMarking;
  className?: string;
}) {
  const of = workflowHarnessOfName(harness);
  return (
    <span
      title={`Test of one step in ${of}`}
      className={cn("inline-flex shrink-0 items-center", className)}
    >
      <CornerDownRight aria-hidden className={cn(dsIcon.sm, "text-[color:var(--ds-fg-faint)]")} />
      <span className="sr-only">{`, test of one step in ${of}`}</span>
    </span>
  );
}
