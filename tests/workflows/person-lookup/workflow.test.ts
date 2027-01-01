import { personLookupWorkflowPresentation } from "../../support/fixtures/person-lookup-workflow-presentation.js";
import { InputRunSurfaceSchema } from "../../../src/models/workflow/ingress.js";
import assert from "node:assert/strict";
import { describe, expect, it } from "vitest";
import { WORKFLOW_MODULES } from "../../../src/backend/app/registries/workflow-registry.js";
import { personLookupDescriptor, personLookupModule, separationsIdentityCheckDescriptor, separationsKronosTimecardDescriptor, separationsUcpathTerminationDescriptor } from "../../support/helpers/registered-workflows.js";

describe("workflow definition public equivalence characterization", () => {
  it("declares the exact Queue outcome table for Search and Match", () => {
    assert.deepEqual(personLookupDescriptor.outcomeProjection, {
      fieldPath: "activeStatus.state",
      cases: [
        { value: "active", label: "Active", tone: "success" },
        { value: "inactive", label: "Inactive", tone: "neutral" },
        { value: "crm-only", label: "CRM only", tone: "warning" },
        { value: "multiple-matches", label: "Multiple matches", tone: "warning" },
        { value: "not-found", label: "Not found", tone: "neutral" },
        { value: "undetermined", label: "Undetermined", tone: "warning" },
        { value: "found", label: "Found", tone: "success" },
        { value: "not-found-in-ucpath", label: "Not found in UCPath", tone: "neutral" },
      ],
    });
  });
  it("declares retained check states and status notes without exposing internal matching codes", () => {
    const fields = personLookupDescriptor.timeline.flatMap(group => group.operatorFields ?? []);
    for (const [label, nodeId, fieldPath] of [
      ["CRM", "crm-identity", "crmState"],
      ["UCPath", "active-status", "details.ucpath"],
      ["CRM", "active-status", "details.crm"],
      ["Status note", "active-status", "reason"],
    ]) assert.ok(fields.some(field => field.label === label && field.sources.some(source =>
      source.nodeId === nodeId && source.kind === "output" && source.fieldPath === fieldPath)), `${nodeId}.${fieldPath}`);
    assert.ok(!fields.some(field => field.label === "How found" || field.sources.some(source => source.fieldPath === "method")));
  });
  it("carries the complete typed input declaration through a JSON surface round trip", () => {
    const surface = personLookupDescriptor.surfaces.inputRun;
    assert.ok(surface?.typedInput);
    assert.deepEqual(InputRunSurfaceSchema.parse(JSON.parse(JSON.stringify(surface))), surface);
    assert.deepEqual(surface.typedInput.modes.map(mode => mode.value), ["search", "match"]);
    assert.deepEqual(surface.typedInput.controls.map(control => [control.field, control.placement, control.modes, control.requires]), [
      ["crmCheck", "input", ["search", "match"], []],
      ["keepNonHdh", "hidden", ["search"], []],
      ["includeCrmDates", "step", ["search"], ["crmCheck"]],
    ]);
  });
  it("keeps person lookup's public descriptor, module stores, normalized timeline, and registry value", () => {
    const intake = personLookupModule.intake;
    if (intake === undefined) throw new Error("person-lookup registers no intake projection");

    expect({
      descriptor: {
        id: String(personLookupDescriptor.id),
        version: personLookupDescriptor.version,
        code: personLookupDescriptor.code,
        label: personLookupDescriptor.label,
        summary: personLookupDescriptor.summary,
        icon: personLookupDescriptor.icon,
        category: personLookupDescriptor.category,
        surface: personLookupDescriptor.surface,
        enqueue: personLookupDescriptor.enqueue,
        actions: personLookupDescriptor.actions,
        capabilities: personLookupDescriptor.capabilities,
        verdicts: personLookupDescriptor.verdicts,
        surfaces: personLookupDescriptor.surfaces,
        details: personLookupDescriptor.details,
        subjectProjection: personLookupDescriptor.subjectProjection,
        subtitleProjection: personLookupDescriptor.subtitleProjection,
        timelineDeclared: personLookupDescriptor.timelineDeclared,
        timeline: personLookupDescriptor.timeline.map((group) => ({
          key: group.key,
          label: group.label,
          nodes: group.nodes.map((node) => ({ id: String(node.id), label: node.label })),
        })),
        stepOmissions: personLookupDescriptor.stepOmissions.map(({ step, form, produces, skips }) => ({
          step,
          form,
          produces: Object.keys(produces),
          ...(skips === undefined ? {} : { skips }),
        })),
      },
      module: {
        role: personLookupModule.role,
        stores: personLookupModule.stores.map((store) => ({ kind: store.kind, namespace: store.namespace })),
        intakeTargets: intake.targets.map((target) => ({
          targetFieldId: target.targetFieldId,
          canonicalFieldId: target.canonicalFieldId,
          label: target.label,
          required: target.required,
        })),
      },
      registryIndex: WORKFLOW_MODULES.indexOf(personLookupModule),
    }).toEqual({
  "descriptor": {
    "id": "person-lookup",
    "version": 4,
    "code": "pl",
    "label": "Person Lookup",
    "summary": "Searches or matches one person in UCPath, cross-checks CRM, and reads employment status and selected CRM dates.",
    "icon": "Search",
    "category": "search",
    "subjectProjection": undefined,
    "subtitleProjection": { "fieldPath": "activeStatus.details.eid", "display": "eid" },
    "surface": {
      "shape": "single"
    },
    "enqueue": "reject-active",
    "actions": {
      "enabled": [
        "retry",
        "restart",
        "cancel",
        "bump",
        "rename",
        "delete"
      ]
    },
    "capabilities": {
      "review": false,
      "editData": {
        "fields": [
          {
            "nodeId": "crm-dates",
            "fieldPath": "employmentDate",
            "label": "Employment date"
          },
          {
            "nodeId": "crm-dates",
            "fieldPath": "oathDate",
            "label": "Oath date"
          }
        ]
      }
    },
    "verdicts": [
      {
        "key": "not-found",
        "label": "Not found",
        "tone": "warning"
      },
      {
        "key": "inactive",
        "label": "Inactive",
        "tone": "warning",
        "tag": true
      },
      {
        "key": "multiple-matches",
        "label": "Multiple matches",
        "tone": "warning"
      }
    ],
    "surfaces": {
      "inputRun": {
        "typedInput": {
    modeField: "mode", modeLabel: "Lookup mode", initialMode: "search", description: "Each entry starts one run.",
    modes: [
      { value: "search", label: "Search", inputLabel: "Employee IDs or names", placeholder: "10000001; Lee, Jordan",
        defaults: [{ field: "crmCheck", value: { kind: "boolean", value: true } }, { field: "keepNonHdh", value: { kind: "boolean", value: false } }, { field: "includeCrmDates", value: { kind: "boolean", value: true } }],
        parser: { kind: "entries", spec: { split: { kind: "delimited", delimiters: [";", "\n"] }, rules: [{ when: { kind: "pattern", pattern: "eid" }, emit: "emplId" }, { when: { kind: "otherwise" }, emit: "name" }] } },
        display: { kind: "first-present", fields: ["emplId", "name"] }, identityFields: ["emplId", "name"],
      },
      { value: "match", label: "Match", inputLabel: "Name, DOB and SSN", placeholder: "Lee, Jordan, 01/01/2000, x",
        defaults: [{ field: "crmCheck", value: { kind: "boolean", value: false } }, { field: "includeCrmDates", value: { kind: "boolean", value: false } }],
        parser: { kind: "name-tuple", delimiter: ";", familyName: "lastName", givenName: "firstName", identifiers: [{ field: "dob", canonicalField: "text" }, { field: "ssn", canonicalField: "ssn" }], missing: "x", missingIdentifiersCode: "PERSON_LOOKUP_MATCH_INPUT_MISSING_IDENTIFIERS", shapeRefusal: "Use Last, First, DOB, SSN; separate people with semicolons.", missingRefusal: "Match needs DOB or SSN; both cannot be x." },
        display: { kind: "tuple", fields: ["lastName", "firstName", "dob", "ssn"], separator: ", ", missing: "x", masked: ["ssn"] }, identityFields: ["lastName", "firstName", "dob", "ssn"],
      },
    ],
    controls: [
      { field: "crmCheck", label: "CRM check", placement: "input", modes: ["search", "match"], requires: [] },
      { field: "keepNonHdh", label: "Keep non-HDH candidates", placement: "hidden", modes: ["search"], requires: [] },
      { field: "includeCrmDates", label: "Read CRM dates", placement: "step", modes: ["search"], requires: ["crmCheck"] },
    ],
  },
        "placeholder": "e.g. 10873698; Sampleworker, Casefixture",
        "parser": {
          "split": {
            "kind": "delimited",
            "delimiters": [
              ";",
              "\n"
            ]
          },
          "rules": [
            {
              "when": {
                "kind": "pattern",
                "pattern": "eid"
              },
              "emit": "emplId"
            },
            {
              "when": {
                "kind": "otherwise"
              },
              "emit": "name"
            }
          ],
          "constants": [
            {
              "field": "mode",
              "value": {
                "kind": "text",
                "text": "search"
              }
            },
            {
              "field": "crmCheck",
              "value": {
                "kind": "boolean",
                "value": true
              }
            },
            {
              "field": "keepNonHdh",
              "value": {
                "kind": "boolean",
                "value": false
              }
            },
            {
              "field": "includeCrmDates",
              "value": {
                "kind": "boolean",
                "value": true
              }
            }
          ]
        },
        "examples": [
          {
            "key": "one-eid",
            "label": "One employee ID",
            "text": "10000001",
            "note": "Search one employee ID"
          }
        ],
        "supportsDryRun": false
      }
    },
    "details": [
      {
        "key": "active-state",
        "label": "Outcome",
        "source": {
          "kind": "result",
          "fieldPath": "activeStatus.state"
        },
        "display": "badge"
      },
      {
        "key": "detail-eid",
        "label": "EID",
        "source": {
          "kind": "result",
          "fieldPath": "activeStatus.details.eid"
        },
        "display": "eid",
        "queue": {
          "order": 1,
          "from": [
            { "nodeId": "active-status", "fieldPath": "details.eid", "provenWhen": { "fieldPath": "ucpathSelection", "equals": "resolved" } },
            { "nodeId": "search-identity", "fieldPath": "selected.emplId" },
            { "nodeId": "matching", "fieldPath": "confirmed", "only": "emplId" }
          ]
        }
      },
      { key: "hr-status", label: "HR status", source: { kind: "result", fieldPath: "activeStatus.details.hrStatus" }, display: "text",
        queue: { order: 2, from: [{ nodeId: "active-status", fieldPath: "details.hrStatus" }, { nodeId: "search-identity", fieldPath: "selected.hrStatus" }], groupable: true,
          words: { Active: "Active", Inactive: "Inactive", "On Leave": "On leave", "On leave": "On leave", "Leave of Absence": "On leave" } } },
      { key: "department", label: "Department", source: { kind: "result", fieldPath: "activeStatus.details.department" }, display: "text",
        queue: { order: 3, from: [{ nodeId: "active-status", fieldPath: "details.department" }, { nodeId: "search-identity", fieldPath: "selected.department" }], groupable: true } }
    ],
    "timelineDeclared": true,
    ...personLookupWorkflowPresentation
  },
  "module": {
    "role": {
      "kind": "composition"
    },
    "stores": [
      {
        "kind": "browser",
        "namespace": "ucpath"
      },
      {
        "kind": "browser",
        "namespace": "crm"
      },
      {
        "kind": "headless",
        "namespace": "workbooks"
      },
      {
        "kind": "headless",
        "namespace": "workflow:person-lookup"
      }
    ],
    "intakeTargets": [
      {
        "targetFieldId": "emplId",
        "canonicalFieldId": "eid",
        "label": "Employee ID (EID)",
        "required": false
      },
      {
        "targetFieldId": "name",
        "canonicalFieldId": "fullName",
        "label": "Full Name",
        "required": false
      }
    ]
  },
  "registryIndex": 0
});
  });
});

const EID = "10833507";

describe("workflow durable match-key identity", () => {
  it("preserves the byte-exact natural keys that predate identifier redaction", () => {
    const personByEid = personLookupDescriptor.input.parse({ emplId: EID });
    const personByName = personLookupDescriptor.input.parse({ name: "Exampleperson, Identity Middle" });
    const identityCheck = separationsIdentityCheckDescriptor.input.parse({
      documentNumber: "4510",
      employeeName: "Exampleperson, Identity Middle",
      emplId: EID,
      emplIdSource: "document-eid",
      documentEid: { state: "present", value: EID },
    });
    const timecard = separationsKronosTimecardDescriptor.input.parse({
      emplId: EID,
      expectedName: "Exampleperson, Identity Middle",
      rangeStart: "06/01/2026",
      rangeEnd: "08/12/2026",
    });
    const termination = separationsUcpathTerminationDescriptor.input.parse({
      documentNumber: "4510",
      employeeName: "Exampleperson, Identity Middle",
      emplId: EID,
      emplIdSource: "document-eid",
      documentEid: { state: "present", value: EID },
      terminationType: { state: "present", value: "No Reason Given" },
      observedTerminationTypeOptions: ["- - -", "No Reason Given"],
      emplRecord: "0",
      effectiveDate: "06/11/2026",
      lastDateWorked: "06/10/2026",
      initiatorComments: "Separation filed from Kuali RRSS document 4510.",
    });

    assert.deepEqual([
      personLookupDescriptor.identity.matchKey(personByEid),
      personLookupDescriptor.identity.matchKey(personByName),
      separationsIdentityCheckDescriptor.identity.matchKey(identityCheck),
      separationsKronosTimecardDescriptor.identity.matchKey(timecard),
      separationsUcpathTerminationDescriptor.identity.matchKey(termination),
    ], [
      `eid:${EID}`,
      "name:exampleperson, identity middle",
      `separations-identity:4510:${EID}`,
      `kronos-timecard:${EID}:06/01/2026:08/12/2026`,
      `separations-ucpath-termination:${EID}:06/11/2026`,
    ]);
  });
});
