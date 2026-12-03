import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { CellCoercionError } from "../../../src/models/fields/cell-coercion.js";
import {
  CANONICAL_FIELD_IDS,
  canonicalField,
  type CanonicalFieldId,
} from "../../../src/models/fields/registry.js";
import { normalizeHeader } from "../../../src/models/fields/header.js";
import { IntakeTargetFieldIdSchema, WorkflowIdSchema } from "../../../src/rules/identity/ids.js";

type FieldCases = readonly [
  label: string,
  aliases: readonly string[],
  accepted: readonly [raw: string, value: string],
  refused: readonly [raw: string, reason: string],
];

const blank = [" \t ", "is blank"] as const;
const notAName = [".", "is not a person name"] as const;
const notAPhone = ["n/a", "contains no digits"] as const;
const invalidDate = [
  "02/30/2026", "is not a calendar date (expected M/D/YY, M-D-YY, MM/DD/YYYY or YYYY-MM-DD)",
] as const;

const cases = {
  eid: [
    "employee id (eid)",
    ["ucpath id", "employee id", "empl id", "employee id#", "eid", "ucpath employee id", "empl id#"],
    [" 10-456-712 ", "10456712"], ["10-4567", "is not a UCPath EID (must be 10xxxxxx, 8 digits)"],
  ],
  ppsEid: [
    "pps id", ["pps id", "pps eid", "pps employee id"],
    [" 00123456 ", "00123456"], ["00-123456", "is not a numeric PPS ID"],
  ],
  pid: ["ucsd pid", ["pid", "ucsd pid", "student pid"], [" A00000000 ", "A00000000"], blank],
  ssn: [
    "social security number", ["ssn", "social security number", "national id", "nid"],
    [" 902-48-1357 ", "902481357"], ["902-48-135", "is not a nine-digit SSN"],
  ],
  dob: ["date of birth", ["dob", "date of birth", "birth date", "birthdate"], ["1/4/98", "1998-01-04"], invalidDate],
  fullName: [
    "full name",
    [
      "name", "legal name", "employee name", "employee name current", "student name", "full name", "printed name", "contact name",
    ],
    [" SAMPLEWORKER,   CASEFIXTURE R. ", "Sampleworker, Casefixture R"], notAName,
  ],
  firstName: ["first name", ["first name", "first", "given name"], [" CASEFIXTURE ", "Casefixture"], notAName],
  lastName: [
    "last name", ["last name", "last", "surname", "family name"], [" SAMPLEWORKER ", "Sampleworker"], notAName,
  ],
  middleName: ["middle name", ["middle name", "middle"], [" RAE ", "Rae"], notAName],
  middleInitial: ["middle initial", ["middle initial", "mi"], [" r. ", "R"], ["RA", "is not a single letter"]],
  livedName: [
    "lived name", ["lived name", "preferred name", "chosen name"], [" CASEFIXTURE ", "Casefixture"], notAName,
  ],
  suffix: ["name suffix", ["suffix", "name suffix"], [" III ", "III"], blank],
  email: ["email", ["email", "email address", "e-mail"], [" STAFF@EXAMPLE.ORG ", "staff@example.org"], blank],
  workEmail: [
    "work email", ["work email", "business email", "campus email"],
    [" WORK@EXAMPLE.ORG ", "work@example.org"], blank,
  ],
  personalEmail: [
    "personal email", ["personal email", "home email"], [" HOME@EXAMPLE.ORG ", "home@example.org"], blank,
  ],
  cellPhone: [
    "cell phone", ["cell phone", "mobile", "mobile phone", "cell"], ["(202) 555-0142", "2025550142"], notAPhone,
  ],
  homePhone: ["home phone", ["home phone", "home telephone"], ["202-555-0143", "2025550143"], notAPhone],
  workPhone: [
    "work phone", ["work phone", "business phone", "office phone"], ["+1 202 555 0144", "12025550144"], notAPhone,
  ],
  address1: [
    "street address", ["street", "address", "address 1", "address line 1", "street address"],
    [" 100  Example St ", "100 Example St"], blank,
  ],
  address2: ["address line 2", ["address 2", "address line 2", "apt", "unit"], [" Apt  4B ", "Apt 4B"], blank],
  city: ["city", ["city", "town"], [" La   Jolla ", "La Jolla"], blank],
  state: [
    "state", ["state", "state/province", "st"], [" california ", "CA"], ["Cal", "is not a US state code or state name"],
  ],
  postalCode: [
    "postal code", ["zip", "zip code", "postal", "postal code", "zipcode"],
    [" 92093 - 0021 ", "92093-0021"], ["9209", "is not a US ZIP (XXXXX or XXXXX-XXXX)"],
  ],
  country: ["country", ["country"], [" United   States ", "United States"], blank],
  relationship: ["relationship", ["relationship", "relation", "contact relationship"], [" Parent ", "Parent"], blank],
  deptId: [
    "department id", ["dept id", "department id", "deptid", "department number", "dept"],
    [" 012345 ", "012345"], blank,
  ],
  department: [
    "department", ["department", "department name", "dept name", "department description"],
    [" Sample  Department ", "Sample Department"], blank,
  ],
  departmentCode: ["department code", ["department code", "dept code"], [" EXAMPLE ", "EXAMPLE"], blank],
  jobTitle: ["job title", ["job title", "title", "position title"], [" Dining   Assistant ", "Dining Assistant"], blank],
  jobCode: ["job code", ["job code", "jobcode"], [" 004920 ", "004920"], blank],
  jobDescription: [
    "job description", ["job description", "job desc"], [" FOOD  SVC WORKER ", "FOOD SVC WORKER"], blank,
  ],
  positionNumber: ["position number", ["position number", "position #", "position"], [" 40123456 ", "40123456"], blank],
  appointment: ["appointment", ["appointment", "appointment type"], [" Casual/Restricted ", "Casual/Restricted"], blank],
  recruitmentNumber: [
    "recruitment number", ["recruitment number", "recruitment #", "requisition"], [" JR123456 ", "JR123456"], blank,
  ],
  workLocation: ["work location", ["work location", "location"], [" Sample   Campus ", "Sample Campus"], blank],
  supervisor: [
    "supervisor", ["supervisor", "manager", "reports to"],
    [" CASEFIXTURE SAMPLEWORKER ", "Casefixture Sampleworker"], notAName,
  ],
  viceChancellor: ["vice chancellor", ["vice chancellor", "vc"], [" Student  Affairs ", "Student Affairs"], blank],
  viceChancellorCode: ["vice chancellor code", ["vice chancellor code", "vc code"], [" VCSA ", "VCSA"], blank],
  employeeStatus: ["employee status", ["employee status", "hr status", "status"], [" Active ", "Active"], blank],
  effectiveDate: [
    "effective date", ["effective date", "eff date", "effective"], ["7/1/26", "2026-07-01"], invalidDate,
  ],
  hireDate: [
    "hire date", ["hire date", "first day of service", "start date", "employment date"],
    ["7-1-2026", "2026-07-01"], invalidDate,
  ],
  separationDate: [
    "separation date", ["separation date", "sep date", "termination date"], ["08/15/2026", "2026-08-15"], invalidDate,
  ],
  lastDayWorked: [
    "last day worked", ["last day worked", "ldw", "last day"], [" 2026-08-14 ", "2026-08-14"], invalidDate,
  ],
  signatureDate: [
    "signature date", ["signature date", "date signed", "oath date", "signed"], ["7/21/26", "2026-07-21"], invalidDate,
  ],
  kualiDocId: [
    "kuali document number", ["kuali doc", "kuali document", "doc id", "document number", "form #"],
    [" 4489 ", "4489"], blank,
  ],
  terminationType: [
    "termination type", ["termination type", "separation reason", "reason"],
    [" Accepted Another  Job ", "Accepted Another Job"], blank,
  ],
  transactionNumber: [
    "transaction number", ["transaction number", "txn #", "transaction #"], [" 01234567 ", "01234567"], blank,
  ],
  i9ProfileId: [
    "i-9 profile id",
    [
      "i-9 profile id", "tracker profile id", "i9 profile", "i-9 profile", "i9 profile number", "i-9 profile number", "i9 id",
    ],
    [" 900001 ", "900001"], blank,
  ],
  transactionApprovalStatus: [
    "transaction approval status", ["transaction approval status", "approval status"], [" Pending ", "Pending"], blank,
  ],
} satisfies Record<CanonicalFieldId, FieldCases>;

const workflow = WorkflowIdSchema.parse("registry-test");
const targetFieldId = IntakeTargetFieldIdSchema.parse("importedValue");

describe("canonical field registry matching and coercion", () => {
  for (const id of CANONICAL_FIELD_IDS) {
    const [label, aliases, [raw, value], [refused, reason]] = cases[id];

    it(`${id} exposes the expected normalized label and aliases`, () => {
      const field = canonicalField(id);
      assert.ok(field);
      assert.equal(field.id, id);
      assert.equal(normalizeHeader(field.label), label);
      assert.deepEqual(field.aliases.map(normalizeHeader).sort(), [...aliases].sort());
    });

    it(`${id} coerces valid text and reports a located refusal`, () => {
      const field = canonicalField(id);
      const location = {
        workflow,
        readAt: "2026-08-06T00:00:00.000Z",
        sourceRow: 12,
        header: label,
        targetFieldId,
      };

      assert.equal(field.coerce(raw, location), value);
      assert.throws(() => field.coerce(refused, location), (error) => {
        assert.ok(error instanceof CellCoercionError);
        assert.equal(error.canonicalFieldId, id);
        assert.deepEqual(error.location, location);
        assert.equal(error.raw, refused);
        assert.equal(error.reason, reason);
        return true;
      });
    });
  }
});
