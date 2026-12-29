import { CalendarDays, PanelLeft, TriangleAlert } from "lucide-react";
import { useEffect, useMemo, useState, type ReactNode } from "react";
import { DashboardClientProvider } from "../../../../../../src/dashboard/state/client-context.js";
import { ConnectionNotices } from "../../../../../../src/dashboard/app/connection-notices.js";
import { Button, Dialog, DialogTrigger, DialogContent, Banner, DelayedSpinner, EmptyState, FailureNotice, Notice, Panel, PanelBody, Switch } from "../../../../../../src/dashboard/ds/ui.js";
import { deletionNoticeText } from "../../../../../../src/dashboard/app/deletion-notice-model.js";
import "../../../../../../src/dashboard/surfaces/shared/codex-text.css";
import { QueueSkeleton } from "../../../../../../src/dashboard/surfaces/shared/loading/loading.js";
import { KeptDayMark } from "../../../../../../src/dashboard/app/workspace-queue-column.js";
import { groupChoices } from "../../../../../../src/dashboard/surfaces/queue/queue-grouping-model.js";
import { queueCards, filterQueueSurfaces } from "../../../../../../src/dashboard/surfaces/queue/queue-filter-model.js";
import { FocusQueueHeader } from "../../../../../../src/dashboard/surfaces/queue/queue-focus.js";
import { QueuePanel } from "../../../../../../src/dashboard/surfaces/queue/queue.js";
import type { StatusBucket } from "../../../../../../src/dashboard/surfaces/shell/shell-model.js";
import { QueueHeader } from "../../../../../../src/dashboard/surfaces/queue/queue-header.js";
import { QuitDialog } from "../../../../../../src/dashboard/surfaces/queue/queue-toolbar.js";
import { StartupLoading } from "../../../../../../src/dashboard/surfaces/shell/startup-loading.js";
import { WorkflowRail } from "../../../../../../src/dashboard/surfaces/shell/workflow-rail.js";
import { AssistantLauncher } from "../../../../../../src/dashboard/surfaces/shell/assistant-launcher.js";
import { RailSearch } from "../../../../../../src/dashboard/surfaces/shell/search/navbar-view.js";
import { PALETTE_FILTERS, type PaletteFilter } from "../../../../../../src/dashboard/surfaces/shell/search/search-palette-model.js";
import { SLOW_STARTUP_MS } from "../../../../../../src/dashboard/app/startup/first-screen.js";
import {
  SEARCH_STORY_DATA, SEARCH_STORY_WORKFLOWS, SHELL_STORY_COUNTS_IDLE, SHELL_STORY_COUNTS_RUNNING, SHELL_STORY_WORKFLOWS, inertDashboardClient,
} from "../../../../fixtures/dashboard/shell-story-fixtures.js";
import { QUEUE_STORY_NOW, queueStoryRow } from "../../../../fixtures/dashboard/queue-row-story-surfaces.js";
import { defineSurface, type Story } from "../story-catalogue.js";
import { StoryFrame } from "./story-frame.js";
import { SettingsHost } from "./settings-story-host.js";
import { settingsStoryServer } from "../../../../fixtures/dashboard/settings-story-fixtures.js";
import { UNREADABLE_SAVE_QUIT_EFFECT, unreadableSaveMessage } from "../../../../../../src/models/runtime/dashboard-control.js";
import "../../../../../../src/dashboard/surfaces/shell/mac-window.css";
const noop = () => undefined;
function LateNotice({ children }: { children: ReactNode }) {
  const [mounted, setMounted] = useState(false);
  useEffect(() => setMounted(true), []);
  return mounted ? children : null;
}
const CLIENT = inertDashboardClient();
type StartupState = "starting" | "slow" | "waking" | "date-failed";
const STARTUP = {
  "date-failed": { title: "Today unavailable after sleep", render: () => <StoryFrame>
    <div className="absolute inset-0 grid place-items-center"><FailureNotice form="row" sentence="Could not check the date" action={{ label: "Retry", onClick: noop }} /></div>
  </StoryFrame> },
  waking: { title: "Checking Today after sleep", render: () => <StoryFrame>
    <div className="absolute inset-0 grid place-items-center"><DelayedSpinner label="Checking date" /></div>
  </StoryFrame> },
  starting: { title: "Relay starting, nothing slow yet", render: () => <StoryFrame><DashboardClientProvider client={CLIENT}><StartupLoading /></DashboardClientProvider></StoryFrame>,
    ready: "[data-startup-loading]" },
  slow: { title: "Relay starting, taking longer than usual", render: () => <StoryFrame><DashboardClientProvider client={CLIENT}><StartupLoading /></DashboardClientProvider></StoryFrame>,
    ready: 'text="Taking longer than usual"', clock: true, play: page => page.clock.runFor(SLOW_STARTUP_MS) },
} satisfies Record<StartupState, Story>;
function LoadedOutage({ animated = false }: { animated?: boolean }) {
  const [step, setStep] = useState(0);
  const [result, setResult] = useState(false);
  return <StoryFrame animated={animated} holdToasts={!animated}>
    <ConnectionNotices streamDown={step < 3} frozenIso={new Date(step * 3000).toISOString()} dayFailed={false} lifecycleFailed={false} />
    {step >= 2 && ["First", "Second", "Third"].map(title => <Notice key={title} sticky={!animated || title !== "First"} tone="info" title={title} />)}
    <div className="self-end"><Button onClick={() => setStep(step + 1)}>Advance</Button>
      <Dialog><DialogTrigger asChild><Button>Details</Button></DialogTrigger><DialogContent title="Details">
        <Button onClick={() => setStep(3)}>Recover</Button>
        <Button onClick={() => setResult(true)}>Notify</Button>
        {result && <Notice tone="success" title="Report ready" />}
      </DialogContent></Dialog></div></StoryFrame>;
}
const outage = { ready: '[data-slot="toast"][data-expanded]:not([data-limited]):has-text("Could not reach Relay, reconnecting")',
  play: async page => {
    const advance = page.getByRole("button", { name: "Advance", exact: true });
    await advance.click();
    await advance.click();
    await page.getByRole("status").filter({ hasText: "Third" }).hover();
    await page.waitForFunction(() => {
      const stack = document.querySelector('[data-slot="toast-viewport"][data-expanded]');
      return stack?.querySelectorAll('[data-slot="toast"]:not([data-limited])').length === 3
        && !stack.querySelector("[data-starting-style]") && stack.getAnimations({ subtree: true }).length === 0;
    });
  },
} satisfies Pick<Story, "play" | "ready">;
type BannerState = "animated-outage" | "loaded-outage" | "check" | "checks-unavailable" | "unknown" | "reconnected" | "lifecycle" | "unreachable" | "quitting" | "no-worker" | "combined";
const problemRow = (title: string, dismiss = false): Story => ({ title, render: () => <StoryFrame>
  <div className="workspace-notices"><FailureNotice form="row" sentence={title} {...(dismiss ? { onDismiss: noop } : {})} /></div>
</StoryFrame> });
const noWorkerTitle = "Person Lookup has no worker, open Sessions";
const noWorkerRow = <Banner form="row" tone="warning" title={noWorkerTitle} />;
const BANNER = {
  "animated-outage": { ...outage, title: "Connection and expiring notifications", render: () => <LoadedOutage animated /> },
  "loaded-outage": { ...outage, title: "Connection and pending notifications", render: () => <LoadedOutage /> },
  check: problemRow("Check failed · Network ports", true),
  "checks-unavailable": problemRow("Could not load checks", true),
  unknown: problemRow("Delete not confirmed for 1 run"),
  reconnected: { title: "Relay connected again", ready: 'text="Reconnected"',
    render: () => <StoryFrame><LateNotice><Notice tone="success" title="Reconnected" /></LateNotice></StoryFrame> },
  lifecycle: { title: "Reopen the app to pause or quit Relay", ready: '[data-slot="toast"][data-type="warning"]',
    render: () => <StoryFrame holdToasts={false}><div className="workspace-notices"><LateNotice>
      <ConnectionNotices streamDown={false} frozenIso={QUEUE_STORY_NOW} dayFailed={false} lifecycleFailed />
    </LateNotice></div></StoryFrame> },
  unreachable: { title: "Could not reach Relay, reconnecting", ready: 'text="Could not reach Relay, reconnecting"',
    render: () => <StoryFrame><LateNotice><Notice tone="warning" sticky="pinned" title="Could not reach Relay, reconnecting" /></LateNotice></StoryFrame> },
  quitting: problemRow("Relay quits after runs pause"),
  "no-worker": { title: noWorkerTitle, render: () => <StoryFrame>
    <div className="workspace-notices">{noWorkerRow}</div>
  </StoryFrame> },
  combined: { title: "Mac Settings with a refused save, an unresolved command, a missing worker and a result", ready: ".settings-save-problem",
    play: page => page.locator('[data-settings-path="preferences.notifications.failures"] [role="switch"]').click(),
    render: () => <SettingsHost section="general" server={settingsStoryServer({ save: "rejected" })} windowNotices={<>
      <div className="workspace-notices">
        <FailureNotice form="row" sentence="Delete not confirmed for 1 run" />
        {noWorkerRow}
      </div>
      <LateNotice><Notice tone="success" title="Reconnected" /></LateNotice>
    </>} /> },
} satisfies Record<BannerState, Story>;
type QueueSlot = "dismiss-failed" | "failed" | "deletion-withdrawn" | "loading" | "invalid-date" | "no-workflows" | "workflow-unavailable";
const slot = (title: string, body: () => React.ReactNode, extra: Partial<Story> = {}): Story => ({ title,
  render: () => <StoryFrame><main className="flex min-h-0 flex-1 flex-col"><div className="dashboard-panel-columns"><div className="dashboard-queue-column">
    <h1 className="sr-only">Person Lookup queue</h1>{body()}</div><div className="dashboard-log-column" /></div></main></StoryFrame>, ...extra });
const emptyPanel = (icon: ReactNode, title: string) => <Panel className="min-h-0">
  <PanelBody className="grid place-items-center p-[var(--ds-space-page)]"><EmptyState icon={icon} title={title} /></PanelBody></Panel>;
const QUEUE_SLOT = {
  "dismiss-failed": slot("Dismissal failed", () => <FailureNotice form="row" sentence="Could not dismiss the notice" action={{ label: "Retry", onClick: noop }} />),
  failed: slot("The queue could not be loaded", () => <Panel className="min-h-0"><PanelBody className="grid place-items-center p-[var(--ds-space-page)]">
    <FailureNotice empty sentence="Could not load the queue" action={{ label: "Retry", onClick: noop }} /></PanelBody></Panel>, { ready: 'text="Could not load the queue"' }),
  "deletion-withdrawn": slot("An account deletion that did not finish", () => <Panel className="min-h-0"><PanelBody className="p-[var(--ds-space-page)]">
    <FailureNotice form="row" {...deletionNoticeText({ noticeId: "00000000-0000-4000-8000-000000000001", reason: "storage-full", assistant: "unconfirmed" })} onDismiss={noop} /></PanelBody></Panel>,
    { ready: 'text="Could not delete account · disk full"' }),
  loading: slot("The queue loading", () => <QueueSkeleton />, { slowFetch: { region: '[aria-label="Queue"]' } }),
  "invalid-date": slot("A date that is not a date", () => emptyPanel(<CalendarDays aria-hidden />, "Choose a valid date")),
  "no-workflows": slot("A server with no workflows", () => emptyPanel(<TriangleAlert aria-hidden />, "No workflows available")),
  "workflow-unavailable": slot("A workflow this build does not serve", () => emptyPanel(<TriangleAlert aria-hidden />, "Workflow unavailable")),
} satisfies Record<QueueSlot, Story>;
type RailState = "expanded" | "collapsed" | "running" | "collapsed-running" | "start-hover" | "start-focus";
const rail = (title: string, counts: typeof SHELL_STORY_COUNTS_IDLE, collapsed: boolean, play?: Story["play"]): Story => ({
  title, ready: collapsed ? '[aria-label="Expand sidebar"]' : '[aria-label="Workflows"]', ...(play === undefined ? {} : { play }),
  render: () => <StoryFrame><aside aria-label="Workspace" className="workspace-rail" {...(collapsed ? { "data-collapsed": true } : {})}>
    {collapsed && <header className="workspace-rail-header"><button type="button" aria-label="Expand sidebar"><PanelLeft aria-hidden /></button></header>}
    <div className="workspace-rail-body">
    <WorkflowRail workflows={SHELL_STORY_WORKFLOWS} counts={counts} active="person-lookup" onSelect={noop} onStart={noop} canStart={() => true} /></div></aside></StoryFrame> });
const RAIL = {
  expanded: rail("The sidebar open, no run going", SHELL_STORY_COUNTS_IDLE, false),
  collapsed: rail("The sidebar minimized, no run going", SHELL_STORY_COUNTS_IDLE, true),
  running: rail("The sidebar open, runs going", SHELL_STORY_COUNTS_RUNNING, false),
  "collapsed-running": rail("The sidebar minimized, runs going", SHELL_STORY_COUNTS_RUNNING, true),
  "start-hover": rail("The sidebar with the pointer on a workflow, its Start run + showing", SHELL_STORY_COUNTS_IDLE, false, page => page.locator(".workflow-rail-item").first().hover()),
  "start-focus": rail("The sidebar with keyboard focus on a workflow's Start run +", SHELL_STORY_COUNTS_IDLE, false, page => page.locator(".workflow-rail-start").first().focus()),
} satisfies Record<RailState, Story>;
const batch = { session: { state: "present", itemScope: "session", sessionId: "00000000-0000-4000-8000-000000000090",
  presentation: { layout: "batch", groupInQueue: true, version: 1, startedAt: QUEUE_STORY_NOW } } };
const mixed = [queueStoryRow("done", 1), queueStoryRow("awaiting-approval", 2, { ...batch, title: "Sam Lee" }),
  queueStoryRow("blocked", 3, { ...batch, title: "Morgan Bell" }), queueStoryRow("blocked", 4, { title: "Alex Park" })];
const decisionDays: Record<string, typeof mixed> = {
  "2026-08-14": mixed,
  "2026-08-15": mixed.slice(0, 3),
  "2026-08-16": mixed.slice(0, 1),
};
function DecisionQueue() {
  const [active, onFilter] = useState<readonly StatusBucket[]>(["done"]);
  const [day, setDay] = useState("2026-08-14");
  const rows = useMemo(() => decisionDays[day] ?? [], [day]);
  const mixedCards = useMemo(() => queueCards(rows), [rows]);
  const { surfaces, counts, hidden } = filterQueueSurfaces(rows, active, mixedCards);
  return <StoryFrame>
    <aside aria-label="Workspace" className="workspace-rail"><header className="workspace-rail-header">Relay</header>
      <div className="workspace-rail-body"><WorkflowRail workflows={SHELL_STORY_WORKFLOWS} counts={mixedCards.running} active="person-lookup" onSelect={noop} /></div>
    </aside>
    <main className="flex min-h-0 flex-1 flex-col"><div className="dashboard-panel-columns">
      <div className="dashboard-queue-column">
        <QueueHeader title="Person Lookup" startId="story-start-run" onStartRun={noop}
          days={{ day, today: "2026-08-16", onDay: setDay }}
          options={{ sort: "attention", order: "newest", onSort: noop, group: "status", groups: groupChoices(rows), onGroup: noop, active, counts, hidden, onFilter }} />
        <QueuePanel renderBody={body => <FocusQueueHeader>{body}</FocusQueueHeader>} surfaces={surfaces} panel={{ panelLabel: "Person Lookup" }} handlers={{ onSelect: noop }}
          workflowLabelOf={() => "Person Lookup"}
          state={{ openWells: new Set(), nowIso: QUEUE_STORY_NOW, panelWorkflowId: "person-lookup" }} />
      </div>
      <div className="dashboard-log-column">{emptyPanel(<CalendarDays aria-hidden />, "Select a run")}</div>
    </div></main>
  </StoryFrame>;
}
type HeaderState = "decisions" | "kept-day" | "closed" | "options-open" | "options-changed" | "options-changed-open" | "date-open" | "status-open" | "sort-open" | "group-open";
const header = (title: string, changed: boolean, play?: Story["play"], { ready, dayMark }: { ready?: string; dayMark?: ReactNode } = {}): Story => ({
  title, ready: ready ?? '[aria-label="Queue header"]', ...(play === undefined ? {} : { play }),
  render: () => <StoryFrame><QueueHeader title="Person Lookup" startId="story-start-run" onStartRun={noop}
    days={{ day: changed ? "2026-10-29" : "2026-10-30", today: "2026-10-30", onDay: noop }}
    options={{ sort: changed ? "oldest" : "attention", order: changed ? "oldest" : "newest", onSort: noop,
      group: changed ? "started-by" : "status", groups: groupChoices([queueStoryRow("done", 1)]), onGroup: noop,
      active: changed ? ["failed"] : ["all"], counts: new Map([["all", 2], ["running", 1], ["failed", 1], ["needsYou", 1]]),
      onFilter: noop }} {...(dayMark === undefined ? {} : { dayMark })} /></StoryFrame> });
const openOptions: Story["play"] = async page => {
  await page.getByRole("button", { name: /^Options/ }).press("Enter");
  await page.getByRole("menu", { name: "Queue options" }).waitFor();
  await page.keyboard.press("End");
};
const submenu = (name: string): Story["play"] => async page => {
  await openOptions(page);
  await page.getByRole("menuitem", { name: new RegExp("^" + name) }).press("ArrowRight");
};
const HEADER = {
  decisions: { title: "A filter hides a mixed batch and one blocked run", render: () => <DecisionQueue />, ready: ".queue-decisions" },
  "sort-open": header("Sort choices", false, submenu("Sort by"), { ready: '[aria-label="Sort by"]' }),
  "group-open": header("Grouping choices", false, submenu("Group by"), { ready: '[aria-label="Group by"]' }),
  "date-open": header("Date choices", false, submenu("Date"), { ready: '[aria-label="Pick a date"]' }),
  "status-open": header("Status choices", false, submenu("Status"), { ready: '[aria-label="Filter by status"]' }),
  "kept-day": header("The queue header over a kept day, the spinner beside Options once the read is slow", false, undefined, { ready: '[data-queue-stale] [role="status"]', dayMark: <KeptDayMark /> }),
  closed: header("The queue header with Options closed", false),
  "options-open": header("Queue options with Date, Status, Group by, Sort by, Attention first and Reset to defaults", false, openOptions),
  "options-changed": header("The queue header with options changed from their defaults", true),
  "options-changed-open": header("The Options menu open with Date, Status, Group by and Sort by changed", true, openOptions),
} satisfies Record<HeaderState, Story>;
type LauncherState = "corner" | "focus" | "moved" | "held";
const launcher = (title: string, play?: Story["play"]): Story => ({ title, ready: ".assistant-launcher", ...(play === undefined ? {} : { play }),
  render: () => <StoryFrame><AssistantLauncher /></StoryFrame> });
const LAUNCHER = {
  corner: launcher("The assistant button in its corner"),
  focus: launcher("The assistant button with keyboard focus", page => page.keyboard.press("Tab")),
  moved: launcher("The assistant button moved up with the arrow keys", async page => {
    await page.locator(".assistant-launcher").focus();
    for (const key of ["ArrowUp", "ArrowUp", "ArrowUp", "ArrowUp"]) await page.keyboard.press(key);
  }),
  held: launcher("The assistant button held during a drag", async page => {
    await page.locator(".assistant-launcher").hover();
    await page.mouse.down();
    await page.mouse.move(900, 500, { steps: 4 });
    await page.locator(".assistant-launcher[data-held]").waitFor();
  }),
} satisfies Record<LauncherState, Story>;
type ToggleState = "off" | "on" | "off-hover" | "on-hover" | "focus" | "locked-on" | "disabled-off" | "disabled-on";
const toggle = (title: string, checked: boolean, disabled: boolean | "locked", play?: Story["play"]): Story => ({ title, ready: '[role="switch"]', ...(play === undefined ? {} : { play }),
  render: () => <StoryFrame><Panel><PanelBody className="p-[var(--ds-space-base)]">
    <Switch label="Dry run" checked={checked} disabled={disabled !== false} locked={disabled === "locked"} onCheckedChange={noop} />
  </PanelBody></Panel></StoryFrame> });
const point: Story["play"] = page => page.locator(".ds-switch-row").hover();
const TOGGLE = {
  off: toggle("A toggle that is off", false, false), on: toggle("A toggle that is on: blue track, white knob", true, false),
  "off-hover": toggle("A toggle that is off, under the pointer", false, false, point), "on-hover": toggle("A toggle that is on, under the pointer", true, false, point),
  focus: toggle("A toggle with keyboard focus: a ring with a gap", true, false, page => page.keyboard.press("Tab")),
  "locked-on": toggle("A required toggle held on, with a lock in its knob", true, "locked"),
  "disabled-off": toggle("A toggle that is off and unavailable", false, true), "disabled-on": toggle("A toggle that is on and unavailable", true, true),
} satisfies Record<ToggleState, Story>;

function searchScene(title: string, data: keyof typeof SEARCH_STORY_DATA, play: NonNullable<Story["play"]>, ready = 'input[aria-label="Search Relay"]'): Story {
  return { title, ready, play, render: () => <StoryFrame>
    <aside className="workspace-rail"><div className="workspace-rail-header"><div className="workspace-rail-actions">
      <RailSearch data={SEARCH_STORY_DATA[data]} workflows={SEARCH_STORY_WORKFLOWS} startKey="N" onAction={(_action, _sheet, close) => close?.()} onWorkflow={noop}
        onResult={(_run, _opened, refuse) => refuse("Could not open this run")} />
    </div></div></aside></StoryFrame> };
}
const opening: Story["play"] = page => page.getByRole("button", { name: "Search", exact: true }).click();
const FILTER_LABEL = Object.fromEntries(PALETTE_FILTERS.map(({ id, label }) => [id, label])) as Record<PaletteFilter, string>;
const filterStory = (filter: PaletteFilter): Story => searchScene(`Search narrowed to ${FILTER_LABEL[filter]}`, "results", async page => {
  await opening(page);
  await page.getByRole("button", { name: FILTER_LABEL[filter], exact: true }).click();
});
const SEARCH_FILTER = {
  all: filterStory("all"), actions: filterStory("actions"), runs: filterStory("runs"), workflows: filterStory("workflows"), spreadsheets: filterStory("spreadsheets"),
} satisfies Record<PaletteFilter, Story>;
const SEARCH_FILTER_STATES = {
  "runs-unavailable": searchScene("Only runs, unavailable", "unavailable", async page => {
    await opening(page);
    await page.getByRole("button", { name: "Runs", exact: true }).click();
  }, ".search-palette-empty"),
  "sheets-unavailable": searchScene("Only spreadsheets, unavailable", "sheets-unavailable", async page => {
    await opening(page);
    await page.getByRole("button", { name: "Spreadsheets", exact: true }).click();
  }, ".search-palette-empty"),
  refused: searchScene("A run that could not open", "results", async page => {
    await opening(page);
    await page.getByRole("button", { name: "Runs", exact: true }).click();
    await page.getByRole("option").first().click();
  }, ".search-palette-notice"),
} satisfies Record<string, Story>;
type SearchAnswer = keyof typeof SEARCH_STORY_DATA | "no-match";
const onlyRuns: NonNullable<Story["play"]> = async page => {
  await opening(page);
  await page.getByRole("button", { name: "Runs", exact: true }).click();
};
const SEARCH_ANSWER = {
  single: searchScene("One long run name", "single", onlyRuns),
  disabled: searchScene("A run without a page", "disabled", onlyRuns),
  missing: searchScene("Runs and spreadsheets unavailable", "missing", opening, 'text="Could not load runs or spreadsheets"'),
  results: searchScene("Search with runs, workflows and spreadsheets", "results", opening),
  "more-failed": searchScene("A failed second page of runs", "more-failed", onlyRuns, 'text="Could not load more runs"'),
  "more-runs": searchScene("Search with more runs than it lists", "more-runs", opening, 'text="Show all 23 runs"'),
  loading: { ...searchScene("Search waiting for the served runs", "loading", opening, '[aria-label="Loading runs"]'), slowFetch: { region: '[aria-label="Loading runs"]' } },
  unavailable: searchScene("Search that could not be reached", "unavailable", opening, 'text="Could not load runs"'),
  "sheets-unavailable": searchScene("Search with spreadsheets unavailable", "sheets-unavailable", opening, 'text="Could not load spreadsheets"'),
  "no-match": searchScene("Search that matches nothing", "results", async page => {
    await opening(page);
    await page.getByRole("combobox", { name: "Search Relay" }).fill("zzzz");
  }, 'text="No matches"'),
} satisfies Record<SearchAnswer, Story>;
type ShellDialog = "quit" | "quit-unreadable" | "quit-disabled";
const DIALOG = {
  "quit-unreadable": { title: "Quit with an unreadable save", ready: '[role="dialog"]',
    render: () => <StoryFrame><QuitDialog requested canQuit problem={unreadableSaveMessage("quit", "23")} effect={UNREADABLE_SAVE_QUIT_EFFECT} onDismiss={noop} onQuit={noop} /></StoryFrame> },
  "quit-disabled": { title: "Quit disabled after a failed check", ready: '[role="dialog"]',
    render: () => <StoryFrame><QuitDialog requested canQuit={false} problem="Could not check the saves" onDismiss={noop} onQuit={noop} /></StoryFrame> },
  quit: { title: "Asked to pause everything and quit", ready: '[role="dialog"]',
    render: () => <StoryFrame><QuitDialog requested canQuit onDismiss={noop} onQuit={noop} /></StoryFrame> },
} satisfies Record<ShellDialog, Story>;
export const SHELL_STORIES = defineSurface("shell", { startup: STARTUP, banner: BANNER, queue: QUEUE_SLOT, rail: RAIL, header: HEADER, launcher: LAUNCHER,
  toggle: TOGGLE, filter: SEARCH_FILTER, "filtered-search": SEARCH_FILTER_STATES, search: SEARCH_ANSWER, dialog: DIALOG });
