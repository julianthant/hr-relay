import { useToasts } from "../../ds/ui.js";
import type { ComponentProps } from "react";
import { RunStartSurfaces } from "./run-start.js";
import { runLaunchAppliedToast, type useRunLaunch } from "./run-launch-model.js";

export function RunLaunchHost({ controller, ...props }: Omit<ComponentProps<typeof RunStartSurfaces>, "open" | "onOpenChange" | "onCloseAutoFocus" | "rerunSource" | "rerunInputText" | "rerunInOneClick"> & {
  readonly controller: ReturnType<typeof useRunLaunch>;
}) {
  const { toast } = useToasts();
  return <RunStartSurfaces {...props} rerunSource={controller.rerunSource} rerunInputText={controller.rerunInputText} rerunInOneClick={controller.rerunInOneClick}
    open={controller.open} onOpenChange={controller.setOpen} onCloseAutoFocus={controller.closeFocus}
    onApplied={(workflowId, count, runId) => {
      toast(runLaunchAppliedToast({ label: props.catalog.find(workflow => workflow.id === workflowId)?.label ?? workflowId,
        count, rerun: controller.rerunSource !== undefined }));
      props.onApplied?.(workflowId, count, runId);
    }}
    onOpenIntake={(workflowId, sessionId) => { controller.handOffToIntake(); props.onOpenIntake?.(workflowId, sessionId); }} />;
}
