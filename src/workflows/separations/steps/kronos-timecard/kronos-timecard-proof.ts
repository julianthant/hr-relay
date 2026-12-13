import { NewKronosSearchEmployee } from "../../../../models/systems/new-kronos/search-employee.js";
import { STANDARD_WORKFLOW_ACTIONS } from "../../../../models/workflow/presentation.js";
import type { StepProofSpec, WorkflowAuthor } from "../../../../workflow-kit/workflow-definition.js";
import { requireFact } from "../../../../workflow-kit/workflow.js";
import { SeparationsKronosTimecardCanonicalInput, SeparationsKronosTimecardInput } from "./kronos-timecard-input.js";
import { KRONOS_TIMECARD_STEP, timecardNode } from "./kronos-timecard-nodes.js";
import { buildKronosTimecardResult, SeparationsKronosTimecardResultSchema } from "./kronos-timecard-result.js";

type KronosTimecardProof = StepProofSpec<typeof SeparationsKronosTimecardInput, typeof SeparationsKronosTimecardResultSchema>;

const VERDICTS: KronosTimecardProof["verdicts"] = [
  { key: "no-punches", label: "No punches", tone: "warning", tag: true },
  {
    key: "unclassified-pay-codes",
    label: "Unclassified pay codes",
    tone: "warning",
    tag: true,
  },
];

const DETAILS: KronosTimecardProof["details"] = [
  {
    key: "last-punch",
    label: "Last punch",
    source: { nodeId: "timecard", fieldPath: "grid.lastPunchDate" },
    display: "text",
  },
  {
    key: "applied-window",
    label: "Window",
    source: { nodeId: "timecard", fieldPath: "range.observedLabel" },
    display: "text",
  },
  {
    key: "displayed-employee",
    label: "Timecard shows",
    source: { nodeId: "timecard", fieldPath: "subject.observedDisplayName" },
    display: "text",
  },
];

const NODE_PURPOSES: KronosTimecardProof["nodePurposes"] = [
  {
    nodeId: "search",
    purpose:
      "Searches the New Kronos WFD panel for the employee and leaves them SELECTED — the selection is " +
      "what enables Go To, so this node's real product is browser state and it re-runs on every " +
      "attempt.",
  },
  {
    nodeId: "timecard",
    purpose:
      "Opens the selected employee's timecard and reads the whole separation window — last punch, sick " +
      "and holiday days, and any pay code nobody has classified — refusing a range it cannot prove the " +
      "grid was showing.",
  },
];

const SCENARIOS: KronosTimecardProof["scenarios"] = [
  "separations-kronos-timecard/reads-a-real-timecard",
  "separations-kronos-timecard/timecard-without-punches",
  "separations-kronos-timecard/employee-not-found",
  "separations-kronos-timecard/search-no-signal",
  "separations-kronos-timecard/wrong-employee-timecard",
];

function kronosTimecardSteps(author: WorkflowAuthor<typeof SeparationsKronosTimecardInput>) {
  const { task, result } = author;
  const search = task(
    {
      id: "search",
      contract: NewKronosSearchEmployee,
      label: "Employee Search",
      replay: "always-rerun",
    },
    [],
    ({ input }) => ({
      emplId: input.emplId,
      searchTimeoutMs: input.searchTimeoutMs,
    }),
  );
  const timecard = task(timecardNode, [search], ({ input, outputs }) => {
    requireFact(outputs.search.matched, "search", "matched");
    return {
      emplId: input.emplId,
      rangeStart: input.rangeStart,
      rangeEnd: input.rangeEnd,
    };
  });
  return {
    steps: [[KRONOS_TIMECARD_STEP, [search, timecard]]],
    result: result(
      SeparationsKronosTimecardResultSchema,
      [search, timecard],
      ({ input, outputs }) => buildKronosTimecardResult(input, outputs),
    ),
  };
}

export function buildKronosTimecardProof(): KronosTimecardProof {
  return {
    version: 1,
    code: "sk",
    label: "Separation Timecard",
    summary: "Chunk 1 of the separations migration: the New Kronos passage on its own. Finds the employee in " +
      "the WFD panel and reads the separation timecard for the plan's window — read-only, and " +
      "hard-failing on anything it cannot read.",
    icon: "CalendarClock",
    category: "timekeeping",
    canonicalInput: SeparationsKronosTimecardCanonicalInput,
    inputSubject: "eid",
    surface: { shape: "single" },
    enqueue: "reject-active",
    actions: STANDARD_WORKFLOW_ACTIONS,
    surfaces: {},
    verdicts: VERDICTS,
    details: DETAILS,
    subjectProjection: {
      nodeId: "timecard",
      fieldPath: "subject.observedDisplayName",
    },
    identity: {
      matchKey: (input) =>
        `kronos-timecard:${input.emplId}:${input.rangeStart}:${input.rangeEnd}`,
    },
    presentation: {
      title: (input) => `EID ${input.emplId}`,
      subtitle: (input) => `${input.rangeStart} – ${input.rangeEnd}`,
    },
    nodePurposes: NODE_PURPOSES,
    scenarios: SCENARIOS,
    input: SeparationsKronosTimecardInput,
    steps: kronosTimecardSteps,
  };
}
