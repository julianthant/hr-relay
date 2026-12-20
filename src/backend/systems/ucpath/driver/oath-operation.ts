import { UCPATH_PUBLIC_ORIGIN } from "../../../../models/trust/sign-in-registry.js";
import { UcpathOathDriverSchema, type UcpathOathDriver } from "../../../../models/ui/ucpath-oath-signature.js";
import type { OathTarget } from "../../../../models/systems/ucpath/oath-signature.js";
import { OathRefusalError } from "../../../../models/workflows/oath-signature/refusal.js";
import { oathProfileState } from "../../../../rules/ucpath/oath-signature.js";
import { clickWithMutationCapability } from "../../browser-shared/mutation-click.js";
import { canonicalJsonStringify } from "../../../../rules/validation/canonical-json.js";
import { openOathProfile, readOathSnapshot, parseOathDisplayDate, type OathPageAccess } from "./oath-profile.js";
import { UCPATH_OATH_RECIPES as recipes } from "./oath-ui-registry.js";

async function stageOath(access: OathPageAccess, input: OathTarget) {
  const frame = await openOathProfile(access, input);
  if (oathProfileState(await readOathSnapshot(access, input, "persisted"), input) !== "absent") throw new OathRefusalError("OATH_DATE_CONFLICT");
  access.assertCurrent();
  await frame.locator(recipes.add).click();
  const date = frame.locator(recipes.dateInput);
  await date.waitFor({ state: "visible", timeout: 10_000 });
  const [year, month, day] = input.signatureDate.split("-");
  access.assertCurrent();
  await date.fill(`${month}/${day}/${year}`);
  if (parseOathDisplayDate(await date.inputValue()) !== input.signatureDate) throw new OathRefusalError("OATH_DATE_CONFLICT");
  access.assertCurrent();
  await frame.getByRole("button", { name: "OK", exact: true }).click();
  await date.waitFor({ state: "hidden", timeout: 10_000 });
  const profile = await readOathSnapshot(access, input, "staged");
  if (oathProfileState(profile, input) !== "present") throw new OathRefusalError("OATH_DATE_CONFLICT");
  return profile;
}

async function saveOath(access: OathPageAccess, input: OathTarget, capability: Parameters<UcpathOathDriver["saveOathSignature"]>[1]) {
  if (oathProfileState(await readOathSnapshot(access, input, "staged"), input) !== "present") throw new OathRefusalError("OATH_DATE_CONFLICT");
  const frame = access.page.frameLocator(recipes.frame);
  const answered = access.page.waitForResponse(response => response.request().method() === "POST"
    && response.request().frame().name() === "TargetContent"
    && new URL(response.url()).origin === UCPATH_PUBLIC_ORIGIN, { timeout: 15_000 })
    .then(response => ({ response }), (error: unknown) => ({ error }));
  access.assertCurrent();
  await clickWithMutationCapability(capability, frame.getByRole("button", { name: "Save", exact: true }));
  const answer = await answered;
  if ("error" in answer) throw answer.error;
  if (!answer.response.ok()) throw new OathRefusalError("OATH_PROFILE_UNREADABLE");
  access.assertCurrent();
  await openOathProfile(access, input);
  return readOathSnapshot(access, input, "persisted");
}

export function createUcpathOathOperations(access: OathPageAccess): UcpathOathDriver {
  let staged: OathTarget | undefined;
  const operations: UcpathOathDriver = {
    async readOathProfile(input) {
      staged = undefined;
      await openOathProfile(access, input);
      return readOathSnapshot(access, input, "persisted");
    },
    async stageOathSignature(input) {
      staged = undefined;
      const profile = await stageOath(access, input);
      staged = input;
      return profile;
    },
    async saveOathSignature(input, capability) {
      if (staged === undefined || canonicalJsonStringify(staged) !== canonicalJsonStringify(input)) throw new OathRefusalError("OATH_DATE_CONFLICT");
      staged = undefined;
      return saveOath(access, input, capability);
    },
  };
  return UcpathOathDriverSchema.parse(operations);
}
