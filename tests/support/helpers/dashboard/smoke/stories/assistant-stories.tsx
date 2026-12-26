import type { Page } from "@playwright/test";
import type { ChatGptAccountSnapshot } from "../../../../../../src/dashboard/surfaces/settings/general/chatgpt-account-model.js";
import type { AssistantHistoryState, AssistantTurn } from "../../../../../../src/dashboard/surfaces/assistant/assistant-model.js";
import type { AssistantFileStage } from "../../../../../../src/dashboard/surfaces/shell/assistant-panel-model.js";
import type { ChatListView } from "../../../../../../src/dashboard/surfaces/shell/hub-shell-model.js";
import { ASSISTANT_FAILURES } from "../../../../../../src/models/dashboard/assistant.js";
import { ASSISTANT_STORY_CHATS, ASSISTANT_STORY_PROMPT, type AssistantReplyScript } from "../../../../fixtures/dashboard/assistant-story-fixtures.js";
import { inertDashboardClient } from "../../../../fixtures/dashboard/shell-story-fixtures.js";
import { withKnownBreaks } from "../known-breaks.js";
import { defineSurface, type Story } from "../story-catalogue.js";
import type { ComposerMenu } from "../../../../../../src/dashboard/surfaces/shell/composer-model.js";
import { AssistantHost, ChatListHost, CONNECTED, type AssistantHostProps } from "./assistant-story-host.js";

const PANEL = '[aria-label="Relay assistant"]';
function scene(title: string, props: AssistantHostProps = {}, story: Partial<Story> = {}): Story {
  return { title, render: () => <AssistantHost props={props} />, ready: PANEL, ...story };
}

const sendMessage = async (page: Page, message: string): Promise<void> => {
  await page.locator("textarea[name=message]").fill(message);
  await page.getByRole("button", { name: "Send message", exact: true }).click();
};
const send = (page: Page) => sendMessage(page, ASSISTANT_STORY_PROMPT);
const press = (name: string) => async (page: Page): Promise<void> => { await page.getByRole("button", { name, exact: true }).first().click(); };
const then = (...steps: readonly ((page: Page) => Promise<void>)[]) => async (page: Page): Promise<void> => { for (const step of steps) await step(page); };
const approvalProps = { modelPreference: { slug: "gpt-6.1-sol", effort: "medium" }, fullAccess: true } satisfies AssistantHostProps;
const openApproval = press("Ask before every action");
const pickFullAccess = then(openApproval, async page => { await page.getByRole("menuitemradio", { name: /^Full access/u }).click(); });

const after = (title: string, props: AssistantHostProps, ready: string, ...more: readonly ((page: Page) => Promise<void>)[]): Story =>
  scene(title, props, { play: then(send, ...more), ready });

const ACCOUNT = {
  loading: scene("The account being read", { account: { state: "loading" } }),
  "signed-out": scene("Not signed in to ChatGPT", { account: { state: "signed-out" } }),
  expired: scene("The ChatGPT sign-in has expired", { account: { state: "expired" } }),
  "sign-in-expired": scene("The sign-in attempt ran out of time", { account: { state: "sign-in-expired" } }),
  "signing-in": scene("Signing in to ChatGPT", { account: { state: "signing-in", attemptId: "attempt-1", expiresAt: "2099-01-01T00:00:00.000Z" } }),
  unavailable: scene("The account could not be read", { account: { state: "unavailable", message: ASSISTANT_FAILURES.CHATGPT_AUTH_UNAVAILABLE }, retryable: true }),
  connected: scene("Connected to ChatGPT", { account: CONNECTED }),
} satisfies Record<ChatGptAccountSnapshot["state"], Story>;

type PlanUsage = Extract<ChatGptAccountSnapshot, { state: "connected" }>["planUsage"];
const plan = (planUsage: PlanUsage): AssistantHostProps => ({ account: { ...CONNECTED, planUsage } });
const PLAN = {
  enabled: scene("Plan usage on", plan("enabled")),
  disabled: scene("Plan usage turned off for the account", plan("disabled")),
  "limit-reached": scene("The plan's usage limit reached", plan("limit-reached")),
} satisfies Record<PlanUsage, Story>;

const TURN = {
  idle: scene("A new chat waiting for a request"),
  waiting: after("A reply being prepared", { client: { reply: "never" } }, 'text="Preparing a reply…"'),
  failed: after("A reply that never arrived", { client: { reply: "lost" } }, 'text="Reply unavailable"'),

  cancelled: after("A stopped request", { ...approvalProps, client: { reply: { refused: "ASSISTANT_CANCELLED" } } }, ".reply-marked"),
  unknown: scene("A queue change without confirmation", { ...approvalProps, queue: "queued", unknown: true },
    { play: press("Remove"), ready: ".hub-chat-notice" }),
} satisfies Record<AssistantTurn["state"], Story>;
const QUEUE = {
  many: scene("Long queued messages", { ...approvalProps, modelChoices: true, queue: "many" }, { ready: ".hub-queue li:nth-child(5)" }),
  steering: scene("A message waiting for the current tool", { ...approvalProps, modelChoices: true, queue: "steering" }, { ready: 'button[aria-label="Steer"]:disabled' }),
  conflict: scene("A waiting message changed in another window", { ...approvalProps, queue: "conflict" }, {
    play: then(press("Edit"), async page => { await page.locator("textarea").fill("Show the latest requests."); }, press("Remove")),
    ready: ".hub-composer-wrap .hub-chat-notice",
  }),
  large: scene("A full queued draft", { ...approvalProps, queue: "queued" }, {
    play: then(press("Edit"), async page => { await page.locator("textarea").fill("Check the open requests. ".repeat(160)); }),
    ready: 'button[aria-label="Save message"]',
  }),
  editing: scene("Editing a queued message", { ...approvalProps, modelChoices: true, queue: "queued" }, { play: press("Edit"), ready: 'button[aria-label="Save message"]' }),
  waiting: scene("An editable composer while a reply is prepared", { ...approvalProps, modelChoices: true, queue: "waiting" }, { ready: 'button[aria-label="Stop reply"]' }),
  queued: scene("A follow-up queued while a reply is prepared", { ...approvalProps, modelChoices: true, queue: "queued" }, { ready: '[data-assistant-queued]' }),
} satisfies Record<NonNullable<AssistantHostProps["queue"]> | "large" | "editing", Story>;

const reply = (script: AssistantReplyScript): AssistantHostProps => ({ client: { reply: script } });
const edit = (title: string, script: "spreadsheet-edit" | "settings-edit" | "undo-edit", message: string): Story =>
  scene(title, { ...reply(script), modelChoices: true, modelPreference: { slug: "gpt-6.1-sol", effort: "medium" } }, { ready: 'text="Edit applied"', play: page => sendMessage(page, message) });
const REPLY = {
  answer: after("A short answer", {}, 'text="10101010"'),
  "answer-long": after("A long answer", reply("answer-long"), 'text=/works full time as a Residence Hall Coordinator/'),
  proposal: after("A proposal waiting on a typed yes", reply("proposal"), 'text=/for 1 .*\\? Reply yes to start\\.$/'),
  "proposal-many": after("Several rows proposed", reply("proposal-many"), 'text=/for 20 people\\? Reply yes to start\\.$/'),
  "spreadsheet-edit": edit("A spreadsheet edit", "spreadsheet-edit", "Rename the spreadsheet to Summer tracker."),
  "settings-edit": edit("A settings edit", "settings-edit", "Turn headless browser mode off."),
  "undo-edit": edit("A spreadsheet edit undone", "undo-edit", "Undo the tracker change."),
  "answered-yes": after("A typed yes that started a run", reply("answered-yes"), '.reply-list'),
  "full-access-dry-run": scene("A dry run started with Full access", { ...approvalProps, ...reply("full-access-dry-run") },
    { play: then(pickFullAccess, async page => { await page.getByRole("textbox", { name: "Message Relay" }).fill("Start a Separations dry run."); }, press("Send message")), ready: '.reply-list' }),
} satisfies Record<Exclude<AssistantReplyScript, "never" | "lost" | { readonly refused: unknown }>, Story>;

const REFUSAL = {
  source: after("A change needs a source", { ...approvalProps, client: { reply: { refused: "ASSISTANT_VALUE_NEEDS_SOURCE" } } }, ".hub-chat-notice"),
  "plan-off": after("A reply refused because the plan is off", { client: { reply: { refused: "ASSISTANT_PLAN_DISABLED" } } }, 'text="Your ChatGPT plan cannot be used here"'),
  "rate-limited": after("A reply refused for too many requests", { client: { reply: { refused: "CHATGPT_RATE_LIMITED" } } }, 'text="ChatGPT is limiting requests"'),
};

const HISTORY = {
  loading: scene("History being read", { loading: true }, { ready: '[aria-label="Loading chat"]', slowFetch: { region: '[aria-label="Loading chat"]' } }),
  failed: scene("History that could not be read", { historyNotice: ASSISTANT_FAILURES.ASSISTANT_HISTORY_UNAVAILABLE }, { ready: 'text="Could not load chat history"' }),
  notice: scene("A note about the saved chat", { historyNotice: ASSISTANT_FAILURES.ASSISTANT_HISTORY_UNSAVED }, { ready: 'role=status' }),
  ready: scene("A chat with nothing said yet", {}, { ready: 'text="How can I help?"' }),
} satisfies Record<AssistantHistoryState, Story>;

const attach = (name: string, mediaType: string) => async (page: Page): Promise<void> => {
  await page.locator('input[type="file"]').setInputFiles({ name, mimeType: mediaType, buffer: Buffer.from("story file") });
};
const attached = (title: string, file: Parameters<typeof attach>, ready: string, props: AssistantHostProps = {}): Story => scene(title, props, { play: attach(...file), ready });
const ATTACHMENT = {
  missing: scene("A file removed before sending", { ...approvalProps, missingFile: true }, { ready: 'text="File not found"' }),
  ready: attached("A file ready to send", ["notes.pdf", "application/pdf"], '.hub-file:not([aria-busy])'),
  spreadsheet: attached("A spreadsheet kept off the assistant", ["people.xlsx", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"], '.hub-file:not([aria-busy])'),
  unsupported: attached("A file the assistant cannot read", ["notes.zip", "application/zip"], 'text="Type not supported"'),
} satisfies Record<AssistantFileStage["state"] | "unsupported" | "missing", Story>;

const chatList = (title: string, chats: Parameters<typeof ChatListHost>[0]["chats"], ready: string, ...more: readonly ((page: Page) => Promise<void>)[]): Story =>
  ({ title, render: () => <ChatListHost chats={chats} />, slowFetch: { region: "#hub-shell-assistant" }, play: then(press("History"), ...more), ready });
const editChat = (action: "Rename" | "Delete") => async (page: Page) => {
  const row = page.locator(".hub-chat-row").first();
  await row.hover();
  await row.getByRole("button", { name: new RegExp(`^${action} chat `, "u") }).click();
};
const CHATS = {
  single: chatList("One chat on hover", [{ id: "single", minutes: 5, group: "Today", title: "Summer hiring requests for all residence halls" }],
    ".hub-chat-row", async page => { await page.locator(".hub-chat-row").hover(); }),
  keyboard: chatList("Keyboard focus in saved chats", ASSISTANT_STORY_CHATS, ".hub-chat-row .hub-icon:focus", async page => {
    await page.locator(".hub-chat-open").first().press("ArrowDown");
  }),
  long: chatList("Editing a long chat title", ASSISTANT_STORY_CHATS, '[aria-label="Chat title"]', editChat("Rename"), async page => {
    await page.getByLabel("Chat title").fill("Summer hiring requests for all residence halls and dining locations");
  }),
  rename: chatList("Rename a chat", ASSISTANT_STORY_CHATS, '[aria-label="Chat title"]', editChat("Rename")),
  blank: chatList("A blank chat title", ASSISTANT_STORY_CHATS, '[role="dialog"] button[type="submit"]:disabled', editChat("Rename"), async page => {
    await page.getByLabel("Chat title").fill("");
  }),
  delete: chatList("Delete a chat", ASSISTANT_STORY_CHATS, 'text="Delete chat?"', editChat("Delete")),
  failed: { title: "Saved chats unavailable", render: () => <ChatListHost chats={ASSISTANT_STORY_CHATS}
    client={{ ...inertDashboardClient(), assistantModelPreference: async () => { throw new Error("Unavailable"); } }} />,
    play: press("History"), ready: 'text="Could not load chats"' },
  listed: chatList("Saved chats in each group", ASSISTANT_STORY_CHATS, ".hub-chat-row"),
  empty: chatList("No saved chats", [], 'text="No chats yet"'),
  "no-match": chatList("A search that matches no chat", ASSISTANT_STORY_CHATS, 'text="No matching chats"', async page => { await page.getByLabel("Search chats").fill("zzzz"); }),
  "read-only": { title: "Saved chats in a sample", render: () => <ChatListHost chats={ASSISTANT_STORY_CHATS} readOnly />, slowFetch: { region: "#hub-shell-assistant" },
    play: then(press("History"), async page => { await page.locator(".hub-chat-open").first().focus(); }), ready: ".hub-chat-row .hub-icon:disabled" },
} satisfies Record<ChatListView | "long" | "single" | "keyboard" | "read-only" | "rename" | "blank" | "delete" | "failed", Story>;

const activity = (title: string, ready: string, read: NonNullable<ReturnType<typeof inertDashboardClient>["assistantActivity"]>, search = false): Story => ({
  title, ready, slowFetch: { region: "#hub-shell-assistant" },
  render: () => <ChatListHost chats={ASSISTANT_STORY_CHATS} client={{ ...inertDashboardClient(), assistantActivity: read }} />,
  play: then(press("History"), async page => {
    await page.getByText("Activity", { exact: true }).click();
    if (search) await page.getByLabel("Search activity").fill("zzz");
  }),
});
const activityList = async () => ({ day: "2026-11-16", rows: [{ id: "00000000-0000-4000-8000-000000000001", label: "Renamed a spreadsheet", at: "2026-11-16T14:00:00.000Z" }] });
const ACTIVITY = {
  loading: activity("Reading activity", '[aria-label="Loading activity"]', () => new Promise(() => undefined)),
  failed: activity("Activity unavailable", 'text="Could not load activity"', async () => { throw new Error("Unavailable"); }),
  empty: activity("No activity", 'text="No activity today"', async () => ({ day: "2026-11-16", rows: [] })),
  many: activity("Several activities", "text=Changed the job end date", async () => ({
    day: "2026-11-16", rows: Array.from({ length: 12 }, (_, index) => ({
      id: crypto.randomUUID(), label: index === 0 ? "Changed the job end date" : `Renamed summer hiring spreadsheet ${String(index)}`, at: "2026-11-16T14:00:00.000Z",
    })),
  })),
  listed: activity("One activity", 'text="Renamed a spreadsheet"', activityList),
  "no-match": activity("No matching activity", 'text="No matching activity"', activityList, true),
};

const MENU = {
  attach: scene("Attach file menu", approvalProps, { play: press("Add files"), ready: '[data-menu="attach"][data-open]' }),
  choices: scene("Model and thinking effort", { ...approvalProps, modelChoices: true }, {
    play: async page => { await page.locator("#hub-model-trigger").click(); }, ready: '[data-menu="model"][data-open]',
  }),
  model: scene("Served model choices in the composer", { account: CONNECTED, modelPreference: { slug: "gpt-6.1-sol", effort: "medium" }, modelChoices: true },
    { ready: "#hub-model-trigger" }),
} satisfies Record<Exclude<ComposerMenu, "approval"> | "choices", Story>;

const APPROVAL = {
  off: scene("Approval menu with Full access off", { ...approvalProps, fullAccess: false }, { play: openApproval, ready: '[data-menu="approval"][data-open]' }),
  on: scene("Approval menu with Full access picked", approvalProps, { play: then(pickFullAccess, press("Full access")), ready: '[data-menu="approval"][data-open]' }),
} satisfies Record<"off" | "on", Story>;

const AUDIT_FIXES = "#532";
const BREAK_SETS = {
  COMPOSER: ["no-dead-disabled-control"],
  COMPOSER_ACCENT: ["no-dead-disabled-control", "primary-button-accent"],
} as const;

const KNOWN_BREAKS = {
  "account/expired": BREAK_SETS.COMPOSER,
  "account/loading": BREAK_SETS.COMPOSER,
  "account/sign-in-expired": BREAK_SETS.COMPOSER,
  "account/signed-out": BREAK_SETS.COMPOSER,
  "account/unavailable": BREAK_SETS.COMPOSER,
  "plan/disabled": BREAK_SETS.COMPOSER,
  "account/signing-in": BREAK_SETS.COMPOSER,
  "plan/limit-reached": BREAK_SETS.COMPOSER,
  "account/connected": BREAK_SETS.COMPOSER,
  "attachment/ready": BREAK_SETS.COMPOSER,
  "attachment/spreadsheet": BREAK_SETS.COMPOSER,
  "attachment/unsupported": BREAK_SETS.COMPOSER,
  "history/failed": BREAK_SETS.COMPOSER,
  "history/notice": BREAK_SETS.COMPOSER,
  "history/ready": BREAK_SETS.COMPOSER,
  "plan/enabled": BREAK_SETS.COMPOSER,
  "refusal/plan-off": BREAK_SETS.COMPOSER,
  "refusal/rate-limited": BREAK_SETS.COMPOSER,
  "reply/answer": BREAK_SETS.COMPOSER,
  "reply/answer-long": BREAK_SETS.COMPOSER,
  "reply/proposal": BREAK_SETS.COMPOSER,
  "reply/proposal-many": BREAK_SETS.COMPOSER,
  "reply/answered-yes": BREAK_SETS.COMPOSER,
  "turn/failed": BREAK_SETS.COMPOSER_ACCENT,
  "turn/idle": BREAK_SETS.COMPOSER,
  "turn/waiting": BREAK_SETS.COMPOSER_ACCENT,
  "history/loading": [...BREAK_SETS.COMPOSER, "skeleton-only-while-fetching"],
} as const;

export const ASSISTANT_STORIES = withKnownBreaks(
  defineSurface("assistant", { account: ACCOUNT, plan: PLAN, turn: TURN, queue: QUEUE, reply: REPLY, refusal: REFUSAL, attachment: ATTACHMENT, history: HISTORY,
    chats: CHATS, activity: ACTIVITY, menu: MENU, approval: APPROVAL }),
  "assistant", AUDIT_FIXES, KNOWN_BREAKS);
