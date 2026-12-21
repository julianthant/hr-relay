---
name: workflow-authoring
description: >-
  Turn an ordinary HR request into a Relay workflow by reusing registered tasks. Use for "build a workflow that…", "look these people up and put it in a spreadsheet", "add a step to X", or any new or changed file under src/workflows/. Covers what to ask, what to reuse, unresolved rows, previews and launch surfaces. Live proof belongs to /verify.
metadata:
  exposed: "true"
---

# /workflow-authoring — from a request to a registered workflow

Shortest path through the [authoring guide](../../../docs/guides/workflow-authoring.md). The guide and
the references own the contracts. Code wins where a page disagrees with it; report the stale page.

## 1. Restate the request

Identify the subjects, their identifiers, the facts requested, the date, the desired output and
any external changes the operator wants.
If nothing changes outside Relay, the workflow is read-only. Never add a write the request does not name.

## 2. Find what exists

Look for existing workflows, reusable tasks and composition patterns:

1. A registered workflow that already answers it: `src/workflows/registry.ts`.
2. A registered task: the [store catalog](../../../docs/reference/stores.md), then its contract in
   `src/models/systems/` or `src/models/processing/`. Read the output schema, `errorCodes`, `freshness`
   and `subject`; the title is not enough.
3. A workflow with the same shape to copy:

| Shape | Read |
| --- | --- |
| One person, reads only | `src/workflows/person-lookup/` |
| Typed list in one run, saved roster as reference | `src/workflows/crm-doc-download/` |
| One child per person, one results workbook | `src/workflows/i9-check-start/` |
| Approval, then external writes | `src/workflows/separations/` |
| PDF review, separate Save and Import | `src/workflows/emergency-contact/`, `src/workflows/emergency-contact-member/`, `src/workflows/onbase/` |

A missing fact needs a pure fold in the workflow's own store. A missing page read needs a system task.
Say which one you need before writing it.

## 3. Ask only what changes the answer

Ask when two readings give the operator different results and the code cannot settle it:

- several jobs, records or matches per person: one row each, or one answer by a stated rule;
- which date "current" means, when it is not today;
- whether to change a source spreadsheet or an HR system;
- who approves, what they see first, and what evidence proves each saved effect, including
  any business-specific alternate proof.

Put your recommendation in the question. Resolve routine design choices from the existing contracts.

## 4. Build in this order

1. Input and canonical input, with `identity.matchKey` naming the exact work.
2. Reads, bound to the exact registered contract objects.
3. Folds that keep every requested subject, including the ones that failed.
4. Gate, only when a person must choose or approve.
5. Transaction or publication, last.
6. `rows`, so Start and Logs show child steps under the parent row the operator knows.
7. Evidence classifications, failure codes, step proofs and registration.

[Section 13](../../../docs/guides/workflow-authoring.md#13--start-from-an-ordinary-request) has the rule
for each behavior. [Section 14](../../../docs/guides/workflow-authoring.md#14--example-job-status-roster)
works through a roster request. [Section 15](../../../docs/guides/workflow-authoring.md#15--example-approve-a-pdf-save-and-file)
shows the Emergency Contact assembly for two independently protected effects.

## 5. Hold these lines

- Zero, one and several matches are three results. Never take the first row.
- `not found`, `not shown`, `failed` and `unknown` stay distinct through to the output.
- An inherited spreadsheet pick is not an inherited approval. Each child compares its own rows.
- Every write has its own natural key, probe and saved-effect verifier. UNKNOWN is never retried.
- A dry run previews preparation. Each saved effect needs its own proof.
- Distinguish effective-dated details from status observed at read time. Show unproved historic
  status as unknown.
- Generic keyed workbook reads differ from OCR’s all-mode roster capture. See the guide.
- Examples and tests use fictional people. Real names, IDs and file names stay out of the repository.

## 6. Check every surface

Set one visibility and keep the registry list and `config/dashboard-workflow-sources.json` in agreement:

| Audience | Registry list | Source value |
| --- | --- | --- |
| Run picker and Assistant | `PUBLIC_WORKFLOWS` | `served` |
| Assistant only | `ASSISTANT_ONLY_WORKFLOWS` with `surfaces.inputRun.assistantOnly: true` | `assistant-only` |
| Child of a parent | `CHILD_ONLY_WORKFLOWS` | `hidden`, or no entry |
| Built, not offered | `PUBLIC_WORKFLOWS` | `hidden` |

Keep a new workflow `hidden` until its accepted behavior works across Run, Rerun, Queue, Logs,
Explorer, notifications, Analytics and, where they apply, Records and the Assistant.
Changing an existing workflow never widens who can start it.

## 7. Finish

- Name focused synthetic tests for zero, one and several matches, a failed child, a stale input, the
  dry run and the launch surfaces. CI runs them.
- Update the store catalog, the codebase map and any page the change makes false.
- Identify missing capabilities and unproved behavior. Reuse typed record facts with privacy
  and provenance intact through existing display and permitted Assistant reads. Live proof is [/verify](../verify/SKILL.md), after the operator's go.
