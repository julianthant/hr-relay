import { deriveStableUuid } from "../../src/rules/identity/identifiers.js";
import { canonicalJsonStringify } from "../../src/rules/validation/canonical-json.js";
import { sha256Hex } from "../../src/rules/validation/sha256.js";
import { demoPeople, demoPersonName } from "./everyday-runs.js";

type SamplePerson = readonly [name: string, eid: string, email: string];
type SampleBook = Readonly<{ name: string; column: string; states: readonly string[]; tags: readonly string[]; pinned: boolean; ageHours: number; people: readonly SamplePerson[] }>;

export const demoId = (...parts: string[]) => deriveStableUuid("relay-docs-demo", parts.join("/"));
export const sampleSheetId = "roster";
export const sampleRowId = (index: number) => `row-${String(index + 1)}`;
export const rehireEmail = (email: string) => email.replace("@", ".rehire@");

export function namedPerson(name: string | undefined): SamplePerson {
  const person = demoPeople.find(candidate => candidate[0] === name);
  if (person === undefined) throw new Error(`sample-person-missing: ${String(name)}`);
  return person;
}

const rehires = ["waiting", "paused"].map((state): SamplePerson => {
  const [name, eid, email] = namedPerson(demoPersonName(state));
  return [name, eid, rehireEmail(email)];
});

export const rosterBook: SampleBook = { name: "Sample Work Study Roster.xlsx", column: "Award status",
  states: ["Verified", "Pending review", "Verified", "Not awarded"], tags: ["Work Study", "Fall 2026"], pinned: true, ageHours: 2, people: demoPeople };
const trackerBook: SampleBook = { name: "Sample Onboarding Tracker.xlsx", column: "Next step",
  states: ["Review complete", "Review hiring plan", "Verify I-9", "Send offer"], tags: ["Onboarding"], pinned: true, ageHours: 2_210, people: [...demoPeople, ...rehires] };
export const lookupBook: SampleBook = { name: "Sample Person Lookup Results.xlsx", column: "HR status",
  states: ["Active"], tags: [], pinned: false, ageHours: 5, people: [] };
export const sampleBooks: readonly SampleBook[] = [
  rosterBook, trackerBook, lookupBook,
  { name: "Sample Separations Log.xlsx", column: "Separation status", states: ["Filed", "Waiting on timecard", "Filed", "Needs review"],
    tags: ["Separations"], pinned: false, ageHours: 74, people: demoPeople },
  { name: "Sample Emergency Contacts.xlsx", column: "Form status", states: ["Updated", "Scan to review", "Updated", "Missing phone"],
    tags: ["Emergency Contact"], pinned: false, ageHours: 196, people: demoPeople },
  { name: "Sample Hiring Plan.xlsx", column: "Plan status", states: ["Approved", "Draft", "Approved", "Waiting on budget"],
    tags: ["Onboarding", "Fall 2026"], pinned: false, ageHours: 410, people: demoPeople },
  { name: "Sample Timekeeper Contacts.xlsx", column: "Timecard group", states: ["Group A", "Group B"], tags: [], pinned: false, ageHours: 1_130, people: demoPeople },
];

export const bookState = ({ states }: SampleBook, index: number) => states[index % states.length];

export function bookContent(book: SampleBook, origin: Readonly<Record<string, unknown>>) {
  const values = [["Name", "EID", "Email", book.column], ...book.people.map((person, index) => [...person, bookState(book, index)])];
  return { values, libraryId: demoId(book.name, sha256Hex(canonicalJsonStringify({ values, tags: book.tags, pinned: book.pinned, origin }))) };
}

export function trackerRow(email: string) {
  const { values, libraryId } = bookContent(trackerBook, { kind: "local" });
  const index = values.findIndex(cells => cells[2] === email);
  if (index < 0) throw new Error(`sample-tracker-row-missing: ${email}`);
  return { workbookId: libraryId, workbookVersion: 1, referenceDigest: sha256Hex(canonicalJsonStringify(values)),
    sheetId: sampleSheetId, rowId: sampleRowId(index) };
}
