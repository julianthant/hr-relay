import type { Page } from "@playwright/test";
import { useEffect, useState } from "react";
import type { DashboardClient } from "../../../../../../src/dashboard/client/index.js";
import { DashboardClientProvider } from "../../../../../../src/dashboard/state/client-context.js";
import { RunStartDialog } from "../../../../../../src/dashboard/surfaces/run-start/run-start.js";
import { RUN_DIALOG_ACTOR, RUN_DIALOG_CATALOG, RUN_DIALOG_RERUN_SOURCE, RUN_DIALOG_WORKFLOW } from "../../../../fixtures/dashboard/run-dialog-story-fixtures.js";
import { SceneBinding } from "./scene-binding.js";
import { StoryFrame } from "./story-frame.js";

const SETTINGS_TOGGLED = "story-settings-toggled";
const noop = () => undefined;

function useSettingsOpen(): boolean {
  const [open, setOpen] = useState(false);
  useEffect(() => {
    const toggle = () => setOpen(was => !was);
    window.addEventListener(SETTINGS_TOGGLED, toggle);
    return () => window.removeEventListener(SETTINGS_TOGGLED, toggle);
  }, []);
  return open;
}

type DialogSceneProps = { client: DashboardClient; rerun?: boolean; before?: () => void; catalog?: typeof RUN_DIALOG_CATALOG; workflowId?: string };

export function DialogScene({ client, rerun, before, catalog = RUN_DIALOG_CATALOG, workflowId = RUN_DIALOG_WORKFLOW }: DialogSceneProps) {
  const settingsOpen = useSettingsOpen();
  before?.();
  return <StoryFrame><DashboardClientProvider client={client}><SceneBinding>
    <RunStartDialog open hidden={settingsOpen} onOpenChange={noop} catalog={catalog} panelWorkflowId={workflowId} actorId={RUN_DIALOG_ACTOR}
      settingsFix={{ open: noop, duoNotSetUp: true }} {...(rerun === true ? { rerun: { source: RUN_DIALOG_RERUN_SOURCE } } : {})} />
  </SceneBinding></DashboardClientProvider></StoryFrame>;
}

export async function visitSettings(page: Page): Promise<void> {
  const toggle = () => page.evaluate(name => { window.dispatchEvent(new Event(name)); }, SETTINGS_TOGGLED);
  await toggle();
  await page.getByRole("dialog").waitFor({ state: "hidden" });
  await toggle();
  await page.getByRole("dialog").waitFor();
}
