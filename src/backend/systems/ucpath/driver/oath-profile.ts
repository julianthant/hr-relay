import { UCPATH_PUBLIC_ORIGIN } from "../../../../models/trust/sign-in-registry.js";
import type { FrameLocator, Page } from "playwright";
import type { Clock } from "../../../../rules/time/clock.js";
import { DateOnlySchema } from "../../../../rules/identity/ids.js";
import { OathProfileSchema, type OathSubject } from "../../../../models/systems/ucpath/oath-signature.js";
import { OathRefusalError } from "../../../../models/workflows/oath-signature/refusal.js";
import { matchesExactPersonName } from "../../../../rules/matching/name-match.js";
import { assertOathSubject } from "../../../../rules/ucpath/oath-signature.js";
import { UCPATH_OATH_RECIPES as recipes } from "./oath-ui-registry.js";

export type OathPageAccess = { assertCurrent: () => void; page: Page; clock: Clock };

export function parseOathDisplayDate(raw: string) {
  const match = raw.trim().match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/u);
  const parsed = DateOnlySchema.safeParse(match === null ? raw : `${match[3]}-${match[1]?.padStart(2, "0")}-${match[2]?.padStart(2, "0")}`);
  if (!parsed.success) throw new OathRefusalError("OATH_PROFILE_UNREADABLE");
  return parsed.data;
}

function assertOathView(page: Page) {
  const url = new URL(page.url());
  if (url.origin !== UCPATH_PUBLIC_ORIGIN || url.pathname !== recipes.path) throw new OathRefusalError("OATH_PROFILE_UNREADABLE");
}

async function readDisplayedDates(frame: FrameLocator) {
  const add = frame.locator(recipes.add);
  if (await add.count() !== 1 || !await add.isVisible()) throw new OathRefusalError("OATH_PROFILE_UNREADABLE");
  const dates = frame.locator(recipes.dates);
  const display = frame.locator(recipes.oathDateDisplay);
  const count = await dates.count();
  if (count === 0) return [];
  if (count !== 1 || await display.count() !== 1 || !await display.isVisible()) throw new OathRefusalError("OATH_PROFILE_UNREADABLE");
  return [parseOathDisplayDate(await display.innerText())];
}

export async function readOathSnapshot(access: OathPageAccess, subject: OathSubject, observation: "persisted" | "staged") {
  const { page, assertCurrent, clock } = access;
  const frame = page.frameLocator(recipes.frame);
  assertCurrent();
  assertOathView(page);
  const eid = frame.locator(recipes.displayedEid);
  const name = frame.locator(recipes.displayedName);
  if (await eid.count() !== 1 || await name.count() !== 1 || !await eid.isVisible() || !await name.isVisible()) throw new OathRefusalError("OATH_PROFILE_UNREADABLE");
  const displayedEid = (await eid.innerText()).trim();
  const displayedName = (await name.innerText()).trim();
  const identity = OathProfileSchema.pick({ emplId: true, displayedName: true }).parse({ emplId: displayedEid, displayedName });
  if (identity.emplId !== subject.emplId || !matchesExactPersonName(identity.displayedName, subject.expectedName)) throw new OathRefusalError("OATH_IDENTITY_MISMATCH");
  const dates = await readDisplayedDates(frame);
  const empty = frame.getByText(recipes.empty, { exact: false });
  const emptyCount = await empty.count();
  if (emptyCount > 1 || (emptyCount === 1 && !await empty.isVisible())) throw new OathRefusalError("OATH_PROFILE_UNREADABLE");
  const explicitEmpty = emptyCount === 1;
  const profile = OathProfileSchema.parse({ emplId: displayedEid, displayedName, dates,
    explicitEmpty, observation, pageStateId: "ucpath.oath.profile-ready", observedAt: clock.now().toISOString() });
  assertCurrent();
  assertOathView(page);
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
