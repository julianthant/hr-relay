import type { Page } from "@playwright/test";
import { DashboardClientError } from "../../../../../../src/dashboard/client/errors.js";
import type { DashboardClient } from "../../../../../../src/dashboard/client/index.js";
import type { IntakeResource } from "../../../../../../src/dashboard/state/intake-wiring-adapter.js";
import { DashboardClientProvider } from "../../../../../../src/dashboard/state/client-context.js";
import { IntakeWorkspace } from "../../../../../../src/dashboard/surfaces/intake/intake.js";
import type { CommandProblem } from "../../../../../../src/dashboard/surfaces/intake/intake-model.js";
import type { IntakeStep } from "../../../../../../src/dashboard/surfaces/intake/intake-stage-model.js";
import type { RerunStage } from "../../../../../../src/dashboard/surfaces/intake/intake-rerun-model.js";
import type { IntakeSessionWire } from "../../../../../../src/models/intake/wire.js";
import { CommandResultSchema, DashboardCommandRequestSchema } from "../../../../../../src/rules/commands/commands.js";
import { PositiveIntSchema } from "../../../../../../src/rules/identity/ids.js";
import { RUN_DIALOG_ACTOR, intakeSession, never, runDialogClient } from "../../../../fixtures/dashboard/run-dialog-story-fixtures.js";
import { defineSurface, type Story } from "../story-catalogue.js";
import { SceneBinding } from "./scene-binding.js";
import { StoryFrame } from "./story-frame.js";

const noop = () => undefined;
type SessionState = IntakeSessionWire["state"];

function IntakeScene({ client, sessionId }: { client: DashboardClient; sessionId: string }) {
  return <StoryFrame><DashboardClientProvider client={client}><SceneBinding>
    <IntakeWorkspace workflowLabel="Person Lookup" actorId={RUN_DIALOG_ACTOR} supportsDryRun sessionId={sessionId} onClose={noop} onEnqueued={noop} />
  </SceneBinding></DashboardClientProvider></StoryFrame>;
}

const served = (session: IntakeSessionWire, extra: Partial<DashboardClient> = {}) => runDialogClient({ intakeSession: async () => session, ...extra });
const tab = (page: Page, name: string) => page.getByRole("button", { name: new RegExp(`^\\d ${name}$`, "u") }).click();
const press = (page: Page, name: string) => page.getByRole("button", { name, exact: true }).click();

const startKeyboardAtTop = (page: Page) => page.evaluate(() => {
  const { body } = document;
  body.setAttribute("tabindex", "-1");
  body.focus();
  body.blur();
  body.removeAttribute("tabindex");
});

interface Options { readonly then?: (page: Page) => Promise<void>; readonly extra?: Partial<Story> }
const scene = (title: string, client: () => DashboardClient, sessionId: string, { then, extra }: Options = {}): Story => ({
  title, render: () => <IntakeScene client={client()} sessionId={sessionId} />, ready: '[aria-label="Intake steps"]',
  play: async page => { await then?.(page); await page.mouse.move(0, 0); await startKeyboardAtTop(page); }, ...extra,
});
const MAPPING = intakeSession("mapping");
const VALIDATED = intakeSession("validated");
const of = (session: IntakeSessionWire, title: string, options?: Options) => scene(title, () => served(session), session.intakeSessionId, options);

const CLEAN = intakeSession("validated", {
  validation: { ...(VALIDATED.validation as object), validRows: 7, unresolvedRows: [], rejected: [], excluded: [] }, reviewBinding: "b".repeat(64), reservedManifestId: "d94663c1-8b04-48d7-abfa-d78fa46fd2cf",
});
const EARLIER = intakeSession("rerun");
const [EARLIER_FIELD] = EARLIER.targets;
const [EARLIER_BINDING] = EARLIER.bindings;
const EXTRA_FIELDS = [["department", "Department"], ["startDate", "Start Date"]] as const;
const CHANGED = intakeSession("rerun", {
  targets: [...EARLIER.targets, ...EXTRA_FIELDS.map(([targetFieldId, label]) => ({ ...EARLIER_FIELD, targetFieldId, label }))],
  bindings: [...EARLIER.bindings, ...EXTRA_FIELDS.map(([targetFieldId], index) => ({
    ...EARLIER_BINDING, targetFieldId, sourceColumnId: EARLIER.columns[index + 2]?.sourceColumnId,
  }))],
  rerun: { ...EARLIER.rerun, diff: { ...EARLIER.rerun?.diff, changedInputs: [{
    itemId: "e8b68575-86b3-55a5-bd97-a48142caee29", sourceRow: 7, beforeInputHash: "c".repeat(64), afterInputHash: "d".repeat(64),
    beforeInput: { emplId: "10221844", name: "Okonkwo, A.", department: "Housing Dining Hospitality", startDate: null },
    afterInput: {
      emplId: "10221844", name: "Okonkwo, Amara",
      department: "Housing Dining Hospitality, Residential Operations and Conference Services", startDate: "07/21/2026",
    },
  }] } },
});

const answer = (reply: object) => async (request: unknown) =>
  CommandResultSchema.parse({ ...reply, commandId: DashboardCommandRequestSchema.parse(request).commandId });
const correct = async (page: Page, value: string) => {
  await page.getByRole("button", { name: /^Fix row /u }).first().click();
  await page.getByRole("textbox", { name: "Corrected value" }).fill(value);
  await press(page, "Save");
};
const saving = () => {
  let session = VALIDATED;
  const change = (next: Partial<IntakeSessionWire>) => {
    const expectedVersion = PositiveIntSchema.parse(session.expectedVersion + 1);
    session = { ...session, ...next, state: "mapping", validation: { state: "none" }, expectedVersion };
  };
  return runDialogClient({
    intakeSession: async () => session,
    executeCommand: async request => {
      const command = DashboardCommandRequestSchema.parse(request);
      if (command.type === "correct-intake-row") change({ corrections: [...session.corrections, { ...command.payload, correctedAt: VALIDATED.updatedAt }] });
      if (command.type === "exclude-intake-row") change({ exclusions: [...session.exclusions, { ...command.payload, excludedAt: VALIDATED.updatedAt }] });
      return answer({ state: "applied", affectedTargets: [{ family: "intake", intakeSessionId: session.intakeSessionId }] })(request);
    },
  });
};

const RESOURCE = {
  loading: scene("The session being read", () => runDialogClient({ intakeSession: never }), MAPPING.intakeSessionId, { extra: { slowFetch: { region: '[role="dialog"]' } } }),
  failed: scene("A session that could not be read", () => runDialogClient({ intakeSession: async () => { throw new Error("read failed"); } }), MAPPING.intakeSessionId),
  loaded: of(MAPPING, "A session read, columns open"),
} satisfies Record<IntakeResource["state"], Story>;

const SESSION = {
  mapping: of(MAPPING, "A file being mapped"),
  validated: of(VALIDATED, "A file validated, rejections to review"),
  enqueued: of(intakeSession("manifest"), "A file that already became runs"),
  discarded: of(intakeSession("validated", { state: "discarded" }), "A session discarded"),
} satisfies Record<SessionState, Story>;

const STEP = {
  columns: of(VALIDATED, "Columns step, all matched", { then: page => tab(page, "Columns") }),
  rows: of(VALIDATED, "Rows step, rejections listed"),
  start: of(CLEAN, "Start step, ready to start", { then: page => tab(page, "Start") }),
} satisfies Record<IntakeStep, Story>;

const cellReject = (sourceRow: number, field: string, value: string) => {
  const cell = VALIDATED.validation.state === "validated" ? VALIDATED.validation.rejected.find(reject => reject.kind === "cell-coercion") : undefined;
  if (cell === undefined) throw new Error("The validated story session has no refused cell");
  const id = String(sourceRow * 10 + (field === "name" ? 1 : 0)).padStart(12, "0");
  return { ...cell, sourceRow, field, rejectId: `00000000-0000-4000-8000-${id}`, raw: { ...cell.raw, value } };
};
const LONG_VALUE = "10-4567 (copied from the Housing Dining Hospitality roster, please confirm with the department)";
const MANY_ROWS = intakeSession("validated", {
  rowCount: 120, reservedManifestId: CLEAN.reservedManifestId,
  targets: VALIDATED.targets.map(target => target.targetFieldId === "name" ? { ...target, label: "Full Name as written on the department onboarding roster" } : target),
  validation: {
    ...(VALIDATED.validation as object), validRows: 0, unresolvedRows: Array.from({ length: 120 }, (_, index) => index + 1), excluded: [],
    rejected: Array.from({ length: 120 }, (_, index) => index + 1).flatMap(row => [
      cellReject(row, "emplId", row % 3 === 0 ? LONG_VALUE : "10-4567"), ...(row % 4 === 2 ? [cellReject(row, "name", "?")] : []),
    ]),
  },
});
const manyFields = (key: "mapping" | "validated") => {
  const session = intakeSession(key);
  const targets = Array.from({ length: 24 }, (_, index) => ({
    ...session.targets[0], required: true, targetFieldId: `field${String(index)}`, label: `Field ${String(index + 1)}`,
  }));
  return intakeSession(key, { targets, bindings: [], suggestions: [], reservedManifestId: CLEAN.reservedManifestId });
};

const ROWS = {
  many: of(MANY_ROWS, "Many rejected rows with long values"),
  leaving: of(MANY_ROWS, "Another row opened over typed text", { then: async page => {
    await page.getByRole("button", { name: /^Fix row 1,/u }).click();
    await page.getByRole("textbox", { name: "Corrected value" }).fill("10101010");
    await page.getByRole("button", { name: /^Fix row 2, Employee/u }).click();
  } }),
  "many-fields": of(manyFields("mapping"), "Many required fields without a column", { then: page => tab(page, "Start") }),
  "many-blockers": of(manyFields("validated"), "Open fields and rejected rows before Start", { then: page => tab(page, "Start") }),
  all: of(VALIDATED, "Every row", { then: page => page.getByText(/^All \d/u).click() }),
  fixing: of(VALIDATED, "A cell being corrected", { then: page => page.getByRole("button", { name: /^Fix row /u }).first().click() }),
  changed: scene("Rows corrected and excluded, not checked again", saving, VALIDATED.intakeSessionId, { then: async page => {
    await correct(page, "10101010");
    await page.getByRole("button", { name: "Exclude row 1" }).click();
    await page.getByRole("textbox", { name: "Reason" }).fill("Listed twice");
    await press(page, "Exclude");
  } }),
  unchecked: of(intakeSession("mapping", { reservedManifestId: CLEAN.reservedManifestId }), "Start step before the rows are checked", { then: page => tab(page, "Start") }),
  unreserved: of(intakeSession("mapping", { reservedManifestId: undefined }), "An older session that cannot start runs", { then: page => tab(page, "Start") }),
};

const RERUN = {
  none: of(intakeSession("manifest"), "Runs started, nothing left to compare", { then: page => tab(page, "Start") }),
  "not-compared": of(CLEAN, "A file not compared with earlier imports", { then: page => tab(page, "Start") }),
  "same-plan": of(intakeSession("rerun", { rerun: { ...EARLIER.rerun, diff: { kind: "same-plan" } } }), "A file run before, nothing changed", { then: page => tab(page, "Start") }),
  changed: of(CHANGED, "A file run before, columns and rows changed", { then: page => tab(page, "Start") }),
} satisfies Record<RerunStage["kind"], Story>;

const COMMAND = "3a000000-0000-4000-8000-0000000000bb";
const validate = (title: string, extra: Partial<DashboardClient>): Story => scene(title, () => served(VALIDATED, extra), VALIDATED.intakeSessionId, { then: page => press(page, "Check rows again") });
const refusedBeforeSending = new DashboardClientError({ kind: "http", status: 403, code: "OPERATOR_MUTATION_ORIGIN_REFUSED", message: "refused" });
const conflict = (title: string, then: (page: Page) => Promise<void>, failReload = false): Story => scene(title, () => {
  let session = VALIDATED;
  return served(session, {
    intakeSession: async () => {
      if (failReload && session !== VALIDATED) throw new Error("Synthetic reload failure.");
      return session;
    },
    executeCommand: async request => {
      session = intakeSession("validated", { expectedVersion: 9 });
      return answer({ state: "conflict", currentVersion: session.expectedVersion, message: "The session changed." })(request);
    },
  });
}, VALIDATED.intakeSessionId, { then });

const PROBLEM = {
  rejected: validate("Check rows refused by the server", { executeCommand: answer({ state: "rejected", code: "invalid-state", message: "The session cannot be validated now." }) }),
  "confirmation-required": validate("Check rows asking for confirmation", {
    executeCommand: answer({ state: "confirmation-required", warningDigest: "a".repeat(64), message: "Confirm the repeat warning." }),
  }),
  conflict: conflict("Check rows on a session that changed", page => press(page, "Check rows again")),
  "not-sent": validate("Check rows the dashboard refused to send", { executeCommand: async () => { throw refusedBeforeSending; } }),
  "lost-reply": validate("Check rows whose answer never arrived", { executeCommand: async () => { throw new Error("offline"); } }),
  unverified: validate("Check rows answered for a different step", {
    executeCommand: async () => CommandResultSchema.parse({ state: "rejected", commandId: COMMAND, code: "invalid-state", message: "Other step." }),
  }),
} satisfies Record<CommandProblem["kind"], Story>;

const RELOAD = {
  failed: conflict("Reload could not read the latest session", async page => {
    await press(page, "Check rows again");
    await press(page, "Reload the session");
    await page.getByRole("button", { name: "Retry reading the session" }).waitFor();
  }, true),
};

type IntakeCommand = "confirm-intake-mapping" | "correct-intake-row" | "exclude-intake-row" | "inspect-intake" | "enqueue-intake-manifest";
const MAPPING_LAYOUT = MAPPING;
const driven = (command: IntakeCommand, extra: Partial<DashboardClient>): Story => {
  const mapping = { confirm: (page: Page) => page.getByRole("button", { name: /^Use .* for /u }).first().click() };
  const fix = (page: Page) => correct(page, "10873698");
  const exclude = async (page: Page) => {
    await page.getByRole("button", { name: /^Exclude row /u }).first().click();
    await page.getByRole("textbox", { name: "Reason" }).fill("duplicate export line");
    await press(page, "Exclude");
  };
  const inspect = async (page: Page) => {
    await page.getByRole("combobox", { name: "Header row" }).click();
    await page.getByRole("option").nth(1).click();
    await press(page, "Change");
  };
  const enqueue = async (page: Page) => {
    await tab(page, "Start");
    await page.getByRole("checkbox", { name: "I confirm this reviewed plan" }).check();
    await page.getByRole("button", { name: /^Start \d+ runs?$/u }).click();
  };
  const plays = { "confirm-intake-mapping": mapping.confirm, "correct-intake-row": fix, "exclude-intake-row": exclude, "inspect-intake": inspect, "enqueue-intake-manifest": enqueue } as const;
  const session = command === "enqueue-intake-manifest" ? CLEAN : command === "confirm-intake-mapping" || command === "inspect-intake" ? MAPPING_LAYOUT : VALIDATED;
  return scene(`${command} sent`, () => served(session, extra), session.intakeSessionId, { then: plays[command] });
};
const rejected = (command: IntakeCommand): Story => driven(command, { executeCommand: answer({ state: "rejected", code: "invalid-state", message: "The session cannot take that now." }) });
const waiting = (command: IntakeCommand): Story => driven(command, { executeCommand: never });
const PENDING = {
  validate: validate("Check rows sent, waiting on the answer", { executeCommand: never }),
  "confirm-intake-mapping": waiting("confirm-intake-mapping"), "correct-intake-row": waiting("correct-intake-row"), "exclude-intake-row": waiting("exclude-intake-row"),
  "inspect-intake": waiting("inspect-intake"), "enqueue-intake-manifest": waiting("enqueue-intake-manifest"),
} satisfies Record<IntakeCommand | "validate", Story>;
const COMMAND_REFUSED = {
  "confirm-intake-mapping": rejected("confirm-intake-mapping"), "correct-intake-row": rejected("correct-intake-row"), "exclude-intake-row": rejected("exclude-intake-row"),
  "inspect-intake": rejected("inspect-intake"), "enqueue-intake-manifest": rejected("enqueue-intake-manifest"),
} satisfies Record<IntakeCommand, Story>;

export const INTAKE_STORIES = defineSurface("intake", {
  resource: RESOURCE, session: SESSION, step: STEP, rows: ROWS,
  rerun: RERUN, problem: PROBLEM, reload: RELOAD, pending: PENDING, refused: COMMAND_REFUSED
});
