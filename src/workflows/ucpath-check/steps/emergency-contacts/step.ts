import type { z } from "zod";
import { UcpathReadContactsWithOtherPhones } from "../../../../models/systems/ucpath/read-contacts-with-other-phones.js";
import { SearchPersonOrg } from "../../../../models/systems/ucpath/search-person-org.js";
import { defineCanonicalInput } from "../../../../models/workflow/canonical-input.js";
import {
  UcpathCheckEmergencyContactsInput, UcpathCheckEmergencyContactsResult, UcpathCheckInput, UcpathCheckResult,
  ucpathCheckEmergencyContactsExample, ucpathCheckEmergencyContactsSurface,
} from "../../../../models/workflows/ucpath-check/input.js";
import { assertContactSubject } from "../../../../rules/ucpath/emergency-contact.js";
import type { WorkflowAuthor, WorkflowDefinition } from "../../../../workflow-kit/workflow-definition.js";
import { defineStep, inheritStepProof } from "../../../../workflow-kit/workflow-definition.js";
import { defineWorkflowStep, requireFact } from "../../../../workflow-kit/workflow.js";

const searchId = "find-contact-employee";
const readId = "read-emergency-contacts";

const group = {
  ...defineWorkflowStep({ key: "emergency-contacts", label: "Read emergency contacts" }),
  description: "Find the employee by ID, then read the contacts, relationships, phone numbers and addresses on file.",
  system: "ucpath",
  operatorFields: [
    {
      label: "Employee lookup", visibility: "logs",
      sources: [{ nodeId: searchId, kind: "output", fieldPath: "selection.status" }],
      display: { cases: [
        { value: "resolved", text: "Employee found" },
        { value: "not-found", text: "Person not found" },
        { value: "ambiguous", text: "Multiple matches" },
      ] },
    },
    ...([
      ["Contact name", "name"], ["Relationship", "relationship"], ["Primary phone", "phone"],
      ["Other phone type", "otherPhones.type"], ["Other phone number", "otherPhones.number"],
      ["Other phone extension", "otherPhones.extension"],
      ["Address line 1", "address.fields.address1"], ["Address line 2", "address.fields.address2"],
      ["City", "address.fields.city"], ["State", "address.fields.state"],
      ["Postal code", "address.fields.postalCode"], ["Country", "address.fields.country"],
    ] as const).map(([label, field]) => ({
      label, visibility: "logs" as const,
      sources: [{ nodeId: readId, kind: "output" as const, fieldPath: `contacts.rows.effect.${field}` }],
    })),
  ],
  review: {
    pages: [{
      id: "contact-employee-search",
      title: "Person Organizational Summary",
      mode: "Read only",
      nodeIds: [searchId],
      lines: [{ id: "search", kind: "click", target: "Search", nodeIds: [searchId] }],
      fields: [{
        id: "employee-id", label: "Employee ID", inputField: "emplId", example: ucpathCheckEmergencyContactsExample.emplId,
        source: { origin: "Run input", detail: "The employee ID supplied through the Assistant.", chain: [] },
      }],
    }, {
      id: "emergency-contacts",
      title: "Emergency Contacts",
      mode: "Read only",
      nodeIds: [readId],
      lines: [{
        id: "read-persisted-contacts", kind: "read",
        text: "Reads the complete saved contact list for the resolved employee.", nodeIds: [readId],
      }],
      fields: [],
    }, {
      id: "other-phone-numbers",
      title: "Other Phone Numbers",
      mode: "Read only",
      nodeIds: [readId],
      lines: [{
        id: "read-other-phone-numbers", kind: "read",
        text: "Reads the additional phone numbers for each saved contact.", nodeIds: [readId],
      }],
      fields: [],
    }],
    branchLabels: [],
  },
} as const;

type ContactInput = z.output<typeof UcpathCheckEmergencyContactsInput>;
function contactSubject(emplId: ContactInput["emplId"], { selection }: z.output<typeof SearchPersonOrg.output>) {
  if (selection.status !== "resolved" || selection.selected.emplId !== emplId
    || selection.candidateEids.some(eid => eid !== emplId)) {
    throw new Error("UCPath contact lookup did not resolve the requested employee ID");
  }
  return { emplId, expectedName: selection.selected.name };
}

function contactResult(emplId: ContactInput["emplId"], outputs: Readonly<Record<string, unknown>>): z.output<typeof UcpathCheckEmergencyContactsResult> {
  const search = SearchPersonOrg.output.parse(outputs[searchId]);
  if (search.selection.status === "not-found") return { state: "not-found" };
  if (search.selection.status === "ambiguous") return { state: "multiple-matches" };
  const { contacts: set } = UcpathReadContactsWithOtherPhones.output.parse(outputs[readId]);
  assertContactSubject({ pageStateId: set.pageStateId, displayedEid: set.emplId, displayedName: set.displayedName },
    contactSubject(emplId, search));
  const contacts = set.rows.filter(row => row.kind === "contact").map(({ effect }) => ({
    name: effect.name, relationship: effect.relationship,
    phone: effect.phone === null ? null : { type: "Primary" as const, number: effect.phone },
    otherPhones: effect.otherPhones, address: effect.address,
  }));
  return contacts.length === 0 ? { state: "no-contacts" } : { state: "contacts-on-file", contacts };
}

function build<Input extends typeof UcpathCheckInput | typeof UcpathCheckEmergencyContactsInput>(author: WorkflowAuthor<Input>) {
  const search = author.task({
    id: searchId, step: group, contract: SearchPersonOrg, label: "Find employee by ID", replay: "always-rerun",
    when: { kind: "equals", of: { from: "input", path: "checkKind" }, value: "emergency-contacts" },
  }, [], ({ input }) => ({ kind: "by-eid" as const, emplId: input.emplId }));
  const read = author.task({
    id: readId, step: group, contract: UcpathReadContactsWithOtherPhones, replay: "always-rerun",
    when: { kind: "is-present", of: { from: "node", nodeId: searchId, path: "selection.selected" } },
  }, [search], ({ input, outputs }) => contactSubject(input.emplId, requireFact(outputs[searchId], searchId, "selection")));
  return { steps: [[group, [search, read]]] as const, search, read, result: contactResult };
}

export const ucpathCheckEmergencyContacts = defineStep({
  group, build,
  proof: {
    id: "ucpath-check-emergency-contacts", order: 42,
    build: (parent: WorkflowDefinition<typeof UcpathCheckInput, typeof UcpathCheckResult>) => ({
      ...inheritStepProof(parent), code: "uce", label: group.label, summary: group.description,
      input: UcpathCheckEmergencyContactsInput,
      canonicalInput: defineCanonicalInput(UcpathCheckEmergencyContactsInput, UcpathCheckEmergencyContactsInput, [ucpathCheckEmergencyContactsExample]),
      surfaces: { inputRun: ucpathCheckEmergencyContactsSurface },
      scenarios: ["ucpath-check/emergency-contacts"] as const,
      steps(author: WorkflowAuthor<typeof UcpathCheckEmergencyContactsInput>) {
        const { steps, search, read, result } = build(author);
        return { steps, result: author.result(UcpathCheckEmergencyContactsResult, [search, read], ({ input, outputs }) =>
          result(input.emplId, outputs)) };
      },
    }),
  },
});
