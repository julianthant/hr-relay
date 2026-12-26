import type { Clock } from "../../../../rules/time/clock.js";
import { EidSchema, IsoInstantSchema } from "../../../../rules/identity/ids.js";
import type { ElementId, ObservationId } from "../../../../rules/identity/ids.js";
import { directIdentifierDisplay } from "../../../../rules/redaction/redaction.js";
import { assertMintedMutationCapability } from "../../../../workflow-kit/mutation-capability.js";
import { KUALI_ACTION_LIST_MATCHED_NUMBER, KUALI_ACTION_LIST_READY, KualiActionListObservationSchema } from "../../../../models/ui/kuali-action-list.js";
import type { KualiActionListLink, KualiActionListObservation } from "../../../../models/ui/kuali-action-list.js";
import type { MutationCapability, UiActionProof } from "../../../../models/ui/driver.js";
import { UiActionProofSchema } from "../../../../models/ui/driver.js";
import { KUALI_RRSS_DISPLAYED_EID, KUALI_RRSS_SAVE_BUTTON, KualiRrssDocumentDriverSchema } from "../../../../models/ui/kuali-rrss-document.js";
import type { KualiRrssDocumentDriver } from "../../../../models/ui/kuali-rrss-document.js";
import type { KualiFinalPayChoice } from "../../../../models/ui/kuali-separation-document.js";
import { KUALI_RRSS_FINALIZATION_STAGED, KualiCommentsChangedError, KualiDepartmentOptionNotOfferedError, KualiFinalizationReadBackSchema,
  KualiFinalizationStageNotPersistedError, KualiFinalizationStagingSchema, KualiFinalizationTargetSchema, KualiObservedFinalizationFieldsSchema,
  compareKualiFinalizationFields, kualiFinalizationFields } from "../../../../models/ui/kuali-separation-finalization.js";
import type { KualiFinalizationFieldName, KualiFinalizationReadBack, KualiFinalizationStaging, KualiFinalizationTarget, KualiObservedFinalizationFields } from "../../../../models/ui/kuali-separation-finalization.js";

import { checklistRefusal } from "./separation-checklist.js";
import { KUALI_FAKE_DEPARTMENT_OPTIONS, readFakeSeparation } from "./fake-separation.js";

const KUALI_FAKE_UNFINALIZED_FIELDS: KualiObservedFinalizationFields = Object.freeze({
  department: "- - -",
  payrollTitleCode: "",
  payrollTitle: "",
  requestAcknowledged: false,
  timekeeperName: "",
  lastDayWorked: "",
  separationDate: "",
  terminationEffectiveDate: "",
  submittedTerminationTemplate: false,
  transactionNumber: "",
  finalPay: null,
  timekeeperComments: "",
});

const KUALI_FAKE_SPACE_ID = "5e47518b90adda9474c14adb";

export interface KualiFakeWorld {
  readonly events: string[];
  checklist: string;
  readonly actionId: string;
  readonly documentNumber: string;
  displayedEid: string;
  unreadableEid?: string;

  actionListSpace?: string;
  actionListLinks?: Readonly<Record<string, readonly KualiActionListLink[]>>;
  actionListListedNumbers?: readonly string[];
  actionListThrows?: Error;

  displayedEidAfterStage?: string;
  commitThrows?: Error;
  openThrows?: Error;
  readBackThrows?: Error;
  lastCapability?: unknown;

  separationForm?: KualiFakeSeparationForm;

  persistedFinalization?: KualiObservedFinalizationFields;
  finalizationDepartmentOptions?: readonly string[];
  finalizationStagingDrops?: readonly KualiFinalizationFieldName[];

  finalizationModelNeverCommits?: boolean;
  commitFinalizationDoesNotPersist?: boolean;
}

interface KualiFakeSeparationForm {
  formType: string;
  employeeName: string;
  eid: string;
  employeeType: string;
  studentTitleCode: string;
  division: string;
  location: string;
  terminationType: string;
  lastDayWorked: string;
  separationDate: string;
  additionalComments: string;
  requestAcknowledged: boolean;
  timekeeperName: string;
  timekeeperComments: string;
  terminationEffectiveDate: string;
  department: string;
  payrollTitleCode: string;
  payrollTitle: string;
  submittedTerminationTemplate: boolean;
  transactionNumber: string;
  finalPay: KualiFinalPayChoice | null;
  terminationTypeOptions?: readonly string[];
  departmentOptions?: readonly string[];
  divisionOptions?: readonly string[];
  employeeTypeOptions?: readonly string[];
  studentTitleCodeOptions?: readonly string[];
  headingAbsent?: boolean;
}

export function createKualiFakeWorld(input: Readonly<{
  actionId: string;
  documentNumber: string;
  displayedEid: string;
}>): KualiFakeWorld {
  return {
    events: [],
    checklist: "PLEASE REVIEW AND COMPLETE CHECKLIST - Task 1",
    actionId: input.actionId,
    documentNumber: input.documentNumber,
    displayedEid: input.displayedEid,
  };
}

function documentPage(world: KualiFakeWorld, clock: Clock) {
  const now = (): string => IsoInstantSchema.parse(clock.now().toISOString());
  const displayedEidRaw = (): string =>
    (world.unreadableEid === undefined ? world.displayedEid : world.unreadableEid);

  const requireDocument = (input: Readonly<{ actionId: string; documentNumber: string }>): void => {
    if (input.actionId !== world.actionId || input.documentNumber !== world.documentNumber) {
      throw new Error(
        `Kuali fake holds document ${world.documentNumber} (${world.actionId}), not `
        + `${input.documentNumber} (${input.actionId})`,
      );
    }
  };

  const readEid = (): string => {
    const raw = displayedEidRaw();
    const parsed = EidSchema.safeParse(raw.trim());
    if (!parsed.success) {
      throw new Error(
        `Kuali document displays ${directIdentifierDisplay(raw)} in the EID field, which is not a UCPath EID; `
        + "refusing to bind a subject to an unreadable identifier",
      );
    }
    return parsed.data;
  };

  async function openDocument(input: Readonly<{
    actionId: string;
    documentNumber: string;
  }>): Promise<Readonly<{ observedEid: string }>> {
    world.events.push(`open:${input.documentNumber}`);
    if (world.openThrows !== undefined) throw world.openThrows;
    requireDocument(input);
    return { observedEid: readEid() };
  }

  const state: { staged: KualiObservedFinalizationFields | undefined; matched: string | undefined } =
    { staged: undefined, matched: undefined };
  return { world, now, state, readEid, requireDocument, openDocument };
}

type DocumentPage = ReturnType<typeof documentPage>;

function validateStage(world: KualiFakeWorld, target: KualiFinalizationTarget,
  fields: ReturnType<typeof kualiFinalizationFields>, before: KualiObservedFinalizationFields) {
  if (before.timekeeperComments !== target.variables.observedExistingComments) {
    throw new KualiCommentsChangedError({
      documentNumber: world.documentNumber,
      expected: target.variables.observedExistingComments,
      observed: before.timekeeperComments,
    });
  }
  const options = world.finalizationDepartmentOptions ?? KUALI_FAKE_DEPARTMENT_OPTIONS;
  if (!options.includes(fields.department)) {
    throw new KualiDepartmentOptionNotOfferedError({
      documentNumber: world.documentNumber,
      requested: fields.department,
      observedOptions: options,
    });
  }
  if (world.finalizationModelNeverCommits === true) {
    throw new Error(
      `Kuali document ${world.documentNumber} did not commit the staged department value into its `
      + "document model within 20000ms (measured commit point: ~723ms after the last keystroke); "
      + "refusing to reach the fence",
    );
  }
  return options;
}

function settleFields(world: KualiFakeWorld, fields: ReturnType<typeof kualiFinalizationFields>, before: KualiObservedFinalizationFields) {
  const dropped = new Set(world.finalizationStagingDrops ?? []);
  const settled = KualiObservedFinalizationFieldsSchema.parse({
    ...before,
    ...Object.fromEntries(
      Object.entries(fields).filter(([field]) => !dropped.has(field as KualiFinalizationFieldName)),
    ),
  });
  const mismatches = compareKualiFinalizationFields(fields, settled);
  if (mismatches.length > 0) {
    throw new KualiFinalizationStageNotPersistedError({
      documentNumber: world.documentNumber,
      mismatches,
    });
  }
  return settled;
}

async function stageSeparationFinalization(
  { world, state, now, openDocument }: DocumentPage,
  input: KualiFinalizationTarget,
): Promise<KualiFinalizationStaging> {
  const target = KualiFinalizationTargetSchema.parse(input);
  const fields = kualiFinalizationFields(target.variables);
  state.staged = undefined;
  const view = await openDocument(target);
  const refusal = checklistRefusal(world.checklist);
  if (refusal !== undefined) throw new Error(refusal);
  world.events.push(`stage-finalization:${target.variables.transactionNumber}`);
  const before = world.persistedFinalization ?? KUALI_FAKE_UNFINALIZED_FIELDS;
  const options = validateStage(world, target, fields, before);
  const settled = settleFields(world, fields, before);
  state.staged = settled;
  const staging = KualiFinalizationStagingSchema.parse({
    stagedPageState: KUALI_RRSS_FINALIZATION_STAGED,
    actionId: world.actionId,
    documentNumber: world.documentNumber,
    observedEid: view.observedEid,
    previousFields: before,
    stagedFields: fields,
    observedDepartmentOptions: options,
    observedAt: now(),
  });
  if (world.displayedEidAfterStage !== undefined) {
    const next = world.displayedEidAfterStage;
    if (EidSchema.safeParse(next).success) world.displayedEid = next;
    else world.unreadableEid = next;
  }
  return staging;
}

async function readSavedSeparationFinalization(
  { world, state, readEid, now, requireDocument }: DocumentPage,
  input: KualiFinalizationTarget,
): Promise<KualiFinalizationReadBack> {
  const target = KualiFinalizationTargetSchema.parse(input);
  world.events.push(`read-back-finalization:${target.variables.transactionNumber}`);
  try {
    if (world.readBackThrows !== undefined) throw world.readBackThrows;
    requireDocument(target);
    const refusal = checklistRefusal(world.checklist);
    if (refusal !== undefined) throw new Error(refusal);
    state.staged = undefined;
    const observedEid = readEid();
    const expected = kualiFinalizationFields(target.variables);
    const observed = world.persistedFinalization ?? KUALI_FAKE_UNFINALIZED_FIELDS;
    const mismatches = compareKualiFinalizationFields(expected, observed);
    if (mismatches.length === 0) {
      return KualiFinalizationReadBackSchema.parse({
        state: "present",
        proof: {
          kind: "kuali-saved-finalization",
          actionId: world.actionId,
          documentNumber: world.documentNumber,
          observedEid,
          fields: expected,
          source: "reload-read-back",
        },
        observedAt: now(),
      });
    }
    return KualiFinalizationReadBackSchema.parse({
      state: "absent",
      actionId: world.actionId,
      documentNumber: world.documentNumber,
      observedEid,
      observedFields: observed,
      mismatches,
      observedAt: now(),
    });
  } catch (error) {
    return KualiFinalizationReadBackSchema.parse({
      state: "unknown",
      reason: `Kuali finalization reload read-back failed: ${error instanceof Error ? error.message : "non-Error thrown"}`,
      observedAt: now(),
    });
  }
}

async function readActionListForDocument({ world, state, now }: DocumentPage, input: Readonly<{
  documentNumber: string;
}>): Promise<KualiActionListObservation> {
  world.events.push(`action-list:${input.documentNumber}`);
  if (world.actionListThrows !== undefined) throw world.actionListThrows;
  const space = world.actionListSpace ?? KUALI_FAKE_SPACE_ID;
  const authored = world.actionListLinks?.[input.documentNumber];
  const matchedLinks = authored ?? (input.documentNumber === world.documentNumber
    ? [
      { name: input.documentNumber, href: `/build/space/${space}/actions/${world.actionId}` },
      { name: input.documentNumber, href: `/build/space/${space}/actions/${world.actionId}` },
    ]
    : []);
  if (matchedLinks.length > 0) state.matched = input.documentNumber;
  return KualiActionListObservationSchema.parse({
    pageStateId: KUALI_ACTION_LIST_READY,
    space,
    requestedDocumentNumber: input.documentNumber,
    matchedLinks,
    listedDocumentNumbers: world.actionListListedNumbers
      ?? matchedLinks.map((link) => link.name),
    observedAt: now(),
  });
}

async function read({ world, state, readEid }: DocumentPage, id: ObservationId): Promise<string> {
  world.events.push(`read:${id}`);
  if (id === KUALI_ACTION_LIST_MATCHED_NUMBER) {
    const matched = state.matched;
    if (matched === undefined) {
      throw new Error(`Kuali ${KUALI_ACTION_LIST_MATCHED_NUMBER} has no value on this page`);
    }
    return matched;
  }
  if (id === KUALI_RRSS_DISPLAYED_EID) return readEid();
  throw new Error(`Kuali driver has no observation recipe for ${id}`);
}

async function commit({ world, state }: DocumentPage, id: ElementId, capability: MutationCapability): Promise<UiActionProof> {
  assertMintedMutationCapability(capability);
  world.lastCapability = capability;
  if (world.commitThrows !== undefined) {
    world.events.push(`commit-threw:${id}`);
    throw world.commitThrows;
  }
  if (id !== KUALI_RRSS_SAVE_BUTTON) {
    throw new Error(`Kuali driver refuses to commit through ${id}; only ${KUALI_RRSS_SAVE_BUTTON} may be clicked`);
  }
  if (state.staged === undefined) {
    throw new Error(
      "Kuali driver refuses to click Save without a staging on this exact page; a Save with nothing "
      + "staged re-submits the document unchanged and Kuali still answers 200 with `Form saved`",
    );
  }
  world.events.push(`commit:${id}`);
  if (world.commitFinalizationDoesNotPersist !== true) {
    world.persistedFinalization = state.staged;
  }
  return UiActionProofSchema.parse({ elementId: id, effect: "external-commit", performed: true });
}

export function createDeterministicKualiDriver(
  world: KualiFakeWorld,
  clock: Clock,
): KualiRrssDocumentDriver {
  const page = documentPage(world, clock);
  const driver: KualiRrssDocumentDriver = {
    system: "kuali",
    read: id => read(page, id),
    readActionListForDocument: input => readActionListForDocument(page, input),
    readSeparationDocument: input => readFakeSeparation(world, page.now, input),
    stageSeparationFinalization: input => stageSeparationFinalization(page, input),
    readSavedSeparationFinalization: input => readSavedSeparationFinalization(page, input),
    commit: (id, capability) => commit(page, id, capability),
  };
  return Object.freeze(KualiRrssDocumentDriverSchema.parse(driver));
}
