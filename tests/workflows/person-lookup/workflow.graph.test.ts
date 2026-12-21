import { describe, expect, it } from "vitest";
import { workflowPlanning, workflowProjections } from "../../../src/workflow-kit/workflow.js";
import { personLookupReferenceStages } from "../../support/fixtures/person-lookup-workflow-presentation.js";
import { personLookupDescriptor } from "../../support/helpers/registered-workflows.js";

describe("workflow definition public equivalence characterization", () => {
  it("keeps person lookup's input-subject, node graph, and derived projections", () => {
    const projections = workflowProjections(personLookupDescriptor);

    expect({
      inputSubjects: [
        workflowPlanning(personLookupDescriptor).inputSubject({ mode: "search", crmCheck: true, name: "Sampleworker, Casefixture", keepNonHdh: false, includeCrmDates: false }),
        workflowPlanning(personLookupDescriptor).inputSubject({ mode: "search", crmCheck: true, emplId: "10873698", keepNonHdh: false, includeCrmDates: false }),
      ],
      graph: personLookupDescriptor.nodes.map((node) => {
        const when = "when" in node ? node.when : undefined;
        return {
          id: String(node.id),
          kind: node.kind,
          dependsOn: node.dependsOn.map(String),
          ...(when === undefined ? {} : { when }),
          ...(node.kind === "transaction" ? { dryRun: node.dryRun } : {}),
        };
      }),
      steps: projections.steps.map(({ key, nodeId, label, kind, taskId, conditional }) => ({
        key,
        nodeId: String(nodeId),
        label,
        kind,
        ...(taskId === undefined ? {} : { taskId: String(taskId) }),
        conditional,
      })),
      gates: projections.gates,
      systems: projections.systems,
      requires: projections.requires,
      contracts: projections.contracts.map((contract) => String(contract.id)),
      dryRun: projections.dryRun,
    }).toEqual({
      "inputSubjects": [
        "name",
        "eid"
      ],
      "graph": [
        ...personLookupReferenceStages[0].graph,
        {
          "id": "searching",
          "kind": "task",
          "dependsOn": [],
          "when": {
            "kind": "equals",
            "of": {
              "from": "input",
              "path": "mode"
            },
            "value": "search"
          }
        },
        {
          "id": "matching",
          "kind": "task",
          "dependsOn": [
            "searching"
          ],
          "when": {
            "kind": "equals",
            "of": {
              "from": "input",
              "path": "mode"
            },
            "value": "match"
          }
        },
        ...personLookupReferenceStages[1].graph,
        {
          "id": "search-identity",
          "kind": "task",
          "dependsOn": [
            "searching",
            "matching"
          ]
        },
        ...personLookupReferenceStages[2].graph,
        {
          "id": "cross-verify",
          "kind": "task",
          "dependsOn": [
            "search-identity",
            "searching",
            "matching"
          ],
          "when": {
            "kind": "is-true",
            "of": {
              "from": "node",
              "nodeId": "search-identity",
              "path": "shouldCheckCrm"
            }
          }
        },
        {
          "id": "crm-identity",
          "kind": "task",
          "dependsOn": [
            "search-identity",
            "cross-verify",
            "searching",
            "matching"
          ],
          "when": {
            "kind": "is-true",
            "of": {
              "from": "node",
              "nodeId": "search-identity",
              "path": "shouldCheckCrm"
            }
          }
        },
        ...personLookupReferenceStages[3].graph,
        {
          "id": "crm-selected-record",
          "kind": "task",
          "dependsOn": [
            "crm-identity"
          ],
          "when": {
            "kind": "is-present",
            "of": {
              "from": "node",
              "nodeId": "crm-identity",
              "path": "crmRecord"
            }
          }
        },
        {
          "id": "crm-results",
          "kind": "task",
          "dependsOn": [
            "search-identity",
            "crm-identity",
            "searching",
            "matching"
          ],
          "when": {
            "kind": "is-present",
            "of": {
              "from": "node",
              "nodeId": "crm-identity",
              "path": "unselectedCrmRecords"
            }
          }
        },
        {
          "id": "verify-crm-recovery",
          "kind": "task",
          "dependsOn": [
            "crm-identity",
            "crm-selected-record",
            "crm-results"
          ],
          "when": {
            "kind": "is-present",
            "of": {
              "from": "node",
              "nodeId": "crm-identity",
              "path": "recoveryEid"
            }
          }
        },
        {
          "id": "crm-only-recovery",
          "kind": "task",
          "dependsOn": ["crm-identity", "verify-crm-recovery"],
          "when": {
            "kind": "is-present",
            "of": { "from": "node", "nodeId": "verify-crm-recovery", "path": "verified" }
          }
        },
        {
          "id": "active-status",
          "kind": "task",
          "dependsOn": [
            "search-identity",
            "crm-identity",
            "crm-only-recovery",
            "crm-selected-record",
            "crm-results"
          ],
          "when": {
            "kind": "equals",
            "of": {
              "from": "input",
              "path": "mode"
            },
            "value": "search"
          }
        },
        ...personLookupReferenceStages[4].graph,
        {
          "id": "crm-dates",
          "kind": "task",
          "dependsOn": [
            "active-status"
          ],
          "when": {
            "kind": "is-present",
            "of": {
              "from": "node",
              "nodeId": "active-status",
              "path": "datesEid"
            }
          }
        }
      ],
      "steps": [
        ...personLookupReferenceStages[0].steps,
        {
          "key": "searching",
          "nodeId": "searching",
          "label": "Search for person",
          "kind": "task",
          "taskId": "ucpath/search-person-org",
          "conditional": true
        },
        {
          "key": "matching",
          "nodeId": "matching",
          "label": "Match person",
          "kind": "task",
          "taskId": "ucpath/search-person-match",
          "conditional": true
        },
        ...personLookupReferenceStages[1].steps,
        {
          "key": "search-identity",
          "nodeId": "search-identity",
          "label": "Resolve UCPath identity",
          "kind": "task",
          "taskId": "workflow:person-lookup/read-resolved-identity",
          "conditional": false
        },
        ...personLookupReferenceStages[2].steps,
        {
          "key": "cross-verify",
          "nodeId": "cross-verify",
          "label": "Cross-check identity",
          "kind": "task",
          "taskId": "crm/search-onboarding-records",
          "conditional": true
        },
        {
          "key": "crm-identity",
          "nodeId": "crm-identity",
          "label": "Resolve cross-checked identity",
          "kind": "task",
          "taskId": "workflow:person-lookup/read-resolved-identity",
          "conditional": true
        },
        ...personLookupReferenceStages[3].steps,
        {
          "key": "crm-selected-record",
          "nodeId": "crm-selected-record",
          "label": "Verify selected CRM record",
          "kind": "task",
          "taskId": "crm/verify-onboarding-record",
          "conditional": true
        },
        {
          "key": "crm-results",
          "nodeId": "crm-results",
          "label": "Read unresolved CRM results",
          "kind": "task",
          "taskId": "crm/read-onboarding-results",
          "conditional": true
        },
        {
          "key": "verify-crm-recovery",
          "nodeId": "verify-crm-recovery",
          "label": "Verify CRM recovery eligibility",
          "kind": "task",
          "taskId": "workflow:person-lookup/verify-recovery",
          "conditional": true
        },
        {
          "key": "crm-only-recovery",
          "nodeId": "crm-only-recovery",
          "label": "Searching",
          "kind": "task",
          "taskId": "ucpath/search-person-org",
          "conditional": true
        },
        {
          "key": "active-status",
          "nodeId": "active-status",
          "label": "Read employment status",
          "kind": "task",
          "taskId": "workflow:person-lookup/read-active-status",
          "conditional": true
        },
        ...personLookupReferenceStages[4].steps,
        {
          "key": "crm-dates",
          "nodeId": "crm-dates",
          "label": "CRM Dates",
          "kind": "task",
          "taskId": "crm/read-onboarding-dates",
          "conditional": true
        }
      ],
      "gates": personLookupReferenceStages.map(stage => stage.gate),
      "systems": [
        "crm",
        "ucpath"
      ],
      "requires": [],
      "contracts": [
        "workbooks/read-reference-fields",
        "ucpath/search-person-org",
        "ucpath/search-person-match",
        "workbooks/read-reference-fields",
        "workflow:person-lookup/read-resolved-identity",
        "workbooks/read-reference-fields",
        "crm/search-onboarding-records",
        "workflow:person-lookup/read-resolved-identity",
        "workbooks/read-reference-fields",
        "crm/verify-onboarding-record",
        "crm/read-onboarding-results",
        "workflow:person-lookup/verify-recovery",
        "ucpath/search-person-org",
        "workflow:person-lookup/read-active-status",
        "workbooks/read-reference-fields",
        "crm/read-onboarding-dates"
      ],
      "dryRun": {
        "state": "unsupported",
        "reason": "no-transaction-node"
      }
    });
  });
});
