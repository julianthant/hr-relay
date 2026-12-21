import { useToasts } from "../../ds/primitives/toast-model.js";
import type { ComponentProps } from "react";
import { RunStartDialog } from "./run-start.js";
import { runLaunchAppliedToast, type useRunLaunch } from "./run-launch-model.js";

export function RunLaunchHost({ controller, ...props }: Omit<ComponentProps<typeof RunStartDialog>, "open" | "onOpenChange" | "onCloseAutoFocus" | "rerun"> & {
  readonly controller: ReturnType<typeof useRunLaunch>;
  readonly onOpenIntake?: (workflowId: string, intakeSessionId: string) => void;
}) {
  const { toast } = useToasts();
  const { rerunSource } = controller;
  const rerun = rerunSource === undefined ? undefined : { source: rerunSource, inputText: controller.rerunInputText, oneClick: controller.rerunInOneClick };
  return <RunStartDialog {...props} rerun={rerun} open={controller.open} onOpenChange={controller.setOpen} onCloseAutoFocus={controller.closeFocus}
    onApplied={(workflowId, count, runId, partitionDay) => {
      const label = props.catalog.find(workflow => workflow.id === workflowId)?.label ?? workflowId;
      toast(partitionDay === undefined ? runLaunchAppliedToast({ label, count, rerun: rerunSource !== undefined })
        : runLaunchAppliedToast({ label, rerun: false }));
      if (partitionDay === undefined) props.onApplied?.(workflowId, count, runId);
      else props.onApplied?.(workflowId, count, runId, partitionDay);
    }} />;
}
