import { TaskIdSchema } from "../../rules/identity/ids.js";
import type { BrowserSystemId, TaskId } from "../../rules/identity/ids.js";
import { CRM_UI_REGISTRY } from "./crm/driver/ui-registry.js";
import { KUALI_UI_REGISTRY } from "./kuali/driver/ui-registry.js";
import { NEW_KRONOS_UI_REGISTRY } from "./new-kronos/driver/ui-registry.js";
import { UCPATH_UI_REGISTRY } from "./ucpath/driver/ui-registry.js";

export interface UiTaskLink {
  readonly kind: "screen" | "element" | "page-state" | "observation";
  readonly id: string;
  readonly system: BrowserSystemId;
  readonly label: string;
  readonly verification: { readonly verifiedAt: string };
  readonly taskUses: readonly TaskId[];
  readonly sourceLink: string;
}

const UCPATH_SOURCE_LINK = "src/backend/systems/ucpath/driver/ui-registry.ts#UCPATH_UI_REGISTRY";
const CRM_SOURCE_LINK = "src/backend/systems/crm/driver/ui-registry.ts#CRM_UI_REGISTRY";
const KUALI_SOURCE_LINK = "src/backend/systems/kuali/driver/ui-registry.ts#KUALI_UI_REGISTRY";
const NEW_KRONOS_SOURCE_LINK = "src/backend/systems/new-kronos/driver/ui-registry.ts#NEW_KRONOS_UI_REGISTRY";
const CRM_RESULTS_TASK = TaskIdSchema.parse("crm/read-onboarding-results");
const CRM_RECORD_TASK = TaskIdSchema.parse("crm/read-onboarding-record");
const CRM_DATES_TASK = TaskIdSchema.parse("crm/read-onboarding-dates");
const KUALI_SEARCH_TASK = TaskIdSchema.parse("kuali/search-separation-action");
const KUALI_READ_TASK = TaskIdSchema.parse("kuali/read-separation-document");
const KUALI_MATCH_FINALIZATION_TASK = TaskIdSchema.parse("kuali/match-separation-finalization");
const KUALI_STAGE_FINALIZATION_TASK = TaskIdSchema.parse("kuali/stage-separation-finalization");
const KUALI_SAVE_FINALIZATION_TASK = TaskIdSchema.parse("kuali/save-separation-finalization");
const KUALI_VERIFY_FINALIZATION_TASK = TaskIdSchema.parse("kuali/verify-separation-finalization");

const KUALI_DOCUMENT_READERS = [
  KUALI_READ_TASK,
  KUALI_MATCH_FINALIZATION_TASK,
  KUALI_STAGE_FINALIZATION_TASK,
  KUALI_VERIFY_FINALIZATION_TASK,
];

const KUALI_READ_ONLY_FACTS: readonly string[] = [
  "kuali.rrss-document.employee-name-field",
  "kuali.rrss-document.termination-type-field",
  "kuali.rrss-document.location-field",
  "kuali.rrss-document.separation-ready",
  "kuali.rrss-document.displayed-number",
  "kuali.rrss-document.displayed-form-type",
];

function kualiTaskUses(id: string): TaskId[] {
  if (KUALI_READ_ONLY_FACTS.includes(id)) return [KUALI_READ_TASK];
  if (id.startsWith("kuali.action-list")) return [KUALI_SEARCH_TASK];
  if (id === "kuali.rrss-document") {
    return [...KUALI_DOCUMENT_READERS, KUALI_SAVE_FINALIZATION_TASK];
  }
  if (id === "kuali.rrss-document.save-button") return [KUALI_SAVE_FINALIZATION_TASK];
  if (id === "kuali.rrss-document.finalization-staged") {
    return [KUALI_STAGE_FINALIZATION_TASK, KUALI_SAVE_FINALIZATION_TASK];
  }
  if (id === "kuali.rrss-document.displayed-transaction-number") {
    return [KUALI_MATCH_FINALIZATION_TASK, KUALI_VERIFY_FINALIZATION_TASK];
  }
  return [...KUALI_DOCUMENT_READERS];
}

const NEW_KRONOS_SEARCH_TASK = TaskIdSchema.parse("new-kronos/search-employee");
const NEW_KRONOS_TIMECARD_TASK = TaskIdSchema.parse("new-kronos/read-separation-timecard");
const NEW_KRONOS_SEARCH_SCREEN_ID = "new-kronos.employee-search";

function newKronosTaskUses(screen: string): TaskId[] {
  return screen === NEW_KRONOS_SEARCH_SCREEN_ID ? [NEW_KRONOS_SEARCH_TASK] : [NEW_KRONOS_TIMECARD_TASK];
}

const UCPATH_STAGE_TERMINATION_TASK = TaskIdSchema.parse("ucpath/stage-termination");
const UCPATH_CREATE_TERMINATION_TASK = TaskIdSchema.parse("ucpath/create-termination");
const UCPATH_STAGE_SWEEP_TASK = TaskIdSchema.parse("ucpath/stage-pending-termination-sweep");
const UCPATH_DELETE_PENDING_TASK = TaskIdSchema.parse("ucpath/delete-pending-terminations");
const UCPATH_MATCH_EXISTING_TASK = TaskIdSchema.parse("ucpath/match-existing-termination");
const UCPATH_MATCH_PENDING_TASK = TaskIdSchema.parse("ucpath/match-pending-terminations");
const UCPATH_VERIFY_TERMINATION_TASK = TaskIdSchema.parse("ucpath/verify-termination");
const UCPATH_VERIFY_SWEEP_TASK = TaskIdSchema.parse("ucpath/verify-pending-terminations-cleared");

const UCPATH_SS_SMART_HR_READERS = [
  UCPATH_MATCH_EXISTING_TASK,
  UCPATH_MATCH_PENDING_TASK,
  UCPATH_VERIFY_TERMINATION_TASK,
  UCPATH_VERIFY_SWEEP_TASK,
];

function ucpathTaskUses(id: string, screen: string | undefined): TaskId[] {
  if (id === "ucpath.smart-hr.save-and-submit-button") return [UCPATH_CREATE_TERMINATION_TASK];
  if (id === "ucpath.smart-hr.delete-selected-button") return [UCPATH_DELETE_PENDING_TASK];
  if (id === "ucpath.smart-hr.setup" || screen === "ucpath.smart-hr.setup") {
    return [UCPATH_STAGE_TERMINATION_TASK, UCPATH_STAGE_SWEEP_TASK];
  }
  if (id.startsWith("ucpath.smart-hr.") || screen?.startsWith("ucpath.smart-hr.") === true) {
    return [UCPATH_STAGE_TERMINATION_TASK];
  }
  if (id === "ucpath.ss-smart-hr.search" || screen === "ucpath.ss-smart-hr.search") {
    return [...UCPATH_SS_SMART_HR_READERS];
  }
  return [];
}

type RegistryRow = Pick<UiTaskLink, "id" | "label" | "system" | "verification">;
type TaskUses = (id: string, screen: string, kind: UiTaskLink["kind"]) => readonly TaskId[];

function registryLinks(
  registry: {
    screens: readonly RegistryRow[];
    elements: readonly (RegistryRow & { screen: string })[];
    states: readonly (RegistryRow & { screen: string })[];
    observations: readonly (RegistryRow & { screen: string })[];
  },
  sourceLink: string,
  tasks: TaskUses,
): UiTaskLink[] {
  function link(kind: UiTaskLink["kind"], row: RegistryRow, screen: string): UiTaskLink {
    return {
      kind, id: row.id, system: row.system, label: row.label,
      verification: { verifiedAt: row.verification.verifiedAt },
      taskUses: tasks(row.id, screen, kind),
      sourceLink,
    };
  }
  return [
    ...registry.screens.map(row => link("screen", row, row.id)),
    ...registry.elements.map(row => link("element", row, row.screen)),
    ...registry.states.map(row => link("page-state", row, row.screen)),
    ...registry.observations.map(row => link("observation", row, row.screen)),
  ];
}

const crmTaskUses: TaskUses = (id, _screen, kind) => {
  if (kind === "screen" && id === "crm.onboarding.history") return [CRM_RECORD_TASK, CRM_DATES_TASK];
  if (kind === "element" && id === "crm.onboarding.history-rows") return [CRM_DATES_TASK];
  if (kind === "page-state" && id === "crm.onboarding.history-ready") return [CRM_DATES_TASK];
  return [CRM_RECORD_TASK, CRM_DATES_TASK, CRM_RESULTS_TASK];
};

export function buildUiTaskLinks(): readonly UiTaskLink[] {
  return [
    ...registryLinks(UCPATH_UI_REGISTRY, UCPATH_SOURCE_LINK, ucpathTaskUses),
    ...registryLinks(CRM_UI_REGISTRY, CRM_SOURCE_LINK, crmTaskUses),
    ...registryLinks(KUALI_UI_REGISTRY, KUALI_SOURCE_LINK, kualiTaskUses),
    ...registryLinks(NEW_KRONOS_UI_REGISTRY, NEW_KRONOS_SOURCE_LINK, (_, screen) => newKronosTaskUses(screen)),
  ];
}
