import { refuseCompensationOperations } from "./compensation-fake.js";
import { unavailableSctOperations } from "./salary-cost-transfer-operation.js";
import { refuseHireOperations } from "./hire-fake.js";
import { refuseOathOperations } from "./oath-fake.js";
import { refusePayPathOperations } from "./paypath-fake.js";
import { EidSchema } from "../../../../rules/identity/ids.js";
import { directIdentifierDisplay } from "../../../../rules/redaction/redaction.js";
import { SearchPersonOrgOutputSchema } from "../../../../models/systems/ucpath/search-person-org.js";
import type { SearchPersonOrgOutput } from "../../../../models/systems/ucpath/search-person-org.js";
import { PageStateProofSchema, UiActionProofSchema } from "../../../../models/ui/driver.js";
import type { UiActionProof } from "../../../../models/ui/driver.js";
import { UcpathJobSummaryReadSchema } from "../../../../models/ui/ucpath-job-summary.js";
import type { UcpathJobSummaryRead } from "../../../../models/ui/ucpath-job-summary.js";
import {
  UCPATH_PERSON_ORG_DETAIL_READY,
  UCPATH_PERSON_ORG_DETAIL_SCREEN,
  UCPATH_PERSON_ORG_DISPLAYED_EID,
  UCPATH_PERSON_ORG_EID_INPUT,
  UCPATH_PERSON_ORG_SEARCH_READY,
  UCPATH_PERSON_ORG_SEARCH_SCREEN,
} from "../../../../models/ui/ucpath-person-org.js";
import type { UcpathPersonOrgScreens } from "../../../../models/ui/ucpath-person-org.js";
import type { UcpathStoreDriver } from "../../../../models/ui/ucpath-driver.js";
import { refuseUnimplementedSmartHrHalf } from "./smart-hr-fake.js";
import { deterministicContactOperations } from "./contact-fake.js";
import type { UcpathContactPagePort, UcpathContactSavePort } from "./contact-operation.js";
import { UCPATH_CONTACT_DISPLAYED_NAME } from "../../../../models/ui/ucpath-emergency-contact.js";

function fixtureQueries(result?: SearchPersonOrgOutput, jobSummary?: UcpathJobSummaryRead):
  Pick<UcpathStoreDriver, "searchPersonMatch" | "readJobSummary" | "searchPersonOrg"> {
  return {
    async searchPersonMatch() { throw new Error("Person Org fixture requires explicit Match results"); },
    async readJobSummary(input) {
      if (jobSummary === undefined) {
        throw new Error(
          "deterministic UCPath driver requires an explicit job summary; a fabricated employment grid "
          + "would make every S21–S24 arm agree with whatever the fixture wanted",
        );
      }
      const parsed = UcpathJobSummaryReadSchema.parse(jobSummary);
      if (parsed.state === "read" && parsed.summary.emplId !== input.emplId) {
        throw new Error(
          `deterministic UCPath job summary is for ${directIdentifierDisplay(parsed.summary.emplId)}, not ${directIdentifierDisplay(input.emplId)}`,
        );
      }
      return parsed;
    },
    async searchPersonOrg(input, retainAssignments) {
      if (result !== undefined) return SearchPersonOrgOutputSchema.parse(result);
      if (retainAssignments) throw new Error("deterministic UCPath driver requires explicit assignment results");
      if (input.kind !== "by-eid") {
        throw new Error("deterministic UCPath driver requires an explicit result for a by-name search");
      }
      const candidate = {
        emplId: input.emplId,
        name: "Deterministic, Person",
        department: "Housing Dining Hospitality",
        jobTitle: "Fixture employee",
        employeeStatus: "active" as const,
        hdh: true,
        hrStatus: "Active", startDate: "", effectiveDate: "", terminationDate: "", terminationReason: "",
      };
      return SearchPersonOrgOutputSchema.parse({
        results: [candidate],
        selection: { status: "resolved", selected: candidate, candidateEids: [input.emplId] },
      });
    },
  };
}

function screenState(screen: UcpathPersonOrgScreens) {
  return screen === UCPATH_PERSON_ORG_SEARCH_SCREEN ? UCPATH_PERSON_ORG_SEARCH_READY : UCPATH_PERSON_ORG_DETAIL_READY;
}

export function createDeterministicUcpathPersonOrgDriver(
  result?: SearchPersonOrgOutput,
  jobSummary?: UcpathJobSummaryRead,
  contactPage?: UcpathContactPagePort,
  contactSave?: UcpathContactSavePort,
): UcpathStoreDriver {
  return {
    ...refuseHireOperations(),
    ...refuseOathOperations(),
    ...refusePayPathOperations(),
    ...refuseCompensationOperations(),
    ...unavailableSctOperations,
    ...deterministicContactOperations(contactPage, contactSave),
    ...refuseUnimplementedSmartHrHalf("the Person Org fixture"),
    system: "ucpath",
    ...fixtureQueries(result, jobSummary),
    ...personOrgNavigation(contactPage),
  };
}

function personOrgNavigation(contactPage?: UcpathContactPagePort): Pick<UcpathStoreDriver, "goto" | "waitFor" | "fill" | "read" | "click"> {
  let screen: UcpathPersonOrgScreens = UCPATH_PERSON_ORG_SEARCH_SCREEN;
  let eid: ReturnType<typeof EidSchema.parse> | undefined;
  return {
    async goto(nextScreen) {
      if (nextScreen !== UCPATH_PERSON_ORG_SEARCH_SCREEN && nextScreen !== UCPATH_PERSON_ORG_DETAIL_SCREEN) {
        throw new Error(`the Person Org fixture has no screen ${String(nextScreen)}`);
      }
      screen = nextScreen;
      const stateId = screenState(nextScreen);
      return PageStateProofSchema.parse({ system: "ucpath", stateId, matched: true });
    },
    async waitFor(stateId) {
      const expected = screenState(screen);
      if (stateId !== expected) throw new Error(`fixture screen ${screen} does not satisfy ${stateId}`);
      return PageStateProofSchema.parse({ system: "ucpath", stateId, matched: true });
    },
    async fill(id, value) {
      if (id !== UCPATH_PERSON_ORG_EID_INPUT) throw new Error(`fixture cannot fill ${id}`);
      eid = EidSchema.parse(value);
      return UiActionProofSchema.parse({ elementId: id, effect: "prepare", performed: true });
    },
    async read(id) {
      if (id === UCPATH_CONTACT_DISPLAYED_NAME) {
        if (contactPage === undefined) throw new Error("UCPath fixture requires explicit contact page observations");
        return (await contactPage.snapshot()).displayedName;
      }
      if (id !== UCPATH_PERSON_ORG_DISPLAYED_EID) throw new Error(`fixture cannot read ${id}`);
      if (screen !== UCPATH_PERSON_ORG_DETAIL_SCREEN) throw new Error("fixture displayed EID requires the detail screen");
      if (!eid) throw new Error("fixture displayed EID requires a prior canonical EID fill");
      return eid;
    },
    async click(id: never): Promise<UiActionProof> {
      throw new Error(`fixture has no registered non-commit click ${String(id)}`);
    },
  };
}
