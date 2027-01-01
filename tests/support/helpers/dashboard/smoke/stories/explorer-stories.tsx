import type { Page } from "@playwright/test";
import type { ExplorerWiringState } from "../../../../../../src/dashboard/state/explorer-wiring-adapter.js";
import { WorkflowExplorer } from "../../../../../../src/dashboard/surfaces/explorer/explorer.js";
import type { SpecBlock } from "../../../../../../src/dashboard/surfaces/explorer/explorer-spec.js";
import { DashboardClientProvider } from "../../../../../../src/dashboard/state/client-context.js";
import { EXPLORER_STORY_CATALOG, explorerStoryClient, type ExplorerStoryServerOptions } from "../../../../fixtures/dashboard/explorer-story-fixtures.js";
import { defineSurface, type Story } from "../story-catalogue.js";
import { StoryFrame } from "./story-frame.js";

type CardMode = Extract<SpecBlock, { kind: "card" }>["mode"];
type DecisionResult = "continues" | "stops";
type SourceView = "with-reads" | "single-read" | "jumped";

interface Scene {
  readonly server?: ExplorerStoryServerOptions;
  readonly empty?: true;
  readonly offline?: true;
  readonly play?: (page: Page) => Promise<void>;
  readonly story?: Partial<Story>;
}

function ExplorerStoryPage({ scene }: { scene: Scene }) {
  const client = scene.offline === true ? undefined : explorerStoryClient(scene.server);
  const page = <main className="min-h-0 flex-1 overflow-y-auto px-8 py-6"><WorkflowExplorer catalog={scene.empty === true ? [] : EXPLORER_STORY_CATALOG} {...(client === undefined ? {} : { client })} /></main>;
  return <StoryFrame>{client === undefined ? page : <DashboardClientProvider client={client}>{page}</DashboardClientProvider>}</StoryFrame>;
}

const READY = 'h2:has-text("Run options")';
function scene(title: string, input: Scene = {}): Story {
  return { title, render: () => <ExplorerStoryPage scene={input} />, ready: READY, ...(input.play === undefined ? {} : { play: input.play }), ...input.story };
}

const choose = (label: string, option: string) => async (page: Page): Promise<void> => {
  await page.getByRole("combobox", { name: label, exact: true }).click();
  await page.getByRole("option", { name: option, exact: true }).click();
};
const reveal = (text: string) => async (page: Page): Promise<void> => { await page.getByText(text, { exact: true }).first().scrollIntoViewIfNeeded(); };
const openSource = (label: string) => async (page: Page): Promise<void> => { await page.getByRole("button", { name: `Show source for ${label}` }).first().click(); };
const then = (...steps: readonly ((page: Page) => Promise<void>)[]) => async (page: Page): Promise<void> => { for (const step of steps) await step(page); };
const NEW_HIRE_HOLD = "Live new hires cannot be verified. Stops before saving an I-9 profile or submitting a hire.";
async function heldNewHire(page: Page): Promise<void> {
  await page.locator(READY).waitFor({ state: "attached" });
  await page.getByRole("combobox", { name: "Hire mode", exact: true }).filter({ hasText: "New hire" }).waitFor();
  await page.getByRole("combobox", { name: "Dry run", exact: true }).filter({ hasText: "Off" }).waitFor();
  await page.getByText(NEW_HIRE_HOLD, { exact: true }).waitFor();
  if (await page.locator('ol[aria-label="Workflow steps"] > li').count() !== 0) {
    throw new Error("The held New Hire preview shows workflow steps");
  }
}
const enterDryRun = then(heldNewHire, choose("Dry run", "On"), async page => {
  await page.getByRole("combobox", { name: "Dry run", exact: true }).filter({ hasText: "On" }).waitFor();
  await page.getByText(NEW_HIRE_HOLD, { exact: true }).waitFor({ state: "hidden" });
});
const preview = (...steps: readonly ((page: Page) => Promise<void>)[]) => then(enterDryRun, ...steps);
const enterRehire = then(heldNewHire, choose("Hire mode", "Rehire"), async page => {
  await page.getByRole("combobox", { name: "Hire mode", exact: true }).filter({ hasText: "Rehire" }).waitFor();
  await page.getByText(NEW_HIRE_HOLD, { exact: true }).waitFor({ state: "hidden" });
});

const DRAWER = '[role="dialog"][aria-label$="source"]';
const PICK = "Saved onboarding roster rows";

const LOAD = {
  idle: scene("No workflow registered to inspect", { empty: true, story: { ready: 'text="No workflows to show"' } }),
  loading: scene("Workflow definition being read", { server: { read: "never" }, story: { ready: 'h1:text-is("Explorer")', slowFetch: { region: '[aria-label="Loading workflow definition"]' } } }),
  ready: scene("The workflow's options and steps", { play: enterDryRun, story: { ready: 'h3:text-is("Open browser sessions")' } }),
  unavailable: scene("The dashboard is not connected", { offline: true, story: { ready: 'text="Relay is not connected"' } }),
  refused: scene("The workflow definition could not be read", { server: { read: "fail" },
    story: { ready: 'button:has-text("Retry")', expects: [{ pattern: /500|Failed to load resource|DASHBOARD_READ_FAILED/i, reason: "The read answers 500 on purpose." }] } }),
} satisfies Record<ExplorerWiringState["state"], Story>;

type LoadCombo = "workflow-missing" | "picker";
const LOAD_COMBO = {
  picker: scene("Workflow picker", { play: async page => page.getByRole("combobox", { name: "Explorer workflow" }).press("Enter"), story: { ready: "role=listbox" } }),
  "workflow-missing": scene("The served list no longer holds the workflow", { server: { read: "empty" }, story: { ready: 'text="Workflow unavailable"' } }),
} satisfies Record<LoadCombo, Story>;

const BLOCK = {
  card: scene("A card of fill rows", { play: preview(reveal("Smart HR person search")), story: { ready: 'button[aria-label="Show source for First name"]' } }),
  click: scene("A click line", { play: preview(reveal("Clicks Search")), story: { ready: 'text="Clicks Search"' } }),
  starts: scene("A step that starts another workflow", { play: preview(reveal("Search I-9 profiles")), story: { ready: 'button:has-text("I-9 Lookup")' } }),
  pick: scene("A pick table with a typed row", { play: preview(reveal(PICK)), story: { ready: `text="${PICK}"` } }),
  decision: scene("A decision with its outcome", { play: preview(reveal("Read and validate hire data")), story: { ready: '[aria-label="Choose roster row"]' } }),
} satisfies Record<SpecBlock["kind"], Story>;

const CARD = {
  fill: scene("Fill rows, each with its source arrow", { play: preview(reveal("Smart HR person search")), story: { ready: 'button[aria-label="Show source for First name"]' } }),
  read: scene("Read rows, no source arrow", { play: preview(reveal("CRM onboarding record")), story: { ready: 'text="CRM onboarding record"' } }),
} satisfies Record<CardMode, Story>;

const DECISION = {
  continues: scene("A decision that lets the run go on", { play: preview(reveal("Read and validate hire data")),
    story: { ready: '[role="combobox"][aria-description="Waits for you to resolve it in Logs, then continues."]' } }),
  stops: scene("A decision that ends the run", { play: preview(choose("Choose roster row", "Cancel run")), story: { ready: 'text="Cancels this run before the next step."' } }),
} satisfies Record<DecisionResult, Story>;

type OptionCombo = "new-hire-held" | "rehire" | "dry-run-on";
const OPTION = {
  "new-hire-held": scene("New Hire needs Dry run", { play: heldNewHire, story: { ready: `text="${NEW_HIRE_HOLD}"` } }),
  rehire: scene("A rehire: the UCPath identity decision changes", { play: enterRehire, story: {
    ready: '[role="combobox"][aria-label="UCPath identity"][data-value="review-required"]',
  } }),
  "dry-run-on": scene("A dry run: submissions read as dry runs", { play: enterDryRun, story: {
    ready: '[role="combobox"][aria-label="Submit the reviewed hire"][data-value="dry-run"]',
  } }),
} satisfies Record<OptionCombo, Story>;

const SOURCE = {
  "with-reads": scene("The source of a value built from four reads", { play: preview(reveal("Smart HR person search"), openSource("First name")), story: { ready: `${DRAWER} >> text="Also uses"` } }),
  "single-read": scene("The source of a value from one read", { play: preview(reveal("Smart HR person search"), openSource("Date of birth")), story: { ready: `${DRAWER} >> text="Read from"` } }),
  jumped: scene("The page after Go to source step", { play: preview(reveal("Smart HR person search"), openSource("First name"), async page => { await page.getByRole("link", { name: "Go to source step" }).first().click(); }), story: { ready: 'h3:text-is("Read and validate hire data"):focus' } }),
} satisfies Record<SourceView, Story>;

export const EXPLORER_STORIES = defineSurface("explorer", { load: LOAD, "load-combo": LOAD_COMBO, block: BLOCK, card: CARD, decision: DECISION, option: OPTION, source: SOURCE });
