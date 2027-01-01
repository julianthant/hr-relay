import type { Page } from "@playwright/test";
import { useEffect, useState } from "react";
import type { DashboardClient } from "../../../../../../src/dashboard/client/index.js";
import { DashboardAccessContext } from "../../../../../../src/dashboard/state/client-context-model.js";
import { DashboardClientProvider } from "../../../../../../src/dashboard/state/client-context.js";
import type { RunStartStage } from "../../../../../../src/dashboard/surfaces/run-start/run-dialog-model.js";
import { RunStartDialog } from "../../../../../../src/dashboard/surfaces/run-start/run-start.js";
import {
  RUN_DIALOG_ACTOR, RUN_DIALOG_CATALOG, RUN_DIALOG_RERUN_SOURCE, RUN_DIALOG_TYPED, RUN_DIALOG_WORKFLOW,
} from "../../../../fixtures/dashboard/run-dialog-story-fixtures.js";
import type { Story } from "../story-catalogue.js";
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

type DialogSceneProps = { client: DashboardClient; rerun?: boolean; catalog?: typeof RUN_DIALOG_CATALOG; workflowId?: string };

function DialogScene({ client, rerun, catalog = RUN_DIALOG_CATALOG, workflowId = RUN_DIALOG_WORKFLOW }: DialogSceneProps) {
  const settingsOpen = useSettingsOpen();
  return <StoryFrame><DashboardClientProvider client={client}><SceneBinding>
    <RunStartDialog open hidden={settingsOpen} onOpenChange={noop} catalog={catalog} panelWorkflowId={workflowId} actorId={RUN_DIALOG_ACTOR}
      settingsFix={{ open: noop, duoNotSetUp: true }} {...(rerun === true ? { rerun: { source: RUN_DIALOG_RERUN_SOURCE, displayName: RUN_DIALOG_RERUN_SOURCE.label } } : {})} />
  </SceneBinding></DashboardClientProvider></StoryFrame>;
}

const START_PATH = ["Input", "Start"] as const;
const RERUN_PATH = ["Steps", "Start"] as const;

export const dialog = (page: Page) => page.getByRole("dialog");
export const press = (page: Page, name: string) => dialog(page).getByRole("button", { name, exact: true }).click();
export const at = (page: Page, stageName: string) => dialog(page).locator('[aria-current="step"]').filter({ hasText: stageName }).waitFor();

async function reach(page: Page, target: RunStartStage, rerun: boolean, typed: string): Promise<void> {
  const path: readonly string[] = rerun ? RERUN_PATH : START_PATH;
  if (!rerun && target !== "Input") await dialog(page).locator("textarea").first().fill(typed);
  await at(page, path[0] ?? "");
  for (const next of path.slice(1, path.indexOf(target) + 1)) {
    await press(page, "Next");
    await at(page, next);
  }
}

export type StageOptions = Partial<Story> & Omit<DialogSceneProps, "client"> & {
  readonly typed?: string;
  readonly then?: (page: Page) => Promise<void>;
};

export function stage(title: string, client: () => DashboardClient, target: RunStartStage, options: StageOptions = {}): Story {
  const { rerun = false, then, catalog, workflowId, typed = RUN_DIALOG_TYPED, ...story } = options;
  return {
    title,
    render: () => <DialogScene client={client()} rerun={rerun} catalog={catalog} workflowId={workflowId} />,
    ready: '[role="dialog"]',
    play: async page => {
      await reach(page, target, rerun, typed);
      await then?.(page);
      await page.mouse.move(0, 0);
    },
    ...story,
  };
}

export function inSample(story: Story): Story {
  return { ...story, render: () => <DashboardAccessContext value="sample">{story.render()}</DashboardAccessContext> };
}

export async function visitSettings(page: Page): Promise<void> {
  const toggle = () => page.evaluate(name => { window.dispatchEvent(new Event(name)); }, SETTINGS_TOGGLED);
  await toggle();
  await page.getByRole("dialog").waitFor({ state: "hidden" });
  await toggle();
  await page.getByRole("dialog").waitFor();
}
