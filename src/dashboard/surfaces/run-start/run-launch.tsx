import { useToasts } from "../../ds/primitives/toast-model.js";
import type { ComponentProps } from "react";
import { RunStartDialog } from "./run-start.js";
import { runLaunchAppliedToast, type useRunLaunch } from "./run-launch-model.js";

export function RunLaunchHost({ controller, rerunName, ...props }: Omit<ComponentProps<typeof RunStartDialog>, "open" | "onOpenChange" | "onCloseAutoFocus" | "rerun"> & {
  readonly controller: ReturnType<typeof useRunLaunch>;
  readonly rerunName?: string | undefined;
}) {
  const { toast } = useToasts();
  const { rerunSource } = controller;
  const rerun = rerunSource === undefined ? undefined : {
    source: rerunSource, displayName: rerunName, inputText: controller.rerunInputText, oneClick: controller.rerunInOneClick,
  };
  return <RunStartDialog {...props} rerun={rerun} open={controller.open} onOpenChange={controller.setOpen} onCloseAutoFocus={controller.closeFocus}
    onApplied={(workflowId, count, runId, receipt) => {
      toast(runLaunchAppliedToast({ count, rerun: rerunSource !== undefined, receipt }));
      props.onApplied?.(workflowId, count, runId, receipt);
    }} />;
}
