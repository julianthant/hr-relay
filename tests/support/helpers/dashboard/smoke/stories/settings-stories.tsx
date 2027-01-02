
import { EDIT_STORIES } from "./settings-edit-stories.js";
import type { Page } from "@playwright/test";
import type { ChatGptAccountSnapshot } from "../../../../../../src/dashboard/surfaces/settings/general/chatgpt-account-model.js";
import type { DeleteAccountPresentation } from "../../../../../../src/dashboard/surfaces/settings/general/delete-account-model.js";
import type { EditableSettingsState, SettingsSaveState } from "../../../../../../src/dashboard/surfaces/settings/settings-model.js";
import type { SettingsSectionResolution } from "../../../../../../src/dashboard/surfaces/settings/settings-model.js";
import type { AssistantAccessView } from "../../../../../../src/models/dashboard/chatgpt-account.js";
import type { EditableSettingsWire } from "../../../../../../src/models/dashboard/settings-editor.js";
import { settingsStoryServer, type SettingsStoryServerOptions } from "../../../../fixtures/dashboard/settings-story-fixtures.js";
import { defineSurface, type Story } from "../story-catalogue.js";
import { DUO_WORK_KEY, SettingsHost, type AccountStub, type SettingsHostProps } from "./settings-story-host.js";

type Section = "general" | "account" | "keyboard";
type RuntimeState = EditableSettingsWire["runtimeStatus"]["state"];
type CredentialStore = EditableSettingsWire["protectedSettings"]["state"];
type PlanUsage = Extract<ChatGptAccountSnapshot, { state: "connected" }>["planUsage"];
type SearchState = "no-shortcuts" | "results" | "none" | "reading" | "unavailable";
type DialogName = "edit-timekeeper-name" | "edit-timekeeper-name-refused"
  | "edit-credential" | "disconnect-chatgpt" | "reconnect-chatgpt" | "delete-account" | "discard-changes" | "edit-shortcut" | "edit-shortcut-two-keys" | "edit-shortcut-refused";

type AccountAction = "password-unknown" | "password-and-name-unknown" | "setup-unknown" | "first-setup-unknown" | "sign-in-unknown" | "first-duo-refused"
  | "timekeeper-name-not-saved" | "duo-not-opened" | "duo-key-removed" | "duo-key-not-removed";
type Notice = "sample" | "read-only-failed-read" | "environment-loading" | "restart-required" | "opened-for-check" | "setting-unavailable";

interface Scene {
  readonly host?: Omit<SettingsHostProps, "server" | "section">;
  readonly server?: SettingsStoryServerOptions;
  readonly section?: string;
  readonly play?: (page: Page) => Promise<void>;
  readonly story?: Partial<Story>;
}

function scene(title: string, input: Scene = {}): Story {
  return {
    title,
    render: () => <SettingsHost server={settingsStoryServer(input.server)} section={input.section ?? "general"} {...input.host} />,
    ready: '[aria-label="Settings sections"]',
    ...(input.play === undefined ? {} : { play: input.play }),
    ...input.story,
  };
}

const click = (name: string | RegExp, exact = true) => async (page: Page): Promise<void> => {
  await page.getByRole("button", { name, exact }).first().click();
};
const then = (...steps: readonly ((page: Page) => Promise<void>)[]) => async (page: Page): Promise<void> => { for (const step of steps) await step(page); };

const WINDOW = '[data-settings-path="preferences.notifications.failures"] [role="switch"]';
const loaded = async (page: Page): Promise<void> => { await page.locator(WINDOW).waitFor(); };

const chooseWindow = async (page: Page): Promise<void> => {
  await loaded(page);
  await page.locator(WINDOW).click();
};
const type = (label: string, value: string) => async (page: Page): Promise<void> => { await page.getByLabel(label, { exact: true }).fill(value); };

const LOAD = {
  loading: scene("Settings reading, nothing back yet", { server: { read: "never" }, story: { slowFetch: { region: ".settings-content" } } }),
  failed: scene("Settings could not be read", { server: { read: "fail" }, story: { ready: 'text="Could not load settings"' } }),
  loaded: scene("General, every setting read", { play: loaded }),
} satisfies Record<EditableSettingsState["state"], Story>;

const JOB_END = 'text="Job end date"';
const editDuringReread = async (page: Page): Promise<void> => {
  const month = page.getByRole("spinbutton", { name: /^month, Job end date/ }).first();
  await month.waitFor();
  await page.waitForTimeout(1200);
  await month.click();
  await page.keyboard.type("06302027");
};
const release = async (page: Page): Promise<void> => { await page.evaluate(() => { Reflect.apply(Reflect.get(window, "releaseSettingsRead") as () => void, window, []); }); await page.waitForTimeout(300);
  const month = await page.getByRole("spinbutton", { name: /^month, Job end date/ }).first().textContent();
  if (month?.trim() !== "06") throw new Error(`the edited Job end date did not survive the re-read: ${String(month)}`);
};

const REFRESH = {
  held: scene("General over its kept document during a held re-read, a field mid-edit", { server: { read: "hold-later" }, host: { rereadOnceLoaded: true }, play: editDuringReread, story: { ready: JOB_END } }),
  landed: scene("General after the re-read lands, the edit kept", { server: { read: "hold-later" }, host: { rereadOnceLoaded: true }, play: then(editDuringReread, release), story: { ready: JOB_END } }),
  "kept-document": scene("General over its kept document while a slow re-read runs, the spinner beside Back to app", { server: { read: "hold-later" }, host: { rereadOnceLoaded: true }, story: { ready: '[data-settings-stale] [role="status"]' } }),
} satisfies Record<"held" | "landed" | "kept-document", Story>;

const SECTION = {
  general: scene("General page", { server: { animations: false }, host: { personMotion: true }, play: loaded }),
  account: scene("Account page", { section: "account", story: { ready: 'h1:has-text("Account"), h2:has-text("Account")' } }),
  keyboard: scene("Keyboard page", { section: "keyboard", story: { ready: 'text="Reset all to defaults"' } }),
} satisfies Record<Section, Story>;

const RESOLUTION = {
  open: scene("A section that exists", { play: loaded }),
  unknown: scene("A link to a section that does not exist opens General", { section: "nowhere", play: loaded }),
} satisfies Record<Exclude<SettingsSectionResolution["state"], "empty">, Story>;

const RUNTIME = {
  current: scene("Settings running as saved", { play: loaded }),
  "restart-required": scene("Saved settings waiting on a restart", { server: { runtime: "restart-required" }, story: { ready: 'text=/Restart Relay to apply saved settings/' } }),
} satisfies Record<RuntimeState, Story>;

const CREDENTIALS = {
  available: scene("Account with UCSD sign-in saved", { section: "account", story: { ready: '[aria-label="UCSD sign-in"]' } }),
  unknown: scene("Account with the credential store unavailable", { section: "account", server: { credentials: "unavailable" }, story: { ready: 'text=/Credentials unavailable/' } }),
} satisfies Record<CredentialStore, Story>;

type CredentialCombo = "none-saved";
const CREDENTIAL_COMBO = {
  "none-saved": scene("Account in a blank workspace", { section: "account", host: { account: { blank: true } },
    server: { credentials: "empty" }, story: { ready: '[aria-label="UCSD sign-in"] [data-settings-path="protected.ucpathUserId"]' } }),
} satisfies Record<CredentialCombo, Story>;

const saveStory = (title: string, server: SettingsStoryServerOptions, ready: string): Story => scene(title, { server, play: chooseWindow, story: { ready } });
const SAVE = {
  idle: scene("A setting with nothing changed", { play: loaded }),
  saving: scene("A save sent, no answer yet", { server: { save: "never" }, play: chooseWindow, story: { ready: WINDOW } }),
  applied: saveStory("A save that lands", { save: "applied" }, 'text=/Saved /'),
  refused: saveStory("A save the server refused", { save: "rejected" }, 'text=/Settings not saved/'),
  conflict: saveStory("A save over settings that changed elsewhere", { save: "conflict" }, 'text=/Settings not saved/'),
  unconfirmed: saveStory("A save whose answer was lost", { save: "lost" }, 'text=/Could not confirm the save/'),
} satisfies Record<SettingsSaveState["state"], Story>;

type SaveCombo = "replayed" | "restart-required";
const SAVE_COMBO = {
  replayed: saveStory("A save that was already saved", { save: "replayed" }, 'text=/Already saved /'),
  "restart-required": saveStory("A save that needs a restart", { save: "restart" }, 'text=/restart to use them/'),
} satisfies Record<SaveCombo, Story>;

const chatGpt = (title: string, snapshot: ChatGptAccountSnapshot, ready: string): Story => scene(title, { host: { chatGpt: snapshot }, story: { ready } });
const REFUSED_RENEWAL: ChatGptAccountSnapshot = { state: "unavailable", code: "CHATGPT_RENEWAL_REFUSED",
  message: "ChatGPT reconnect is not allowed on this copy.", account: { state: "expired" } };
const CHATGPT = {
  loading: scene("ChatGPT account being read", { host: { chatGpt: { state: "loading" } }, story: { ready: '[aria-label="Loading ChatGPT account"]', slowFetch: { region: '[aria-label="Loading ChatGPT account"]' } } }),
  "signed-out": chatGpt("ChatGPT not connected", { state: "signed-out" }, 'role=button[name="Connect"]'),
  expired: chatGpt("ChatGPT sign-in expired", { state: "expired" }, 'text="Session expired"'),
  "sign-in-expired": chatGpt("ChatGPT sign-in attempt timed out", { state: "sign-in-expired" }, 'text="Sign-in expired"'),
  "signing-in": chatGpt("Waiting for ChatGPT sign-in in the browser",
    { state: "signing-in", attemptId: "attempt", expiresAt: "2026-09-13T12:10:00.000Z", authorizationUrl: "https://auth.openai.com/oauth/authorize?attempt" }, 'text="Finish in your browser"'),
  unavailable: chatGpt("ChatGPT sign-in unavailable", { state: "unavailable", message: "ChatGPT sign-in is unavailable.", account: { state: "expired" } }, 'text="ChatGPT unavailable"'),
  connected: chatGpt("ChatGPT connected", { state: "connected", name: "Jordan Lee", email: "jordan.lee@example.com", planUsage: "enabled" }, 'text="jordan.lee@example.com"'),
  "renewal-refused": chatGpt("ChatGPT session this copy cannot renew", REFUSED_RENEWAL, 'role=button[name="Reconnect"]'),
} satisfies Record<ChatGptAccountSnapshot["state"] | "renewal-refused", Story>;

const connection = (title: string, assistantAccess: AssistantAccessView, ready: string, play?: Scene["play"]): Story => scene(title, {
  host: { chatGpt: { state: "connected", name: "Jordan Lee", email: "jordan.lee@example.com", planUsage: "enabled" }, assistantAccess },
  ...(play === undefined ? {} : { play }),
  story: { ready },
});
const KEY_FILE_REFUSED: AssistantAccessView = { mode: "api-key", apiKeyAvailable: false, apiKeyProblem: "CHATGPT_KEY_FILE_REFUSED" };
const CONNECTION = {
  subscription: connection("Assistant on the subscription", { mode: "subscription", apiKeyAvailable: true }, 'input[value="subscription"]:checked'),
  "api-key": connection("Assistant on the API key", { mode: "api-key", apiKeyAvailable: true }, 'input[value="api-key"]:checked'),
  unconfirmed: connection("A connection choice Relay could not confirm", { mode: "subscription", apiKeyAvailable: true }, 'text="Could not confirm the change"',
    async page => { await page.getByText("API key", { exact: true }).click(); }),
  "key-entry": connection("Assistant waiting for an API key", { mode: "subscription", apiKeyAvailable: false }, 'input[type="password"]',
    async page => { await page.getByText("API key", { exact: true }).click(); }),
  "key-too-long": connection("An overlong key rejected locally", { mode: "subscription", apiKeyAvailable: false }, 'text="This key did not work"', async page => {
    await page.getByText("API key", { exact: true }).click();
    await page.locator('input[type="password"]').fill("x".repeat(4097));
    await page.getByRole("button", { name: "Save API key" }).click();
  }),
  "key-refused": connection("An API key that did not work", { mode: "subscription", apiKeyAvailable: false }, 'text="This key did not work"', async page => {
    await page.getByText("API key", { exact: true }).click();
    await page.locator('input[type="password"]').fill("synthetic-story-key");
    await page.getByRole("button", { name: "Save API key", exact: true }).click();
  }),
  "key-edit": connection("Replacing the saved API key", { mode: "api-key", apiKeyAvailable: true }, 'input[type="password"]:focus',
    async page => { await page.getByRole("button", { name: "Edit API key", exact: true }).click(); }),
  "key-removal": connection("Removing the saved API key", { mode: "api-key", apiKeyAvailable: true }, 'text="Remove API key?"',
    async page => { await page.getByRole("button", { name: "Remove API key", exact: true }).click(); }),
  "key-file-refused": connection("A saved key file Relay cannot use", KEY_FILE_REFUSED, 'text="Relay cannot use the key file or its folder; remove the key"'),
  "key-file-unused": connection("A key file Relay cannot use while on the subscription", { ...KEY_FILE_REFUSED, mode: "subscription" },
    'text="Relay cannot use the API key file or its folder"'),
  "key-not-removed": connection("An API key Relay could not remove", KEY_FILE_REFUSED, 'text=/Could not remove the key/', async page => {
    await page.getByRole("button", { name: "Remove API key", exact: true }).click();
    await page.getByRole("dialog").getByRole("button", { name: "Remove", exact: true }).click();
  }),
} satisfies Record<AssistantAccessView["mode"] | "unconfirmed" | "key-entry" | "key-too-long" | "key-refused" | "key-edit" | "key-removal" | "key-file-refused" | "key-file-unused" | "key-not-removed", Story>;

const plan = (title: string, planUsage: PlanUsage, ready: string): Story => chatGpt(title, { state: "connected", name: "Jordan Lee", email: "jordan.lee@example.com", planUsage }, ready);
const PLAN = {
  enabled: plan("ChatGPT connected with plan access", "enabled", 'role=link[name="Manage usage"]'),
  disabled: plan("ChatGPT connected without plan access", "disabled", 'text="No plan access"'),
  "limit-reached": plan("ChatGPT connected at its usage limit", "limit-reached", 'text="Usage limit reached"'),
} satisfies Record<PlanUsage, Story>;

const deleting = (title: string, deleteAccount: DeleteAccountPresentation, ready: string): Story =>
  scene(title, { section: "account", host: { deleteAccount }, story: { ready } });
const DELETE = {
  unavailable: deleting("Erase not available", { state: "unavailable" }, 'button[aria-label="Erase"]:disabled'),
  ready: deleting("Erase ready", { state: "ready", onConfirm: () => undefined }, 'button[aria-label="Erase"]:enabled'),
  deleting: deleting("Erasing Relay data", { state: "deleting" }, 'text="Erasing Relay data…"'),
  refused: deleting("Account deletion refused", { state: "refused", message: "Relay could not finish or confirm the account deletion. Reload Relay to check the workspace." }, 'text="Relay could not finish or confirm the account deletion. Reload Relay to check the workspace."'),
  uncertain: deleting("Account deletion not confirmed", { state: "uncertain", message: "Relay could not confirm data erasure. Reload Relay to check the workspace." }, 'text="Relay could not confirm data erasure. Reload Relay to check the workspace."'),
} satisfies Record<DeleteAccountPresentation["state"], Story>;

const find = (query: string): ((page: Page) => Promise<void>) => then(type("Search settings", query), async page => { await page.getByLabel("Search settings", { exact: true }).blur(); });
const SEARCH = {
  "no-shortcuts": scene("Keyboard without a matching command", { section: "keyboard",
    play: async page => { await page.getByLabel("Search shortcuts").fill("zzzz"); }, story: { ready: 'text="No shortcuts found"' } }),
  results: scene("Search with matching settings", { play: then(loaded, find("browser")), story: { ready: '[role="status"]:has-text("found")' } }),
  none: scene("Search with no matching setting", { play: then(loaded, find("zzzz")), story: { ready: 'text="No settings found"' } }),
  reading: scene("Search while settings are still being read", { server: { read: "never" }, play: find("zzzz"), story: { ready: 'text="Reading settings…"', slowFetch: { region: ".settings-content" } } }),
  unavailable: scene("Search after settings could not be read", { server: { read: "fail" }, play: find("zzzz"), story: { ready: 'text="Settings fields unavailable"' } }),
} satisfies Record<SearchState, Story>;

const still = async (page: Page): Promise<void> => {
  await page.mouse.move(1, 1);
  await page.evaluate(() => Promise.all(document.getAnimations().map(animation => animation.finished.catch(() => undefined))));
};
const refusedDetails: AccountStub = { details: { state: "refused", code: "PROFILE_NAME_REFUSED" } };
const onAccount = (title: string, play: Scene["play"], ready: string, extra: Partial<Scene> = {}): Story => scene(title, { section: "account", ...(play === undefined ? {} : { play }), story: { ready }, ...extra });
const DIALOG = {
  "edit-timekeeper-name": onAccount("Editing the timekeeper name", click("Edit timekeeper name"), '[role="dialog"]'),
  "edit-timekeeper-name-refused": onAccount("A name change the server refused", then(click("Edit timekeeper name"), type("Timekeeper name", "Jordan Q Lee"), click("Save"), still), '[role="dialog"] [role="alert"], [role="dialog"] [data-slot="field-error"]', { host: { account: refusedDetails } }),
  "edit-credential": onAccount("Editing the UCSD username", click("Edit UCSD username"), '[role="dialog"]'),
  "disconnect-chatgpt": scene("Asked to disconnect ChatGPT", { host: { chatGpt: { state: "connected", name: "Jordan Lee", email: "jordan.lee@example.com", planUsage: "enabled" } }, play: click("Disconnect"), story: { ready: 'text="Disconnect ChatGPT?"' } }),
  "reconnect-chatgpt": scene("Asked to reconnect ChatGPT", { host: { chatGpt: REFUSED_RENEWAL }, play: click("Reconnect"), story: { ready: 'text="Reconnect ChatGPT?"' } }),
  "delete-account": onAccount("Asked to delete the account", click("Erase"), 'role=dialog[name="Erase Relay data"]', { host: { deleteAccount: { state: "ready", onConfirm: () => undefined } } }),
  "discard-changes": scene("Asked to discard unsaved changes", { server: { save: "never" }, play: then(chooseWindow, click("Back to app, Close settings")), story: { ready: 'text="Discard changes?"' } }),
  "edit-shortcut": scene("Editing a keyboard shortcut", { section: "keyboard", play: click("Edit Search shortcut"), story: { ready: 'role=dialog[name="Edit Search shortcut"]' } }),
  "edit-shortcut-two-keys": scene("Editing a command with two keys, the second one removed", { section: "keyboard", play: then(click("Edit Next run shortcut"), click("Remove Next run shortcut 2")),
    story: { ready: 'role=dialog[name="Edit Next run shortcut"]' } }),
  "edit-shortcut-refused": scene("A shortcut the page refused", { section: "keyboard",
    play: then(click("Edit Next run shortcut"), async page => { await page.getByLabel("Next run shortcut 1", { exact: true }).press("r"); }, click("Save")),
    story: { ready: 'text="Shortcut already assigned"' } }),
} satisfies Record<DialogName, Story>;

const savePassword = then(click("Edit UCSD password"),
  async page => { await page.getByRole("dialog").locator('input[name="ucpathPassword"]').fill("synthetic-input"); }, click("Save"));
const ACTION = {
  "password-unknown": onAccount("An unanswered password save with credentials unavailable", savePassword,
    'text="Could not confirm the save"', { server: { save: "lost-credential" } }),
  "password-and-name-unknown": onAccount("An unanswered password save and an unanswered name change",
    then(savePassword, click("Edit timekeeper name"), type("Timekeeper name", "Jordan Q Lee"), click("Save")), ".settings-save-problem + .settings-save-problem",
    { server: { save: "lost-credential" }, host: { account: { details: { state: "refused", code: "PROFILE_DETAILS_CHANGE_UNKNOWN" } } } }),
  "timekeeper-name-not-saved": onAccount("A name change whose answer was lost", then(click("Edit timekeeper name"), type("Timekeeper name", "Jordan Q Lee"), click("Save")),
    'text="Could not confirm the save"', { host: { account: { details: { state: "refused", code: "PROFILE_DETAILS_CHANGE_UNKNOWN" } } } }),
  "setup-unknown": scene("No reply to Set up again", { section: "account", host: { account: { checkingStart: true } }, story: { ready: 'button[aria-label="Retry"]' } }),
  "first-setup-unknown": scene("No reply to Set up Duo", { section: "account", server: { credentials: "saved" },
    host: { account: { firstDuo: true, checkingStart: true } }, story: { ready: 'button[aria-label="Retry"]' } }),
  "sign-in-unknown": chatGpt("No reply to Connect", { state: "unavailable", message: "Could not check ChatGPT", account: { state: "signed-out" } }, 'text="Could not check ChatGPT"'),
  "first-duo-refused": onAccount("First Duo setup refused", click("Set up Duo"), 'text="Setup is busy"',
    { server: { credentials: "saved" }, host: { account: { firstDuo: true, duo: "Setup is busy. Try later." } } }),
  "duo-not-opened": onAccount("Duo setup could not be opened", click("Set up again"), 'text=/Could not open Duo setup/', { host: { account: { duo: "Could not open Duo setup" } } }),
  "duo-key-removed": onAccount("A security key removed", then(click("Remove Work security key"), click("Remove")), 'text="Security key removed"'),
  "duo-key-not-removed": onAccount("A security key removal that was refused", then(click("Remove Work security key"), click("Remove")), 'text="Security key not removed"', { host: { account: { duoChange: { state: "refused", code: "DUO_CREDENTIAL_UNAVAILABLE" } } } }),
} satisfies Record<AccountAction, Story>;

type DuoKeysStory = "loading" | "unavailable" | "one-key" | "several-keys" | "rename" | "confirm-removal" | "last-key-removed";
const showSecurity = (page: Page): Promise<void> => page.getByRole("group", { name: "Duo security keys", exact: true }).scrollIntoViewIfNeeded();
const duoKeys = (title: string, keys: NonNullable<AccountStub["duoKeys"]>, ready: string, play?: Scene["play"]): Story =>
  onAccount(title, play === undefined ? showSecurity : then(showSecurity, play), ready, { host: { account: { duoKeys: keys } } });
const WORK_KEY = [DUO_WORK_KEY];
const loadingDuoKeys = '[aria-label="Loading Duo security keys"]';
const finishDuoRemoval = async (page: Page): Promise<void> => {
  await click("Remove")(page);
  await page.getByRole("button", { name: "Set up", exact: true }).and(page.locator(":focus")).waitFor();
  await page.getByRole("heading", { name: "Account", exact: true }).click();
};
const DUO_KEYS = {
  loading: scene("Duo security keys loading", { section: "account", host: { account: { duoKeys: "loading" } }, play: showSecurity, story: { ready: loadingDuoKeys, slowFetch: { region: loadingDuoKeys } } }),
  unavailable: duoKeys("Duo security keys unavailable", "unavailable", 'text="Duo keys unavailable"'),
  "one-key": duoKeys("One Duo security key", WORK_KEY, 'text="Work security key"'),
  "several-keys": duoKeys("Several Duo security keys", [...WORK_KEY, { id: "b".repeat(64), shortId: "bC34de56", addedAt: "2026-09-02T12:00:00.000Z" }], 'text="Key bC34de56"'),
  rename: duoKeys("Rename a Duo security key", WORK_KEY, 'text="Rename security key"', then(click("Rename Work security key"), type("Name", "Office security key"))),
  "confirm-removal": duoKeys("Confirm removal of a Duo security key", WORK_KEY, 'text="Remove security key?"', click("Remove Work security key")),
  "last-key-removed": duoKeys("The last Duo security key was removed", WORK_KEY, 'role=button[name="Set up"s]', then(click("Remove Work security key"), finishDuoRemoval)),
} satisfies Record<DuoKeysStory, Story>;

const NOTICE = {
  sample: scene("Account in a sample", { host: { access: "sample" }, section: "account", story: { ready: '[aria-label="Edit timekeeper name"]' } }),
  "read-only-failed-read": scene("General unreadable while the environment is unavailable", { host: { access: "unavailable" }, server: { read: "fail" },
    story: { ready: 'text="Could not load settings"' } }),
  "environment-loading": scene("Account while the environment is still being read", { host: { access: "loading" }, section: "account", story: { ready: '[aria-label="Edit timekeeper name"]' } }),
  "restart-required": scene("Restart notice over General", { server: { runtime: "restart-required" }, story: { ready: 'text=/Restart Relay to apply saved settings/' } }),
  "opened-for-check": scene("Opened from a Run dialog's Fix button", { host: { backToRun: true, searchTarget: "protected.ucpathPassword" }, section: "account",
    server: { save: "credential-read-failed" }, story: { ready: 'text=/change the highlighted setting/' } }),
  "setting-unavailable": scene("A search target that is not on the page", { host: { searchTarget: "nothing.here" }, play: loaded, story: { ready: 'text=/Setting unavailable/' } }),
} satisfies Record<Notice, Story>;

const FULL_ACCESS = '[data-settings-path="assistant.fullAccess"]';
const PERMISSION = {
  off: scene("Full access turned off", { play: loaded, story: { ready: `${FULL_ACCESS} [data-selected="false"], ${FULL_ACCESS} input:not(:checked)` } }),
  on: scene("Full access turned on", { play: async page => { await page.getByRole("switch", { name: "Full access" }).click(); },
    story: { ready: `${FULL_ACCESS} input:checked:enabled` } }),
} satisfies Record<"off" | "on", Story>;

const CREDENTIAL_RECOVERY = {
  "read-failed": scene("Credentials that could not be read", { section: "credentials", server: { read: "fail" }, story: { ready: 'text="Could not load credentials"' } }),
} satisfies Record<"read-failed", Story>;

export const SETTINGS_STORIES = defineSurface("settings", {
  load: LOAD, section: SECTION, resolution: RESOLUTION, runtime: RUNTIME, credentials: CREDENTIALS, "credential-recovery": CREDENTIAL_RECOVERY, "credential-combo": CREDENTIAL_COMBO,
  refresh: REFRESH, save: SAVE, "save-combo": SAVE_COMBO, chatgpt: CHATGPT, connection: CONNECTION,
  plan: PLAN, delete: DELETE, search: SEARCH, dialog: DIALOG, action: ACTION, "duo-keys": DUO_KEYS, notice: NOTICE,
  permission: PERMISSION, edit: EDIT_STORIES,
});

