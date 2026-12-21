import type { Page } from "@playwright/test";
import { DashboardClientError } from "../../../../../../src/dashboard/client/errors.js";
import type { DashboardClient } from "../../../../../../src/dashboard/client/index.js";
import type { IntakeResource } from "../../../../../../src/dashboard/state/intake-wiring-adapter.js";
import { DashboardClientProvider } from "../../../../../../src/dashboard/state/client-context.js";
import { IntakeWorkspace } from "../../../../../../src/dashboard/surfaces/intake/intake.js";
import type { IntakeConfirmation } from "../../../../../../src/dashboard/surfaces/intake/intake-command-model.js";
import type { CommandProblem, IntakeTab } from "../../../../../../src/dashboard/surfaces/intake/intake-model.js";
import type { ManifestStage } from "../../../../../../src/dashboard/surfaces/intake/intake-stage-model.js";
import type { RerunStage } from "../../../../../../src/dashboard/surfaces/intake/intake-rerun-model.js";
import type { IntakeSessionWire } from "../../../../../../src/models/intake/wire.js";
import { CommandResultSchema, DashboardCommandRequestSchema, IntakeCommandRequestSchema } from "../../../../../../src/rules/commands/commands.js";
import { historicalIntakeReceipt, historicalIntakeSessions, historicalValidationSessions, LATER_INTAKE_CORRECTION, LATER_INTAKE_EXCLUSION, UNCHANGED_INTAKE_CORRECTION } from "../../../../fixtures/dashboard/fixture-intake-historical-confirmation.js";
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
const tab = (page: Page, name: string) => page.getByRole("tab", { name: new RegExp(`^${name}`, "u") }).click();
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
  title, render: () => <IntakeScene client={client()} sessionId={sessionId} />, ready: 'text="Spreadsheet intake"',
  play: async page => { await then?.(page); await page.mouse.move(0, 0); await startKeyboardAtTop(page); }, ...extra,
});
const MAPPING = intakeSession("mapping");
const VALIDATED = intakeSession("validated");
const of = (session: IntakeSessionWire, title: string, options?: Options) => scene(title, () => served(session), session.intakeSessionId, options);

const RESOURCE = {
  loading: scene("The session being read", () => runDialogClient({ intakeSession: never }), MAPPING.intakeSessionId, { extra: { slowFetch: { region: '[aria-label="Spreadsheet intake"]' } } }),
  failed: scene("A session that could not be read", () => runDialogClient({ intakeSession: async () => { throw new Error("read failed"); } }), MAPPING.intakeSessionId),
  loaded: of(MAPPING, "A session read, mapping open"),
} satisfies Record<IntakeResource["state"], Story>;

const SESSION = {
  mapping: of(MAPPING, "A file being mapped"),
  validated: of(VALIDATED, "A file validated, rejections to review"),
  enqueued: of(intakeSession("manifest"), "A file that already became runs", { then: page => tab(page, "Manifest") }),
  discarded: of(intakeSession("validated", { state: "discarded" }), "A session discarded"),
} satisfies Record<SessionState, Story>;

const TAB = {
  mapping: of(MAPPING, "Mapping tab", { then: page => tab(page, "Mapping") }),
  review: of(VALIDATED, "Review tab, rejections listed", { then: page => tab(page, "Review") }),
  manifest: of(VALIDATED, "Manifest tab before any run", { then: page => tab(page, "Manifest") }),
  rerun: of(VALIDATED, "Rerun diff tab", { then: page => tab(page, "Rerun diff") }),
} satisfies Record<IntakeTab, Story>;

const MANIFEST = {
  unavailable: of(intakeSession("mapping", { reservedManifestId: undefined }), "A manifest the session never reserved", { then: page => tab(page, "Manifest") }),
  reserved: of(VALIDATED, "A manifest reserved and not yet written", { then: page => tab(page, "Manifest") }),
  terminal: of(intakeSession("manifest"), "A manifest written", { then: page => tab(page, "Manifest") }),
} satisfies Record<ManifestStage["kind"], Story>;

const RERUN = {
  none: of(VALIDATED, "A file never run before", { then: page => tab(page, "Rerun diff") }),
  "same-plan": of(intakeSession("manifest"), "A file run before, nothing changed", { then: page => tab(page, "Rerun diff") }),
  changed: of(intakeSession("rerun"), "A file run before, mapping and rows changed", { then: page => tab(page, "Rerun diff") }),
} satisfies Record<RerunStage["kind"], Story>;

const answer = (reply: object) => async (request: unknown) =>
  CommandResultSchema.parse({ ...reply, commandId: DashboardCommandRequestSchema.parse(request).commandId });
const COMMAND = "3a000000-0000-4000-8000-0000000000bb";
const validate = (title: string, extra: Partial<DashboardClient>): Story => scene(title, () => served(VALIDATED, extra), VALIDATED.intakeSessionId, { then: page => press(page, "Re-validate") });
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
  rejected: validate("Validate refused by the server", { executeCommand: answer({ state: "rejected", code: "invalid-state", message: "The session cannot be validated now." }) }),
  "confirmation-required": validate("Validate asking for confirmation", {
    executeCommand: answer({ state: "confirmation-required", warningDigest: "a".repeat(64), message: "Confirm the repeat warning." }),
  }),
  conflict: conflict("Validate on a session that changed", page => press(page, "Re-validate")),
  "not-sent": validate("Validate the dashboard refused to send", { executeCommand: async () => { throw refusedBeforeSending; } }),
  "lost-reply": validate("Validate whose answer never arrived", { executeCommand: async () => { throw new Error("offline"); } }),
  unverified: validate("Validate answered for a different step", {
    executeCommand: async () => CommandResultSchema.parse({ state: "rejected", commandId: COMMAND, code: "invalid-state", message: "Other step." }),
  }),
} satisfies Record<CommandProblem["kind"], Story>;

const RELOAD = {
  failed: conflict("Reload could not read the latest session", async page => {
    await press(page, "Re-validate");
    await press(page, "Reload the session");
    await page.getByRole("button", { name: "Retry reading the session" }).waitFor();
  }, true),
};

type IntakeCommand = "confirm-intake-mapping" | "correct-intake-row" | "exclude-intake-row" | "inspect-intake" | "enqueue-intake-manifest";
const MAPPING_LAYOUT = MAPPING;
const CLEAN = intakeSession("validated", { validation: { ...(VALIDATED.validation as object), validRows: 7, unresolvedRows: [], rejected: [], excluded: [] }, reviewBinding: "b".repeat(64) });
const driven = (command: IntakeCommand, extra: Partial<DashboardClient>): Story => {
  const mapping = { confirm: (page: Page) => page.getByRole("button", { name: /^Use it: /u }).click() };
  const fix = async (page: Page) => {
    await tab(page, "Review");
    await page.getByRole("button", { name: /^Fix cell, row / }).first().click();
    await page.getByRole("textbox", { name: "Corrected value" }).fill("10873698");
    await press(page, "Save and recheck");
  };
  const exclude = async (page: Page) => { await tab(page, "Review"); await page.getByRole("button", { name: /^Exclude row / }).first().click();
    await page.getByRole("textbox", { name: "Reason" }).fill("duplicate export line"); await press(page, "Exclude with this reason"); };
  const inspect = async (page: Page) => { await page.getByRole("combobox", { name: "Header row" }).click(); await page.getByRole("option").nth(1).click(); await press(page, "Change it anyway"); };
  const enqueue = async (page: Page) => { await page.getByRole("switch", { name: "I confirm this reviewed plan" }).check(); await page.getByRole("button", { name: /^Start \d+ runs?$/u }).click(); };
  const plays = { "confirm-intake-mapping": mapping.confirm, "correct-intake-row": fix, "exclude-intake-row": exclude, "inspect-intake": inspect, "enqueue-intake-manifest": enqueue } as const;
  const session = command === "enqueue-intake-manifest" ? CLEAN : command === "confirm-intake-mapping" || command === "inspect-intake" ? MAPPING_LAYOUT : VALIDATED;
  return scene(`${command} sent`, () => served(session, extra), session.intakeSessionId, { then: plays[command] });
};
const rejected = (command: IntakeCommand): Story => driven(command, { executeCommand: answer({ state: "rejected", code: "invalid-state", message: "The session cannot take that now." }) });
const waiting = (command: IntakeCommand): Story => driven(command, { executeCommand: never });
const PENDING = {
  validate: validate("Validate sent, waiting on the answer", { executeCommand: never }),
  "confirm-intake-mapping": waiting("confirm-intake-mapping"), "correct-intake-row": waiting("correct-intake-row"), "exclude-intake-row": waiting("exclude-intake-row"),
  "inspect-intake": waiting("inspect-intake"), "enqueue-intake-manifest": waiting("enqueue-intake-manifest"),
} satisfies Record<IntakeCommand | "validate", Story>;
const COMMAND_REFUSED = {
  "confirm-intake-mapping": rejected("confirm-intake-mapping"), "correct-intake-row": rejected("correct-intake-row"), "exclude-intake-row": rejected("exclude-intake-row"),
  "inspect-intake": rejected("inspect-intake"), "enqueue-intake-manifest": rejected("enqueue-intake-manifest"),
} satisfies Record<IntakeCommand, Story>;

function historicalClient(accepted: boolean) {
  const { before, latest } = historicalIntakeSessions(accepted);
  let sent: ReturnType<typeof IntakeCommandRequestSchema.parse> | undefined;
  return served(before, {
    intakeSession: async () => sent === undefined ? before : latest,
    executeCommand: async request => {
      if (sent !== undefined) throw new Error("The scene allows one Intake command");
      sent = IntakeCommandRequestSchema.parse(request);
      throw new Error("Synthetic lost reply");
    },
    intakeCommandResult: async (sessionId, commandId) => {
      if (sent?.commandId !== commandId || sent.target.intakeSessionId !== sessionId) throw new Error("The scene checks the original command");
      return historicalIntakeReceipt(sent, accepted);
    },
  });
}

function historicalConfirmation(title: string, accepted: boolean): Story {
  return scene(title, () => historicalClient(accepted), VALIDATED.intakeSessionId, { then: async page => {
    if (accepted) {
      await page.getByRole("button", { name: /^Fix cell, row 3,/u }).click();
      await page.getByRole("textbox", { name: "Corrected value" }).fill(UNCHANGED_INTAKE_CORRECTION);
      await press(page, "Save and recheck");
    } else {
      await press(page, "Re-validate");
    }
    await tab(page, "Mapping");
    await page.getByRole("button", { name: "Check what happened", exact: true }).and(page.locator(":enabled")).press("Enter");
    await page.locator("[data-intake-status]").getByRole("status").getByText(title, { exact: true }).waitFor();
    await page.getByRole("button", { name: "Check what happened", exact: true }).waitFor({ state: "detached" });
    await page.getByRole("tab", { name: /^Mapping/u, selected: true }).and(page.locator(":focus-visible")).waitFor();
    if (!await page.getByRole("button", { name: /^Start \d+ runs?$/u }).isDisabled()) throw new Error("Check enabled Start");
    await tab(page, "Review");
    await page.locator('[aria-label="Corrected cells"]').getByText(LATER_INTAKE_CORRECTION).waitFor();
    await page.getByRole("button", { name: /^Fix cell, row /u }).first().and(page.locator(":enabled")).waitFor();
  } });
}

const HISTORICAL = {
  applied: historicalConfirmation("Earlier update confirmed", false),
  accepted: historicalConfirmation("Earlier step accepted without a change", true),
} satisfies Record<IntakeConfirmation, Story>;

function clearedValidationClient() {
  const { initial, validated, corrected } = historicalValidationSessions();
  let current = initial;
  let lost: ReturnType<typeof IntakeCommandRequestSchema.parse> | undefined;
  return served(initial, {
    intakeSession: async () => current,
    executeCommand: async request => {
      const sent = IntakeCommandRequestSchema.parse(request);
      if (sent.type !== "validate-intake" || lost !== undefined) throw new Error("The scene allows two validation commands");
      if (current === initial) {
        current = validated;
        return historicalIntakeReceipt(sent, false).result;
      }
      lost = sent;
      throw new Error("Synthetic lost reply");
    },
    intakeCommandResult: async (sessionId, commandId) => {
      if (lost?.commandId !== commandId || lost.target.intakeSessionId !== sessionId) throw new Error("The scene checks the original command");
      current = corrected;
      return historicalIntakeReceipt(lost, false);
    },
  });
}

async function waitForSavedRowDecisions(page: Page, stage: "Mapping" | "Review") {
  const panel = page.getByRole("tabpanel", { name: new RegExp(`^${stage}`, "u") });
  const { sourceRow, reason } = LATER_INTAKE_EXCLUSION;
  await panel.getByRole("region", { name: "Corrected cells" })
    .getByText(`row 2 · Employee ID (EID) → “${LATER_INTAKE_CORRECTION}”`, { exact: true }).waitFor();
  await panel.getByRole("region", { name: "Excluded rows" })
    .getByText(`row ${String(sourceRow)} — ${reason}`, { exact: true }).waitFor();
}

const CLEARED_VALIDATION = scene("Earlier validation confirmed after later row decisions", clearedValidationClient, VALIDATED.intakeSessionId, {
  then: async page => {
    await press(page, "Validate");
    await page.getByRole("tab", { name: /^Review/u, selected: true }).waitFor();
    await press(page, "Re-validate");
    await page.getByRole("button", { name: "Check what happened", exact: true }).and(page.locator(":enabled")).press("Enter");
    await page.locator("[data-intake-status]").getByRole("status").getByText("Earlier update confirmed", { exact: true }).waitFor();
    await page.getByRole("tab", { name: /^Mapping/u, selected: true }).and(page.locator(":focus-visible")).waitFor();
    await waitForSavedRowDecisions(page, "Mapping");
    await page.getByRole("button", { name: "Validate", exact: true }).and(page.locator(":enabled")).waitFor();
    if (!await page.getByRole("button", { name: "Start runs", exact: true }).isDisabled()) throw new Error("Check enabled Start");
    await tab(page, "Review");
    await waitForSavedRowDecisions(page, "Review");
  },
});

export const INTAKE_STORIES = defineSurface("intake", {
  resource: RESOURCE, session: SESSION, tab: TAB, manifest: MANIFEST,
  rerun: RERUN, problem: PROBLEM, reload: RELOAD, pending: PENDING, refused: COMMAND_REFUSED,
  historical: { ...HISTORICAL, "cleared-validation": CLEARED_VALIDATION },
});
