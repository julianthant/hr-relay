import { StorageNotice } from "../../../../../../src/dashboard/surfaces/settings/storage/storage-settings.js";
import { StoryFrame } from "./story-frame.js";
import type { Page } from "@playwright/test";
import { settingsStoryServer } from "../../../../fixtures/dashboard/settings-story-fixtures.js";
import type { Story } from "../story-catalogue.js";
import { DUO_WORK_KEY, SettingsHost, type SettingsHostProps } from "./settings-story-host.js";

type EditState = "account-loading" | "keyboard-failed" | "performance" | "performance-loading" | "mac" | "password-refused"
  | "storage-unavailable" | "university-search" | "performance-open" | "long-account" | "long-keys" | "pending-name" | "pending-initials" | "pending-username" | "pending-password"
  | "pending-key" | "pending-removal" | "pending-rename" | "pending-duo-removal" | "pending-shortcut" | "pending-date" | "leave-tab" | "send-menu"
  | "pending-send" | "disabled-edit" | "disabled-delete" | "date-menu" | "search-focus";
const longName = "Sample ".repeat(14).trim();
const connected = { state: "connected", name: longName, email: ["sample".repeat(10), "example.invalid"].join("@"), planUsage: "enabled" } as const;
const access = { chatGpt: connected, assistantAccess: { mode: "api-key", apiKeyAvailable: true } } as const;
const pending = { section: "account", account: { pending: true } };
const click = (page: Page, name: string) => page.getByRole("button", { name, exact: true }).click();
function edit(title: string, host: Omit<SettingsHostProps, "server">, ready: string, play?: Story["play"]): Story {
  return { title, ready, render: () => <SettingsHost {...host} server={settingsStoryServer({ save: "never" })} />, ...(play && { play }) };
}
function saveField(label: string, value: string, credential = false): Story {
  return edit(`Saving ${label}`, pending, credential ? '[aria-label="UCSD sign-in"]' : '[role="dialog"] input:read-only', async page => {
    await click(page, `Edit ${label}`);
    await page.getByRole("dialog").locator("input").first().fill(value);
    await click(page, "Save");
    await page.mouse.move(1, 1);
  });
}
const keys = [DUO_WORK_KEY, { ...DUO_WORK_KEY, id: "b".repeat(64), shortId: "bC34de56" }];

function reading(section: string): Story {
  return {
    title: `Reading ${section}`,
    render: () => <SettingsHost section={section} server={settingsStoryServer({ read: "never" })} />,
    ready: '[data-loading-layout]:not(.invisible)',
    slowFetch: { region: ".settings-content" },
  };
}

export const EDIT_STORIES = {
  "account-loading": reading("account"),
  "performance-loading": reading("performance"),
  performance: edit("Performance", { section: "performance" }, 'text="Additional limits"'),
  "performance-open": edit("Additional limits expanded", { section: "performance" }, ".settings-performance-disclosure-content", async page => {
    await page.locator(".settings-performance-disclosure button").first().click();
    await page.locator(".settings-performance-disclosure-content").first().scrollIntoViewIfNeeded();
  }),
  mac: edit("Settings in a Mac window", { section: "account", mac: true }, '[aria-label="UCSD sign-in"]'),
  "keyboard-failed": {
    title: "Keyboard with a failed settings read",
    render: () => <SettingsHost section="keyboard" server={settingsStoryServer({ read: "fail" })} />,
    ready: 'text="Could not load settings"',
  },
  "storage-unavailable": {
    title: "Storage unavailable",
    render: () => <StoryFrame><StorageNotice storage={{ authority: "unavailable" }} /></StoryFrame>,
    ready: 'text="Storage unavailable, see Notifications"',
  },
  "university-search": edit("Find University access", { section: "account" }, '[aria-label="UCSD sign-in"]', async page => {
    await page.getByLabel("Search settings").fill("university access");
    await page.keyboard.press("ArrowDown");
  }),
  "password-refused": {
    title: "Password refused with a retained draft",
    render: () => <SettingsHost section="account" server={settingsStoryServer({ save: "rejected" })} />,
    ready: 'text="Credentials not saved, your draft is kept"',
    play: async page => {
      await click(page, "Edit UCSD password");
      await page.getByRole("dialog").locator('input[name="ucpathPassword"]').fill("synthetic-input");
      await click(page, "Save");
    },
  },
  "long-account": edit("Long account name and address", { section: "general", chatGpt: connected }, 'button[aria-label="Disconnect"]'),
  "long-keys": edit("Long names in Account and Duo", { section: "account", account: { values: { name: longName, timekeeper: longName },
    duoKeys: keys.map((key, index) => ({ ...key, name: `${index + 1} ${"Sample".repeat(20)}` })) } }, 'button[aria-label^="Rename 2"]'),
  "pending-name": saveField("timekeeper name", "Sample Name"),
  "pending-initials": saveField("timekeeper initials", "SN"),
  "pending-username": saveField("UCSD username", "sample", true),
  "pending-password": saveField("UCSD password", "synthetic-input", true),
  "pending-key": edit("Checking a replacement key", { section: "general", ...access, checkingKey: true }, '[aria-label="Checking API key"]', async page => {
    await click(page, "Edit API key");
    await page.locator('input[type="password"]').fill("synthetic-input");
    await click(page, "Save API key");
  }),
  "pending-removal": edit("Removing a saved key", { section: "general", ...access, checkingKey: true }, 'button[aria-label="Remove API key"]:disabled', async page => {
    await click(page, "Remove API key");
    await click(page, "Remove");
  }),
  "pending-rename": edit("Renaming a Duo key", pending, 'text="Sample key"', async page => {
    await click(page, "Rename Work security key");
    await page.getByLabel("Name", { exact: true }).fill("Sample key");
    await click(page, "Save");
  }),
  "pending-duo-removal": edit("Removing a Duo key", pending, 'button[aria-label="Set up"]', async page => {
    await click(page, "Remove Work security key");
    await click(page, "Remove");
  }),
  "pending-shortcut": edit("Saving a command", { section: "keyboard" }, '[role="dialog"]', async page => {
    await click(page, "Edit Next run shortcut");
    await page.getByLabel("Next run shortcut 1", { exact: true }).press("x");
    await click(page, "Save");
    await page.mouse.move(1, 1);
  }),
  "pending-date": edit("Editing a date while Full access saves", { section: "general" }, '[data-settings-path="assistant.fullAccess"] [role="switch"][aria-busy="true"]:checked', async page => {
    await page.getByRole("switch", { name: "Full access" }).click();
    await page.getByRole("spinbutton", { name: /^month, Job end date/ }).first().click();
    await page.keyboard.type("06292027");
  }),
  "leave-tab": edit("Leaving General with an unsaved change", { section: "general" }, 'text="Discard changes?"', async page => {
    await page.locator('[data-settings-path="preferences.notifications.failures"] [role="switch"]').click();
    await page.getByRole("link", { name: "Account", exact: true }).click();
  }),
  "send-menu": edit("Choosing the Send shortcut", { section: "keyboard" }, 'role=option[name="Enter"s]', async page => {
    await page.getByRole("combobox", { name: "Send shortcut" }).click();
  }),
  "disabled-edit": edit("Read-only timekeeper name", { section: "account", access: "sample" }, '[role="tooltip"]', async page => {
    await page.getByRole("button", { name: "Edit timekeeper name" }).hover();
  }),
  "disabled-delete": edit("Erasing unavailable", { section: "account" }, '[role="tooltip"]', async page => {
    await page.getByRole("button", { name: "Erase" }).hover();
  }),
  "date-menu": edit("Choosing a job end date", { section: "general" }, '[role="dialog"][data-slot="calendar-popover"]', async page => {
    await page.locator('[data-settings-path$="jobEndDate"] button').first().click();
  }),
  "search-focus": edit("Keyboard focus on Settings search", { section: "general" }, 'input[aria-label="Search settings"]:focus-visible', async page => {
    await page.keyboard.press("Tab");
    await page.getByLabel("Search settings").focus();
  }),
  "pending-send": edit("Saving the Send shortcut", { section: "keyboard" }, '[role="combobox"][aria-busy="true"]:disabled', async page => {
    await page.getByRole("combobox", { name: "Send shortcut" }).click();
    await page.getByRole("option", { selected: false }).click();
  }),
} satisfies Record<EditState, Story>;
