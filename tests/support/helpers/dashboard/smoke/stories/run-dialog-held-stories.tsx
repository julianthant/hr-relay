import type { Page } from "@playwright/test";
import {
  RUN_DIALOG_HELD_CATALOG, RUN_DIALOG_HELD_WITHOUT_DRY_RUN_CATALOG, RUN_DIALOG_TYPED, runDialogClient, runDialogRerunSnapshot,
} from "../../../../fixtures/dashboard/run-dialog-story-fixtures.js";
import type { Story } from "../story-catalogue.js";
import { dialog, stage } from "./run-dialog-story-host.js";

type HeldLaunch = "input" | "start-dry-run-off" | "live-rerun" | "no-dry-run";

const PREVIEW_STOP = "Relay stops before saving the signature date or submitting the inquiry.";

async function showsHold(page: Page, detail: string): Promise<void> {
  await dialog(page).getByText("Oath Upload requires a dry run").waitFor();
  await dialog(page).getByText(detail, { exact: true }).waitFor();
}

async function showsAction(page: Page, name: string, disabled: boolean): Promise<void> {
  await dialog(page).getByRole("button", { name, exact: true, disabled }).waitFor();
}

export const HELD_LAUNCH = {
  input: stage("Input of a held workflow, saying where the dry run stops", () => runDialogClient(), "Input", {
    catalog: RUN_DIALOG_HELD_CATALOG,
    then: async page => {
      await showsHold(page, PREVIEW_STOP);
      await dialog(page).locator("textarea").fill(RUN_DIALOG_TYPED);
      await showsAction(page, "Next", false);
    },
  }),
  "start-dry-run-off": stage("Start held while Dry run is off", () => runDialogClient(), "Start", {
    catalog: RUN_DIALOG_HELD_CATALOG,
    then: async page => {
      await showsHold(page, PREVIEW_STOP);
      await dialog(page).getByRole("switch", { name: "Dry run", checked: false }).waitFor();
      await showsAction(page, "Start run", true);
    },
  }),
  "live-rerun": stage("The rerun of a finished live run, held", () => runDialogClient({ rerunValues: async () => runDialogRerunSnapshot("done") }), "Steps", {
    rerun: true, catalog: RUN_DIALOG_HELD_CATALOG,
    then: async page => {
      await showsHold(page, "To switch to a dry run, use Start run and turn on Dry run.");
      await showsAction(page, "Next", true);
    },
  }),
  "no-dry-run": stage("Start of a held workflow with no dry run", () => runDialogClient(), "Start", {
    catalog: RUN_DIALOG_HELD_WITHOUT_DRY_RUN_CATALOG,
    then: async page => {
      await showsHold(page, "Dry run is unavailable for this workflow");
      await dialog(page).getByRole("switch", { name: "Dry run" }).waitFor({ state: "detached" });
      await showsAction(page, "Start run", true);
    },
  }),
} satisfies Record<HeldLaunch, Story>;
