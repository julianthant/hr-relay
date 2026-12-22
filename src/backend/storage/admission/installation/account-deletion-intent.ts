import { randomUUID } from "node:crypto";
import { dirname } from "node:path";
import { z } from "zod";
import { canonicalJsonStringify } from "../../../../rules/validation/canonical-json.js";
import { readPrivateFile, removeExactPath, sameDirectory } from "../../configuration/credential-safe-file.js";
import { AssistantDisconnectSchema, type AssistantDisconnect } from "../../../../models/profiles/account-deletion-notice.js";
import { AccountDeletionSchema } from "../../maintenance/account-deletion.js";
import { accountDeletionIntentMaxBytes, AccountDeletionIntentSchema, type AccountDeletionAttempt,
  type InterruptedAccountDeletion } from "../../maintenance/interrupted-account-deletion.js";
import { fsyncPath, replacePrivateFile, writePrivateStage } from "../../private-path.js";
import { lstatMaybe } from "../process-root.js";
import { privateDirectory } from "./control-files.js";

export { AccountDeletionRefusedError } from "../../maintenance/account-deletion.js";
export { AccountDeletionIntentSchema, AccountDeletionIntentUnresolvedError, assertAccountDeletionIntentResolved } from "../../maintenance/interrupted-account-deletion.js";
export type { AccountDeletionAttempt } from "../../maintenance/interrupted-account-deletion.js";

type Intent = z.infer<typeof AccountDeletionIntentSchema>;

const activeAttempts = new Map<string, Readonly<{ intent: Intent; attempt: AccountDeletionAttempt }>>();
const publicationLimit = 100 * 1024 * 1024;
const publicationStage = (path: string) => `${path}.publication.stage`;
const progressStage = (path: string) => `${path}.account-deletion.tmp`;
const stageChanged = "account-deletion-publication-stage-changed";

export function hasAccountDeletionPublicationStage(path: string): boolean {
  return lstatMaybe(publicationStage(path)) !== undefined;
}

export function assertAccountDeletionPublicationClear(path: string): void {
  if (hasAccountDeletionPublicationStage(path) || lstatMaybe(progressStage(path))) throw new Error(stageChanged);
}

export function publishAccountDeletionRecord(path: string, value: unknown, assertSource: () => void): void {
  const stage = publicationStage(path), bytes = Buffer.from(canonicalJsonStringify(value));
  if (bytes.byteLength >= publicationLimit) throw new Error("account-deletion-plan-too-large");
  privateDirectory(dirname(path));
  assertAccountDeletionPublicationClear(path);
  assertSource();
  writePrivateStage(stage, bytes);
  assertSource();
  if (!readPublicationStage(stage).bytes.equals(bytes) || lstatMaybe(progressStage(path))) throw new Error(stageChanged);
  replacePrivateFile(stage, path);
  fsyncPath(dirname(path));
}

function readPublicationStage(path: string) {
  const file = readPrivateFile(path, { label: "erasure journal", maxBytes: publicationLimit });
  if (file === undefined) throw new Error(stageChanged);
  return file;
}

type StageContent = Readonly<{ state: "complete"; value: unknown } | { state: "cut-off" }>;

function parseStage(bytes: Buffer): StageContent {
  try { return { state: "complete", value: JSON.parse(bytes.toString("utf8")) as unknown }; }
  catch (error) {
    if (error instanceof SyntaxError) return { state: "cut-off" };
    throw error;
  }
}

const unknownOperation = "00000000-0000-0000-0000-000000000000";

export function isCutOffIntent(bytes: Buffer, fields: Pick<Intent, "installationId" | "profileId" | "confirmedEpoch"> & { operationId?: string }): boolean {
  const written = bytes.toString("latin1");
  return [undefined, ...AssistantDisconnectSchema.options].some(assistant => {
    const expected = canonicalJsonStringify({ schemaVersion: 1, phase: "intent", operationId: unknownOperation, ...fields, ...(assistant && { assistant }) });
    const start = expected.indexOf(unknownOperation);
    const seen = start < 0 ? written : written.slice(0, start) + written.slice(start, start + unknownOperation.length).replace(/[0-9a-f]/gu, "0")
      + written.slice(start + unknownOperation.length);
    return seen.length < expected.length && expected.startsWith(seen);
  });
}

function isCutOffPlan(bytes: Buffer, installationId: string): boolean {
  const head = Buffer.from(`{"browsers":{"installationId":${JSON.stringify(installationId)},`), length = Math.min(bytes.length, head.length);
  return bytes.subarray(0, length).equals(head.subarray(0, length));
}

type StageRecovery = Readonly<{ validate(value: unknown): void; isCutOff(bytes: Buffer): boolean }>;

export function retireAccountDeletionPublicationStage(path: string, { validate, isCutOff }: StageRecovery, assertHeld: () => void): void {
  const stage = publicationStage(path);
  assertHeld();
  if (lstatMaybe(progressStage(path))) throw new Error(stageChanged);
  const file = readPublicationStage(stage);
  const content = parseStage(file.bytes);
  if (content.state === "cut-off" ? !isCutOff(file.bytes) : !file.bytes.equals(Buffer.from(canonicalJsonStringify(content.value)))) throw new Error(stageChanged);
  if (content.state === "complete") validate(content.value);
  assertHeld();
  const current = readPublicationStage(stage);
  if (lstatMaybe(progressStage(path)) || !sameDirectory(file.identity, current.identity) || !current.bytes.equals(file.bytes)) throw new Error(stageChanged);
  removeExactPath(stage, file.identity, false, stageChanged);
  fsyncPath(dirname(path));
}

function ownIntent(path: string, intent: Intent, assertOwner: () => void): AccountDeletionAttempt {
  let current = intent;
  const attempt: AccountDeletionAttempt = Object.freeze({
    operationId: intent.operationId,
    recordAssistant(assistant: AssistantDisconnect) {
      const assertSource = () => {
        assertOwner();
        if (activeAttempts.get(path)?.attempt !== attempt || !intentMatches(path, current)) throw new Error("account-deletion-intent-changed");
      };
      const next = AccountDeletionIntentSchema.parse({ ...current, assistant });
      publishAccountDeletionRecord(path, next, assertSource);
      current = next;
      activeAttempts.set(path, { intent: next, attempt });
    },
    release() {
      if (activeAttempts.get(path)?.attempt === attempt) activeAttempts.delete(path);
    },
  });
  activeAttempts.set(path, { intent, attempt });
  return attempt;
}

function removeInterruptedStage(path: string, intent: Intent): void {
  const stage = publicationStage(path);
  if (lstatMaybe(stage) === undefined) return;
  const { bytes, identity } = readPublicationStage(stage);
  const content = parseStage(bytes), { installationId, operationId, profileId, confirmedEpoch } = intent;
  const owned = content.state === "complete" ? z.union([AccountDeletionSchema, AccountDeletionIntentSchema]).safeParse(content.value).data : undefined;
  if (content.state === "cut-off" ? !isCutOffPlan(bytes, installationId) && !isCutOffIntent(bytes, { installationId, operationId, profileId, confirmedEpoch })
    : owned?.operationId !== operationId || owned.installationId !== installationId || owned.profileId !== profileId) throw new Error(stageChanged);
  removeExactPath(stage, identity, false, stageChanged);
  fsyncPath(dirname(path));
}

export function resumeAccountDeletionIntent(path: string, assertHeld: () => void): InterruptedAccountDeletion | undefined {
  const intent = readAccountDeletionIntent(path);
  if (intent === undefined) return undefined;
  const unpublished = () => intentMatches(path, intent) && lstatMaybe(progressStage(path)) === undefined;
  assertHeld();
  if (!unpublished()) throw new Error(stageChanged);
  removeInterruptedStage(path, intent);
  const attempt = ownIntent(path, intent, assertHeld);
  return Object.freeze({ intent, attempt, control: dirname(path), unpublished, discardStage: () => removeInterruptedStage(path, intent), retire(assertRetire: () => void) {
    assertRetire();
    if (!unpublished()) throw new Error("account-deletion-intent-changed");
    removeInterruptedStage(path, intent);
    const file = readPrivateFile(path, { label: "lock", maxBytes: accountDeletionIntentMaxBytes });
    if (file === undefined) throw new Error("account-deletion-intent-changed");
    assertRetire();
    removeExactPath(path, file.identity, false, "account-deletion-intent-changed");
    fsyncPath(dirname(path));
  } });
}

export function startAccountDeletionIntent(path: string, fields: Pick<Intent, "installationId" | "profileId" | "confirmedEpoch" | "assistant">,
  assertHeld: () => void, assertOwner: () => void): AccountDeletionAttempt {
  if (activeAttempts.has(path) || lstatMaybe(path)) throw new Error("account-deletion-pending");
  const intent = AccountDeletionIntentSchema.parse({ schemaVersion: 1, phase: "intent", operationId: randomUUID(), ...fields });
  publishAccountDeletionRecord(path, intent, () => {
    assertHeld();
    if (lstatMaybe(path)) throw new Error("account-deletion-pending");
  });
  return ownIntent(path, intent, assertOwner);
}

export function readAccountDeletionIntent(path: string): Intent | undefined {
  const file = lstatMaybe(path);
  if (file === undefined || file.size > accountDeletionIntentMaxBytes) return undefined;
  const source = readPrivateFile(path, { label: "lock", maxBytes: accountDeletionIntentMaxBytes });
  if (source === undefined) throw new Error("account-deletion-journal-changed");
  const parsed = AccountDeletionIntentSchema.safeParse(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(source.bytes)));
  return parsed.success ? parsed.data : undefined;
}

export function assertAccountDeletionAttempt(path: string, attempt: AccountDeletionAttempt, fields: Readonly<{
  installationId: string; profileId: string; epoch: number;
}>): void {
  const owner = activeAttempts.get(path);
  if (owner?.attempt !== attempt || owner.intent.installationId !== fields.installationId
    || owner.intent.profileId !== fields.profileId || owner.intent.confirmedEpoch + 1 !== fields.epoch
    || !intentMatches(path, owner.intent)) {
    throw new Error("account-deletion-intent-changed");
  }
}

function intentMatches(path: string, expected: Intent): boolean {
  const intent = readAccountDeletionIntent(path);
  return intent !== undefined && canonicalJsonStringify(intent) === canonicalJsonStringify(expected);
}
