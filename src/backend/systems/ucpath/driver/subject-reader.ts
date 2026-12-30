import { SCT_DISPLAYED_NAME } from "../../../../models/ui/ucpath-salary-cost-transfer.js";
import { UCPATH_PAYPATH_DISPLAYED_NAME } from "../../../../models/ui/ucpath-paypath.js";
import { UCPATH_OATH_DISPLAYED_EID } from "../../../../models/ui/ucpath-oath-signature.js";
import { UCPATH_OATH_RECIPES } from "./oath-ui-registry.js";
import { UCPATH_HIRE_SUBJECT } from "../../../../models/ui/ucpath-hire.js";
import { UCPATH_CONTACT_DISPLAYED_NAME } from "../../../../models/ui/ucpath-emergency-contact.js";
import { UCPATH_PENDING_CONTACT_RECIPES } from "./ui-registry.js";
import { UCPATH_SS_SMART_HR_DETAIL_NAME } from "../../../../models/ui/ucpath-transaction-findings.js";
import { UcpathContactRefusedError } from "../../../../models/systems/ucpath/emergency-contacts.js";
import type { Page } from "playwright";
import { EidSchema } from "../../../../rules/identity/ids.js";
import {
  UCPATH_PERSON_ORG_DISPLAYED_EID,
  UCPATH_PERSON_ORG_DISPLAYED_NAME,
  UCPATH_PERSON_ORG_EID_DISPLAY,
  UCPATH_PERSON_ORG_NAME_DISPLAY,
} from "../../../../models/ui/ucpath-person-org.js";
import type { UcpathStoreDriver } from "../../../../models/ui/ucpath-driver.js";
import {
  UCPATH_SMART_HR_DISPLAYED_PERSON_NAME,
  UCPATH_SMART_HR_IN_PROGRESS_NAME,
  UCPATH_SS_SMART_HR_DISPLAYED_NAME,
} from "../../../../models/ui/ucpath-smart-hr-termination.js";
import {
  readInProgressSubjectOnPage,
  readStagedWizardSubjectOnPage,
} from "./smart-hr-operation.js";
import type { Eid } from "../../../../rules/identity/ids.js";
import {
  resolveUcpathElement,
  resolveUcpathFindingElement,
  ucpathElementById,
  waitForUcpathElementStates,
} from "./registry-locators.js";

type Observation = Parameters<UcpathStoreDriver["read"]>[0];

async function readPersonOrg(assertCurrent: () => void, page: Page, id: Observation) {
  const elementId = id === UCPATH_PERSON_ORG_DISPLAYED_EID
    ? UCPATH_PERSON_ORG_EID_DISPLAY
    : id === UCPATH_PERSON_ORG_DISPLAYED_NAME
      ? UCPATH_PERSON_ORG_NAME_DISPLAY
      : undefined;
  if (elementId === undefined) throw new Error(`UCPath Person Org cannot read ${id}`);
  const element = ucpathElementById(elementId);
  assertCurrent();
  await waitForUcpathElementStates(assertCurrent, page, element);
  assertCurrent();
  const text = await resolveUcpathElement(page, elementId).textContent();
  if (text === null) throw new Error(`${id} rendered without text`);
  const trimmed = text.trim();
  if (trimmed.length === 0) throw new Error(`${id} rendered empty text`);
  assertCurrent();
  return id === UCPATH_PERSON_ORG_DISPLAYED_EID ? EidSchema.parse(trimmed) : trimmed;
}

async function readDetailName(assertCurrent: () => void, page: Page, id: Observation) {
  assertCurrent();
  const display = resolveUcpathFindingElement(page, UCPATH_SS_SMART_HR_DETAIL_NAME);
  if (await display.count() !== 1 || !await display.isVisible()) {
    throw new Error(`${String(id)} requires exactly one visible detail name`);
  }
  assertCurrent();
  const raw = await display.textContent();
  const name = (raw ?? "").trim();
  if (name.length === 0) {
    throw new Error(
      `${String(id)} rendered no text; a transaction detail page with no name is not a `
      + "subject this read may bind to",
    );
  }
  assertCurrent();
  return name;
}

async function readOathDisplayedEid(assertCurrent: () => void, page: Page): Promise<Eid> {
  assertCurrent();
  const display = page.frameLocator(UCPATH_OATH_RECIPES.frame).locator(UCPATH_OATH_RECIPES.displayedEid);
  if (await display.count() !== 1 || !await display.isVisible()) {
    throw new Error("UCPath Oath Signature requires one displayed employee ID");
  }
  const eid = EidSchema.parse((await display.innerText()).trim());
  assertCurrent();
  return eid;
}

export function subjectReader(assertCurrent: () => void, page: Page, subjects: {
  sct: Pick<UcpathStoreDriver, "readSalaryCostTransferSubject">;
  hire: Pick<UcpathStoreDriver, "readHireSubject">;
  paypath: Pick<UcpathStoreDriver, "readPayPathSubject">;
  sweep: { readonly emplId?: Eid };
}): UcpathStoreDriver["read"] {
  const { hire, paypath } = subjects;
  return async (id) => {
    if (id === SCT_DISPLAYED_NAME) return subjects.sct.readSalaryCostTransferSubject();
    if (id === UCPATH_OATH_DISPLAYED_EID) return readOathDisplayedEid(assertCurrent, page);
    if (id === UCPATH_HIRE_SUBJECT) return hire.readHireSubject();
    if (id === UCPATH_PAYPATH_DISPLAYED_NAME) return paypath.readPayPathSubject();
    if (id === UCPATH_CONTACT_DISPLAYED_NAME) {
      assertCurrent();
      const name = (await page.locator(UCPATH_PENDING_CONTACT_RECIPES.displayedName).textContent())?.trim();
      assertCurrent();
      if (!name) throw new UcpathContactRefusedError("contact-identity-unreadable");
      return name;
    }

    if (id === UCPATH_SMART_HR_IN_PROGRESS_NAME) {
      const sweepSubjectEmplId = subjects.sweep.emplId;
      if (sweepSubjectEmplId === undefined) {
        throw new Error(
          `${String(id)} was read before any sweep staged a page; there is no in-progress grid `
          + "row to name a subject from",
        );
      }
      const result = await readInProgressSubjectOnPage(assertCurrent, page, sweepSubjectEmplId);
      assertCurrent();
      return result;
    }

    if (id === UCPATH_SMART_HR_DISPLAYED_PERSON_NAME) {
      const result = await readStagedWizardSubjectOnPage(assertCurrent, page);
      assertCurrent();
      return result;
    }
    if (id === UCPATH_SS_SMART_HR_DISPLAYED_NAME) return readDetailName(assertCurrent, page, id);
    return readPersonOrg(assertCurrent, page, id);
  };
}
