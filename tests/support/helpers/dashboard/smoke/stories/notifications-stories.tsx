import { useEffect, useState } from "react";
import { PanelLeft, Search } from "lucide-react";
import { deletionNoticeText } from "../../../../../../src/dashboard/app/deletion-notice-model.js";
import { EmptyState, FailureNotice, IconButton, Panel, PanelBody } from "../../../../../../src/dashboard/ds/ui.js";
import { dsText } from "../../../../../../src/dashboard/ds/theme/tokens.js";
import { NotificationsPopover, type NotificationsShow } from "../../../../../../src/dashboard/surfaces/notifications/notifications-popover.js";
import { MacSidebar } from "../../../../../../src/dashboard/surfaces/shell/mac-window.js";
import { WorkflowRail } from "../../../../../../src/dashboard/surfaces/shell/workflow-rail.js";
import { useNotificationAlert } from "../../../../../../src/dashboard/surfaces/notifications/notification-rail-model.js";
import { itemSweepable, type NotificationItem, type NotificationKind, type NotificationsState } from "../../../../../../src/dashboard/surfaces/notifications/notifications-view-model.js";
import {
  NOTICE_BY_KIND, NOTICE_BY_TONE, POPOVER_DONE, POPOVER_FAILED, POPOVER_FEW, POPOVER_GONE, POPOVER_LONG_NOTICES, POPOVER_MANY,
  POPOVER_PEOPLE, POPOVER_UNKNOWN, POPOVER_WAITING_PEOPLE, notificationsReady,
} from "../../../../fixtures/dashboard/sessions-notifications-story-fixtures.js";
import { SHELL_STORY_COUNTS_IDLE, SHELL_STORY_WORKFLOWS } from "../../../../fixtures/dashboard/shell-story-fixtures.js";
import { DashboardAccessContext } from "../../../../../../src/dashboard/state/client-context-model.js";
import { defineSurface, type Story } from "../story-catalogue.js";
import { StoryFrame } from "./story-frame.js";

const noop = () => undefined;

function AlertOnMount({ item }: { item: NotificationItem }) {
  const alert = useNotificationAlert(noop);
  const [mounted, setMounted] = useState(false);
  useEffect(() => setMounted(true), []);
  useEffect(() => { if (mounted) alert(item, false); }, [alert, item, mounted]);
  return null;
}
const toast = (item: NotificationItem, ready: string, extra: Partial<Story> = {}): Story => ({ title: `An alert toast for a ${item.tone} notice`, ready, ...extra, render: () => <StoryFrame><AlertOnMount item={item} /></StoryFrame> });
const TOAST = {
  danger: toast(NOTICE_BY_TONE.danger, 'text=/^Run failed/'),
  warning: toast(NOTICE_BY_TONE.warning, 'text=/^Run waiting for you/'),
  positive: toast(NOTICE_BY_TONE.positive, 'text=/^Done:/'),
  info: toast(NOTICE_BY_TONE.info, 'text=/^Relay repaired a saved file/'),
} satisfies Record<NotificationItem["tone"], Story>;

function PopoverScene({ state: initialState, show: initial = "all", open = true, notice, openError, collapsed = false, mac = false, deletion }: { mac?: boolean; deletion?: boolean;
  state: NotificationsState; show?: NotificationsShow; open?: boolean; notice?: string; openError?: string; collapsed?: boolean }) {
  const [show, setShow] = useState(initial);
  const [state, setState] = useState(initialState);
  const keep = (kept: (item: NotificationItem) => boolean) => setState(current => current.state === "ready" ? { ...current, items: current.items.filter(kept) } : current);
  const emptyPanel = (title: string, description?: string) => <Panel className="min-h-0 flex-1"><PanelBody className="grid place-items-center p-[var(--ds-space-page)]"><EmptyState title={title} description={description} /></PanelBody></Panel>;
  const bellNode = <NotificationsPopover state={state} view={{ open, onOpenChange: noop, show, onShow: setShow }} {...(notice === undefined ? {} : { notice })}
        {...(openError === undefined ? {} : { openError: { message: openError, revision: 0 } })}
        actions={{ onReadAll: noop, onOpen: noop, canAct: () => true, canClear: () => true,
          onClear: (...ids) => keep(item => !ids.includes(item.id)), onClearAll: () => keep(item => !itemSweepable(item) || (show === "unread" && item.read)) }} />;
  const rail = <aside aria-label="Workspace" className="workspace-rail" data-collapsed={!mac && collapsed || undefined}><header className="workspace-rail-header">
      <h2 className={dsText.brand}>Relay</h2><div className="workspace-rail-actions">
      {!mac && <IconButton variant="ghost" size="sm" label={collapsed ? "Expand sidebar" : "Collapse sidebar"} title="" icon={<PanelLeft aria-hidden className="size-4" />} />}
      {!mac && bellNode}
      <IconButton variant="ghost" size="sm" label="Search" title="" icon={<Search aria-hidden className="size-4" />} />
    </div></header><div className="workspace-rail-body"><WorkflowRail workflows={SHELL_STORY_WORKFLOWS} counts={SHELL_STORY_COUNTS_IDLE} active="person-lookup" onSelect={noop} /></div></aside>;
  return <StoryFrame mac={mac}>
    {mac ? <MacSidebar hidden={collapsed} onHide={noop} bell={bellNode}>{rail}</MacSidebar> : rail}
    <main className="flex min-h-0 flex-1 flex-col">
      {deletion && <div className="flex flex-col gap-2 px-[var(--ds-space-base)] pt-[var(--ds-space-base)]">
        <FailureNotice form="row" {...deletionNoticeText({ noticeId: "00000000-0000-4000-8000-000000000001", reason: "storage-full", assistant: "unconfirmed" })} onDismiss={noop} />
      </div>}
      <div className="dashboard-panel-columns"><div className="dashboard-queue-column"><h1 className="sr-only">Person Lookup queue</h1>{emptyPanel("No runs on this day")}</div>
      <div className="dashboard-log-column">{emptyPanel("Select a run")}</div></div></main>
  </StoryFrame>;
}
const POPOVER_SURFACE = '[aria-label="Notifications"][role="dialog"]';
const popover = (title: string, state: NotificationsState, extra: Partial<Story> = {}, scene: { show?: NotificationsShow; notice?: string; openError?: string } = {}): Story => ({
  title, ready: POPOVER_SURFACE, render: () => <PopoverScene state={state} {...scene} />, ...extra });
const POPOVER_STATE = {
  ready: popover("The popover with a few notifications", POPOVER_FEW),
  loading: popover("The popover while notifications load", { state: "loading" }, { slowFetch: { region: '[aria-label="Loading notifications"]' } }),
  unavailable: popover("The popover when notifications cannot be read", { state: "unavailable", reason: "Try again in a moment." }),
} satisfies Record<NotificationsState["state"], Story>;

const tone = (item: NotificationItem): Story => popover(`A ${item.tone} notice`, notificationsReady(item));
const TONE = {
  danger: tone(NOTICE_BY_TONE.danger), warning: tone(NOTICE_BY_TONE.warning), positive: tone(NOTICE_BY_TONE.positive), info: tone(NOTICE_BY_TONE.info),
} satisfies Record<NotificationItem["tone"], Story>;

const kind = (item: NotificationItem): Story => popover(`A ${item.kind ?? "plain"} notice`, notificationsReady(item));
const KIND = {
  storage: kind(NOTICE_BY_KIND.storage), chatgpt: kind(NOTICE_BY_KIND.chatgpt), run: kind(NOTICE_BY_KIND.run), command: kind(NOTICE_BY_KIND.command),
} satisfies Record<NotificationKind, Story>;

const filterAtRest: NonNullable<Story["play"]> = async page => {
  const drawn = await page.locator(".ds-segment").evaluate(track => {
    const thumb = track.querySelector(".ds-segment-thumb")!.getBoundingClientRect();
    const first = track.querySelector("label")!.getBoundingClientRect();
    const options = [...track.querySelectorAll("label > span")].map(option => getComputedStyle(option));
    return {
      thumbFilled: getComputedStyle(track.querySelector(".ds-segment-thumb")!).backgroundColor !== "rgba(0, 0, 0, 0)",
      thumbUnderFirst: Math.abs(thumb.x - first.x) < 1 && Math.abs(thumb.width - first.width) < 1,
      optionsPlain: options.every(style => style.backgroundColor === "rgba(0, 0, 0, 0)" && style.outlineStyle === "none"),
    };
  });
  if (!drawn.thumbFilled || !drawn.thumbUnderFirst || !drawn.optionsPlain) throw new Error(`the filter is not at rest: ${JSON.stringify(drawn)}`);
};

const hoverKeepsText: NonNullable<Story["play"]> = async page => {
  const row = page.locator(".notice-row").first();
  const boxes = () => row.locator(".notice-title, .notice-detail").evaluateAll(lines => lines.map(line => {
    const box = line.getBoundingClientRect();
    return [box.x, box.y, box.width, box.height];
  }));
  const before = await boxes();
  await row.hover();
  await row.getByRole("button", { name: "Erase" }).waitFor();
  const after = await boxes();
  if (before.length === 0 || JSON.stringify(before) !== JSON.stringify(after)) throw new Error(`hover moved the row's text: ${JSON.stringify(before)} -> ${JSON.stringify(after)}`);
};
const openFirst: NonNullable<Story["play"]> = async page => {
  await page.locator(".notice-row > .notice-line > button.notice-main").first().click();
  await page.locator(".notice-person").first().waitFor();
};
const COMBINATION = {
  focus: popover("Keyboard focus on a notice", POPOVER_FEW, { play: page => page.locator("button.notice-main").first().focus() }),
  people: popover("One event with five people", POPOVER_PEOPLE),
  opened: popover("One event opened: every person with their own run and Erase", POPOVER_PEOPLE, { play: openFirst }),
  waiting: popover("One event with two people still waiting, opened: the row has no Erase, each person has one", POPOVER_WAITING_PEOPLE, { play: openFirst }),
  unknown: popover("An unknown kind keeps its own title", notificationsReady(POPOVER_UNKNOWN)),
  empty: popover("The popover with no notifications", notificationsReady()),
  grouped: popover("The popover with many grouped notifications", POPOVER_MANY),
  long: popover("The popover with a long name, wrapped", POPOVER_LONG_NOTICES, {}),
  hover: popover("A row hovered: Erase takes the time's place and nothing moves", POPOVER_MANY, { play: async page => { await filterAtRest(page); await hoverKeepsText(page); } }),
  standing: popover("A notice still waiting on you, hovered: Erase removes the notice only", POPOVER_FEW, { play: async page => { await filterAtRest(page); await page.locator('.notice-row[data-id="popover-waiting"]').hover(); } }),
  cleared: popover("Everything cleared: only the notice still waiting on you stays", POPOVER_FEW, { play: async page => {
    await page.getByRole("button", { name: "Clear all" }).click();
    await page.locator('.notice-row[data-id="popover-waiting"]:only-child').waitFor();
  } }),
  "cleared-empty": popover("Everything cleared: the empty panel", notificationsReady(POPOVER_FAILED, POPOVER_DONE), { play: async page => { await page.getByRole("button", { name: "Clear all" }).click(); await filterAtRest(page); } }),
  unread: popover("Only unread notifications", POPOVER_MANY, {}, { show: "unread" }),
  "all-read": popover("Unread chosen with everything read", notificationsReady(NOTICE_BY_TONE.positive), {}, { show: "unread" }),
  "read-only": popover("A read-only dashboard: Clear all is off", POPOVER_FEW, {
    render: () => <DashboardAccessContext value="sample"><PopoverScene state={POPOVER_FEW} /></DashboardAccessContext> }),
  "local-loading": popover("A command notice while the inbox loads", { state: "loading", local: [NOTICE_BY_KIND.command] },
    { slowFetch: { region: '[aria-label="Loading notifications"]' } }),
  "local-unavailable": popover("A command notice when the inbox cannot be read", { state: "unavailable", reason: "Try again in a moment.", local: [NOTICE_BY_KIND.command] }),
  gone: popover("A notice whose run was deleted", notificationsReady(POPOVER_GONE)),
  "open-failed": popover("A run failed to open from Notifications", POPOVER_FEW, {}, { openError: "Could not open this run" }),
  "history-gap": popover("Notification history is incomplete", POPOVER_FEW, {}, { notice: "Some earlier notifications could not be loaded." }),
} satisfies Record<string, Story>;

type BellState = "read" | "unread" | "loading" | "unavailable";
const BELL_STATE: Readonly<Record<BellState, NotificationsState>> = { read: notificationsReady({ ...NOTICE_BY_TONE.positive, read: true }), unread: POPOVER_FEW, loading: { state: "loading" }, unavailable: { state: "unavailable", reason: "Try again in a moment." } };
const BELL_LABEL: Readonly<Record<BellState, string>> = { read: "Notifications, 0 unread", unread: "Notifications, 2 unread", loading: "Notifications loading", unavailable: "Notifications unavailable" };
const bell = (title: string, state: BellState): Story => ({ title, ready: `button[aria-label="${BELL_LABEL[state]}"]`, render: () => <PopoverScene state={BELL_STATE[state]} open={false} /> });
const BELL = {
  read: bell("The bell, everything read", "read"), unread: bell("The bell with unread notifications", "unread"),
  loading: bell("The bell while notifications load", "loading"), unavailable: bell("The bell when notifications cannot be read", "unavailable"),
} satisfies Record<BellState, Story>;

const BELL_COLLAPSED = {
  deletion: { title: "Hidden sidebar above the account notice", render: () => <PopoverScene state={BELL_STATE.unread} open={false} collapsed deletion /> },
  unread: { ...BELL.unread, title: "The bell with unread notifications, sidebar minimized", render: () => <PopoverScene state={BELL_STATE.unread} open={false} collapsed /> },
} satisfies Record<"unread" | "deletion", Story>;

const macHidden = () => <PopoverScene state={POPOVER_FEW} mac collapsed open={false} />;
const MAC = {
  inbox: { title: "Notifications from the Relay row", render: () => <PopoverScene state={POPOVER_FEW} mac />, ready: POPOVER_SURFACE },
  open: { title: "Bell in the Relay row", render: () => <PopoverScene state={POPOVER_FEW} mac open={false} /> },
  hidden: { title: "Window controls over Queue", render: macHidden },
  peek: { title: "Keyboard focus inside the floating sidebar", render: macHidden, ready: ".window-sidebar button:focus:not(.window-edge)",
    play: async page => {
      await page.getByRole("button", { name: "Show sidebar" }).focus();
      await page.keyboard.press("Tab");
    } },
  pointer: { title: "Floating sidebar at the window edge", render: macHidden, ready: ".window-sidebar[data-peek] .workspace-rail",
    play: async page => {
      await page.locator(".window-edge").waitFor();
      await page.mouse.move(700, 400);
      await page.mouse.move(2, 400);
    } },
} satisfies Record<string, Story>;

export const NOTIFICATIONS_STORIES = defineSurface("notifications", { popover: POPOVER_STATE, tone: TONE, kind: KIND, combination: COMBINATION, bell: BELL,
  "bell-collapsed": BELL_COLLAPSED, toast: TOAST, mac: MAC, result: {
    upload: toast({ ...NOTICE_BY_TONE.positive, subject: "", workflow: "OCR" }, '[data-slot="toast-title"][aria-label="Done: OCR"]:text-matches("^Done: OCR$")'),
    long: toast({ ...NOTICE_BY_TONE.positive, subject: "Morgan Rivera Anderson Campbell Montgomery Ellis Cooper Walker Taylor" }, 'text=/^Done:/'),
  } });
