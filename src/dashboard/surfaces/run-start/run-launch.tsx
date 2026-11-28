import { useToasts } from "../../ds/ui.js";
import { Suspense, useEffect, useState, type ComponentProps } from "react";
import { preloadable } from "../../lib/preloadable.js";
import type { RunStartSurfaces as RunStartSurfacesComponent } from "./run-start.js";
import { runLaunchAppliedToast, type useRunLaunch } from "./run-launch-model.js";

const runStart = preloadable<ComponentProps<typeof RunStartSurfacesComponent>>(() => import("./run-start.js").then(module => module.RunStartSurfaces));
const RunStartSurfaces = runStart.Component;

/** Only this host couples launch dismissal to Intake takeover focus. */
export function RunLaunchHost({ controller, ...props }: Omit<ComponentProps<typeof RunStartSurfaces>, "open" | "onOpenChange" | "onCloseAutoFocus"> & {
  readonly controller: ReturnType<typeof useRunLaunch>;
}) {
  const { toast } = useToasts();
  const setOpen = controller.setOpen;
  const [opened, setOpened] = useState(false);
  useEffect(() => { runStart.preload().catch((error: unknown) => { window.reportError(error); }); }, []);
  useEffect(() => { if (controller.open) setOpened(true); }, [controller.open]);
  if (!opened && !controller.open) return null;
  return <Suspense fallback={null}><RunStartSurfaces {...props} rerunSource={controller.rerunSource} rerunInputText={controller.rerunInputText} rerunInOneClick={controller.rerunInOneClick} open={controller.open} onOpenChange={setOpen} onCloseAutoFocus={controller.closeFocus}
    onApplied={(workflowId, count, runId) => {
      toast(runLaunchAppliedToast({ label: props.catalog.find(workflow => workflow.id === workflowId)?.label ?? workflowId,
        count, rerun: controller.rerunSource !== undefined }));
      props.onApplied?.(workflowId, count, runId);
    }}
    onOpenIntake={(workflowId, sessionId) => { controller.handOffToIntake(); props.onOpenIntake?.(workflowId, sessionId); }} /></Suspense>;
}
