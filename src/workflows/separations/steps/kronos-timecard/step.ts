import type { WorkflowAuthor } from "../../../../workflow-kit/workflow-definition.js";
import { defineStep } from "../../../../workflow-kit/workflow-definition.js";
import { requireFact } from "../../../../workflow-kit/workflow.js";
import type { SeparationsInput } from "../../workflow.js";
import type { resolveSubject } from "../identity-check/step.js";
import type { buildExtraction } from "../kuali-extraction/step.js";
import { KRONOS_TIMECARD_DISPLAY } from "./kronos-timecard-display.js";
import {
  DATES_NODE,
  datesNode,
  KRONOS_TIMECARD_STEP,
  TIMECARD_NODE,
  TIMECARD_SEARCH_NODE,
  timecardNode,
  timecardSearchNode,
} from "./kronos-timecard-nodes.js";
import { KRONOS_TIMECARD_OMISSION } from "./kronos-timecard-omission.js";
import { buildKronosTimecardProof, type KronosTimecardProof } from "./kronos-timecard-proof.js";

export {
  DATES_NODE,
  KRONOS_TIMECARD_OMISSION,
  KRONOS_TIMECARD_STEP,
  TIMECARD_NODE,
  TIMECARD_SEARCH_NODE,
  timecardNode,
};

type Author = WorkflowAuthor<typeof SeparationsInput>;
type Extraction = ReturnType<typeof buildExtraction>;
type Subject = ReturnType<typeof resolveSubject>;

export function buildTimecard({ task, group }: Author, extraction: Extraction, resolved: Subject) {
  const { plan } = extraction, { subject } = resolved;
  const timecardSearch = task(timecardSearchNode, [subject], ({ input, outputs }) => ({
    emplId: outputs["subject"].emplId,
    searchTimeoutMs: input.searchTimeoutMs,
  }));
  const timecard = task(timecardNode, [subject, plan, timecardSearch], ({ outputs }) => {
    requireFact(outputs[TIMECARD_SEARCH_NODE].matched, TIMECARD_SEARCH_NODE, "matched");
    return {
      emplId: outputs["subject"].emplId,
      rangeStart: outputs["plan"].timecardWindow.start,
      rangeEnd: outputs["plan"].timecardWindow.end,
    };
  });
  const dates = task(datesNode, [plan, timecard], ({ input, outputs }) => ({
    plan: outputs["plan"],
    timekeeperInitials: input.timekeeperInitials,
    lastPunchDate: outputs[TIMECARD_NODE].grid.lastPunchDate,
    sickDates: outputs[TIMECARD_NODE].grid.sickDates,
    holidayDates: outputs[TIMECARD_NODE].grid.holidayDates,
    unclassifiedPayCodes: outputs[TIMECARD_NODE].grid.unclassifiedPayCodes,
    observedWindow: {
      start: outputs[TIMECARD_NODE].range.observedStart,
      end: outputs[TIMECARD_NODE].range.observedEnd,
    },
  }));
  return { dates, steps: [[group(KRONOS_TIMECARD_STEP, { ...KRONOS_TIMECARD_DISPLAY, manual: KRONOS_TIMECARD_OMISSION }), [timecardSearch, timecard, dates]]] as const };
}

export const separationsKronosTimecardDefinition = defineStep({
  group: KRONOS_TIMECARD_STEP, build: buildTimecard,
  proof: {
    id: "separations-kronos-timecard", order: 0,
    build: (): KronosTimecardProof => ({
      ...buildKronosTimecardProof(),
      identity: {
        matchKey: (input) =>
          `kronos-timecard:${input.emplId}:${input.rangeStart}:${input.rangeEnd}`,
      },
      presentation: {
        title: (input) => `EID ${input.emplId}`,
        subtitle: (input) => `${input.rangeStart} – ${input.rangeEnd}`,
      },
    }),
  },
});
