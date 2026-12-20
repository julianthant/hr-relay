import { UCPATH_PUBLIC_ORIGIN } from "../../../../models/trust/sign-in-registry.js";
import type { FrameLocator, Page } from "playwright";
import type { Clock } from "../../../../rules/time/clock.js";
import { DateOnlySchema } from "../../../../rules/identity/ids.js";
import { OathProfileSchema, type OathSubject } from "../../../../models/systems/ucpath/oath-signature.js";
import { OathRefusalError } from "../../../../models/workflows/oath-signature/refusal.js";
import { assertOathSubject } from "../../../../rules/ucpath/oath-signature.js";
import { UCPATH_OATH_RECIPES as recipes } from "./oath-ui-registry.js";

export type OathPageAccess = { assertCurrent: () => void; page: Page; clock: Clock };

export function parseOathDisplayDate(raw: string) {
  const match = raw.trim().match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/u);
  const parsed = DateOnlySchema.safeParse(match === null ? raw : `${match[3]}-${match[1]?.padStart(2, "0")}-${match[2]?.padStart(2, "0")}`);
  if (!parsed.success) throw new OathRefusalError("OATH_PROFILE_UNREADABLE");
  return parsed.data;
}

export async function readOathSnapshot(access: OathPageAccess, subject: OathSubject, observation: "persisted" | "staged") {
  const { page, assertCurrent, clock } = access;
  const frame = page.frameLocator(recipes.frame);
  assertCurrent();
  const eid = frame.locator(recipes.displayedEid);
  const name = frame.locator(recipes.displayedName);
  if (await eid.count() !== 1 || await name.count() !== 1 || !await eid.isVisible() || !await name.isVisible()) throw new OathRefusalError("OATH_PROFILE_UNREADABLE");
  const displayedEid = (await eid.innerText()).trim();
  const displayedName = (await name.innerText()).trim();
  const rawDates = await frame.locator(recipes.dates).allTextContents();
  const empty = frame.getByText(recipes.empty, { exact: false });
  const explicitEmpty = await empty.count() === 1 && await empty.isVisible();
  const profile = OathProfileSchema.parse({ emplId: displayedEid, displayedName, dates: rawDates.map(parseOathDisplayDate),
    explicitEmpty, observation, pageStateId: "ucpath.oath.profile-ready", observedAt: clock.now().toISOString() });
  assertCurrent();
  assertOathSubject(profile, subject);
  return profile;
}

export async function openOathProfile(access: OathPageAccess, subject: OathSubject): Promise<FrameLocator> {
  const { page, assertCurrent } = access;
  const url = new URL(page.url());
  if (url.origin !== UCPATH_PUBLIC_ORIGIN) throw new OathRefusalError("OATH_PROFILE_UNREADABLE");
  assertCurrent();
  await page.goto(new URL(recipes.path, url.origin).href, { waitUntil: "domcontentloaded" });
  const frame = page.frameLocator(recipes.frame);
  const search = frame.getByRole("textbox", { name: "Empl ID", exact: true });
  if (!await search.isVisible()) {
    const back = frame.getByRole("button", { name: "Return to Search", exact: true });
    if (await back.count() !== 1 || !await back.isVisible()) throw new OathRefusalError("OATH_PROFILE_UNREADABLE");
    assertCurrent();
    await back.click();
  }
  await search.waitFor({ state: "visible", timeout: 10_000 });
  assertCurrent();
  await search.fill(subject.emplId);
  assertCurrent();
  await frame.getByRole("button", { name: "Search", exact: true }).click();
  await frame.locator(recipes.displayedEid).waitFor({ state: "visible", timeout: 10_000 });
  assertCurrent();
  return frame;
}
