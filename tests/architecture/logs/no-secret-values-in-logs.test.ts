import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "vitest";
import {
  auditCountAllowlist,
  gitVisibleFiles,
  REPO_ROOT,
  type CountAllowlist,
} from "../support/helpers/guard-files.js";
import { findSecretInterpolations, isSensitiveBindingName } from "./helpers/log-secret-scanner.js";

let currentRebuildSources: readonly string[] | undefined;
let currentRebuildViolations: readonly string[] | undefined;

function rebuildSources(): readonly string[] {
  currentRebuildSources ??= gitVisibleFiles(["src"]).filter((path) => /\.[cm]?[jt]sx?$/.test(path));
  return currentRebuildSources;
}

function rebuildViolations(): readonly string[] {
  currentRebuildViolations ??= rebuildSources().flatMap((path) =>
    findSecretInterpolations(path, readFileSync(join(REPO_ROOT, path), "utf8")));
  return currentRebuildViolations;
}

/** file (relative to repo root) -> { count, reason }; empty = no reviewed exception. */
const ALLOWLIST: CountAllowlist = {};

describe("no secret values in logs", () => {
  it("follows canonical debug writer factories, aliases and destructured emitters", () => {
    const source = [
      'import { createDebugEventWriter as make } from "../backend/logs/debug-events.js";',
      'export function leak(eid: string, password: string) {',
      '  const writer = make({}); const alias = writer; const { emit } = alias;',
      '  alias.emit({ correlationId: eid });',
      '  emit({ message: password });',
      '  make({}).emit({ message: password });',
      '}',
    ].join("\n");
    assert.equal(findSecretInterpolations("src/core/debug-factory-leak.ts", source).length, 3);
  });
  it("rejects credential and person values at debug and client report call sites", () => {
    const source = [
      "export function leak(password: string, eid: string, employeeName: string) {",
      "  debugEvents.emit({ message: password });",
      "  deps.debugEvents.emit({ correlationId: eid });",
      "  client.reportError({ message: employeeName });",
      "}",
    ].join("\n");
    assert.equal(findSecretInterpolations("src/core/debug-leak.ts", source).length, 3);
    assert.deepEqual(findSecretInterpolations("src/core/debug-safe.ts",
      'debugEvents.emit({ category: "worker", phase: "failed", reason: "worker-failed", correlationId: runId });'), []);
  });
  it("scans a non-vacuous rebuild tree that actually contains interpolated diagnostics", () => {
    const files = rebuildSources();
    assert.equal(files.length > 0, true, "src resolved zero scannable source files");


    const templates = files.filter((path) =>
      readFileSync(join(REPO_ROOT, path), "utf8").includes("${"));
    assert.equal(templates.includes("src/models/config/secrets.ts"), true);
    assert.equal(templates.length > 1, true);
  });

  it("recognizes the exact local display symbol while refusing impostors and shadowed callbacks", () => {
    const path = "src/core/local-display.ts";
    const source = [
      'import { directIdentifierDisplay as display } from "../rules/redaction/redaction.js";',
      'export function explain(eid: string) { throw new Error(`subject ${display(eid)}`); }',
    ].join("\n");
    assert.deepEqual(findSecretInterpolations(path, source), []);
    assert.ok(findSecretInterpolations(path, source.replace("../rules/redaction/redaction.js", "../domain/impostor.js")).length > 0);
    assert.ok(findSecretInterpolations(path, source.replace("explain(eid: string)", "explain(eid: string, display: (value: string) => string)")).length > 0);
    assert.ok(findSecretInterpolations(path, 'export function explain(password: string) { throw new Error(`secret ${password}`); }').length > 0);
  });

  it("keeps every rebuild diagnostic free of credential-named interpolation", () => {
    assert.deepEqual(rebuildViolations(), []);
  });

  it("keeps the reviewed allowlist shrink-only and non-stale", () => {
    const counts = new Map<string, number>();
    for (const violation of rebuildViolations()) {
      const file = violation.slice(0, violation.indexOf(":"));
      counts.set(file, (counts.get(file) ?? 0) + 1);
    }
    assert.deepEqual(
      auditCountAllowlist(counts, ALLOWLIST, {
        unallowlisted: (file, count) => `${file}: ${String(count)} credential-named interpolation(s); pass a classified field to the redaction contract instead.`,
        changed: (file, expected, actual) => `${file}: allowlisted ${String(expected)} interpolation(s) but found ${String(actual)}.`,
        stale: (file, expected) => `${file}: allowlist claims ${String(expected)} interpolation(s) but none remain; drop the entry.`,
      }),
      [],
    );
  });

  it("flags templates, person-secret values, property reads, and bare diagnostic arguments", () => {
    const violations = findSecretInterpolations("src/core/leak.ts", [
      "declare const log: { info(message: unknown): void };",
      "export function leak(password: string, employeeName: string, timekeeperName: string,",
      "  employeeNameSecretValue: string, timekeeperNameSecretValue: string,",
      "  auth: { apiKey: string; secretValue: string }) {",
      "  log.info(`login as ${password}`);",
      "  log.info(`employee ${employeeName}`);",
      "  log.info(`timekeeper ${timekeeperName}`);",
      "  log.info(`employee ${employeeNameSecretValue}`);",
      "  log.info(`timekeeper ${timekeeperNameSecretValue}`);",
      "  log.info(`key ${auth.apiKey}`);",
      '  log.info(`state ${auth["secretValue"]}`);',
      "  log.info(password);",
      "  console.error(auth.apiKey);",
      "  throw new Error(`could not authenticate with ${password}`);",
      "}",
    ].join("\n"));
    assert.equal(violations.length, 10, violations.join("\n"));
    assert.equal(violations.filter((violation) => violation.includes("template interpolates")).length, 8);
    assert.equal(violations.filter((violation) => violation.includes("diagnostic sink receives")).length, 2);
  });

  it("flags the closed EID binding family in templates and diagnostic arguments", () => {
    const eidBindings = [
      "eid",
      "emplId",
      "documentEid",
      "documentEidText",
      "documentEidValue",
      "employeeId",
      "employeeEid",
      "approvedEmplId",
      "bindingEid",
      "candidateEids",
      "crmEid",
      "datesObservedEid",
      "displayedEid",
      "expectedEid",
      "fullEid",
      "matchedEid",
      "nameSearchEid",
      "observedEid",
      "observedEmployeeId",
      "outputEid",
      "parsedEid",
      "ppsEid",
      "queriedEid",
      "rawEid",
      "recordObservedEid",
      "rowEid",
      "sweepSubjectEmplId",
      "unreadableEid",
      "eidSuffix",
    ] as const;
    for (const binding of eidBindings) assert.equal(isSensitiveBindingName(binding), true, binding);

    const violations = findSecretInterpolations("src/core/eid-leak.ts", [
      "declare const log: { info(message: unknown): void };",
      "export function leak(eid: string, input: { emplId: string; documentEid: string; employeeId: string; candidateEids: string[]; observedEmployeeId: string }) {",
      "  log.info(`subject ${eid}`);",
      "  throw new Error(`expected ${input.emplId}; document ${input.documentEid}`);",
      "  console.error(input.employeeId);",
      "  log.info(`candidates ${input.candidateEids.join(\", \")}`);",
      "  log.info(`observed ${input.observedEmployeeId}`);",
      "  log.info(`conditional ${eid.length === 8 ? eid : \"\"}`);",
      "  log.info(`coerced ${String(input.emplId)}`);",
      "}",
    ].join("\n"));
    assert.equal(violations.length, 8, violations.join("\n"));
  });

  it("flags person values in a member logger's fields", () => {
    const violations = findSecretInterpolations("src/core/field-leak.ts", [
      "declare const deps: { log: { info(message: string, fields?: object): void } };",
      "export function leak(ctx: typeof deps, output: { method: string; candidateEids: string[] }) {",
      '  ctx.log.info("Identity cross-check", { method: output.method, candidateEids: output.candidateEids.join(", ") });',
      '  deps.log.warn("Identity cross-check", { eids: output.candidateEids });',
      '  ctx.log.info("Identity cross-check", { method: output.method, candidates: output.candidateEids.length });',
      "}",
    ].join("\n"));
    assert.equal(violations.length, 2, violations.join("\n"));
  });

  it("exempts only a canonical imported redaction helper, including an import alias", () => {
    assert.deepEqual(findSecretInterpolations("src/core/safe.ts", [
      'import { directIdentifierDigestReference as safeReference } from "../rules/redaction/redaction.js";',
      "export function safe(eid: string) {",
      "  throw new Error(`subject ${safeReference(eid)}`);",
      "}",
    ].join("\n")), []);

    const localSpoof = findSecretInterpolations("src/core/spoof.ts", [
      "function directIdentifierDigestReference(value: string): string { return value; }",
      "export function leak(eid: string) {",
      "  throw new Error(`subject ${directIdentifierDigestReference(eid)}`);",
      "}",
    ].join("\n"));
    assert.equal(localSpoof.length, 1, localSpoof.join("\n"));

    const shadowedImport = findSecretInterpolations("src/core/shadow.ts", [
      'import { directIdentifierDigestReference as safeReference } from "../rules/redaction/redaction.js";',
      "export function leak(eid: string, safeReference: (value: string) => string) {",
      "  throw new Error(`subject ${safeReference(eid)}`);",
      "}",
    ].join("\n"));
    assert.equal(shadowedImport.length, 1, shadowedImport.join("\n"));

    const mixedScopes = findSecretInterpolations("src/core/mixed-scopes.ts", [
      'import { directIdentifierDigestReference as safeReference } from "../rules/redaction/redaction.js";',
      "export function safe(eid: string) {",
      "  throw new Error(`subject ${safeReference(eid)}`);",
      "}",
      "export function leak(eid: string, safeReference: (value: string) => string) {",
      "  throw new Error(`subject ${safeReference(eid)}`);",
      "}",
    ].join("\n"));
    assert.equal(mixedScopes.length, 1, mixedScopes.join("\n"));
  });

  it("exempts only a descriptor presentation callback's direct return expression", () => {
    assert.deepEqual(findSecretInterpolations("src/workflows/example/descriptor.ts", [
      'import { defineWorkflowDescriptor } from "../../workflow-kit/workflow.js";',
      "export const descriptor = defineWorkflowDescriptor({",
      "  presentation: {",
      "    title: (input: { emplId: string }) => `EID ${input.emplId}` ,",
      "    subtitle: (input: { eid: string; show: boolean }) => (input.show ? `EID ${input.eid}` : undefined),",
      "  },",
      "});",
    ].join("\n")), []);

    assert.deepEqual(findSecretInterpolations("src/workflows/example/workflow.ts", [
      'import { defineWorkflow } from "../../workflow-kit/workflow-definition.js";',
      "export const workflow = defineWorkflow({",
      "  presentation: {",
      "    title: (input: { emplId: string }) => `EID ${input.emplId}` ,",
      "    subtitle: (input: { eid: string }) => `EID ${input.eid}` ,",
      "  },",
      "});",
    ].join("\n")), []);

    const violations = findSecretInterpolations("src/workflows/example/descriptor.ts", [
      'import { defineWorkflowDescriptor } from "../../workflow-kit/workflow.js";',
      "export const descriptor = defineWorkflowDescriptor({",
      "  presentation: {",
      "    title: (input: { emplId: string }) => {",
      "      const diagnostic = `unexpected ${input.emplId}`;",
      "      return diagnostic;",
      "    },",
      "    subtitle: (input: { eid: string }) => [input.eid].map((eid) => `nested ${eid}`).join(\"\"),",
      "  },",
      "});",
    ].join("\n"));
    assert.equal(violations.length, 2, violations.join("\n"));

    const lookalike = findSecretInterpolations("src/workflows/example/descriptor.ts", [
      "export const descriptor = {",
      "  presentation: { title: (input: { emplId: string }) => `EID ${input.emplId}` },",
      "};",
    ].join("\n"));
    assert.equal(lookalike.length, 1, lookalike.join("\n"));

    const shadowedFactory = findSecretInterpolations("src/workflows/example/descriptor.ts", [
      'import { defineWorkflowDescriptor as defineDescriptor } from "../../workflow-kit/workflow.js";',
      "export function spoof(defineDescriptor: (value: unknown) => unknown, emplId: string) {",
      "  return defineDescriptor({ presentation: { title: () => `EID ${emplId}` } });",
      "}",
    ].join("\n"));
    assert.equal(shadowedFactory.length, 1, shadowedFactory.join("\n"));
  });

  it("exempts a durable match key only on the canonical descriptor identity argument", () => {
    assert.deepEqual(findSecretInterpolations("src/workflows/example/descriptor.ts", [
      'import { defineWorkflowDescriptor } from "../../workflow-kit/workflow.js";',
      "export const descriptor = defineWorkflowDescriptor({",
      "  identity: { matchKey: (input: { emplId: string }) => `eid:${input.emplId}` },",
      "});",
    ].join("\n")), []);

    const lookalike = findSecretInterpolations("src/workflows/example/descriptor.ts", [
      "export const descriptor = {",
      "  identity: { matchKey: (input: { emplId: string }) => `eid:${input.emplId}` },",
      "};",
    ].join("\n"));
    assert.equal(lookalike.length, 1, lookalike.join("\n"));
  });

  it("recognizes only direct presentation and identity returns in canonical step proof recipes", () => {
    const path = "src/workflows/example/steps/read/step.ts";
    const source = [
      'import { defineStep as step } from "../../../../workflow-kit/workflow-definition.js";',
      "export const definition = step({ group, proof: { build: () => ({",
      "  identity: { matchKey: (input: { emplId: string }) => `eid:${input.emplId}` },",
      "  presentation: { title: (input: { employeeName: string }) => `${input.employeeName}` },",
      "}) } });",
    ].join("\n");
    assert.deepEqual(findSecretInterpolations(path, source), []);
    const spoofed = source.replace("../../../../workflow-kit/workflow-definition.js", "../../../../domain/impostor.js");
    assert.equal(findSecretInterpolations(path, spoofed).length, 2);
    assert.equal(findSecretInterpolations(path, source.replace("proof:", "other:")).length, 2);
    const shadowed = source.replace("export const definition", "function spoof(step: (value: unknown) => unknown) { const definition") + "\n}";
    assert.equal(findSecretInterpolations(path, shadowed).length, 2);
    const diagnostic = source.replace("=> `${input.employeeName}`", "=> { console.error(input.employeeName); return `${input.employeeName}`; }");
    assert.equal(findSecretInterpolations(path, diagnostic).length, 1);
    const local = source.replace("=> `${input.employeeName}`", "=> { const message = `${input.employeeName}`; return message; }");
    assert.equal(findSecretInterpolations(path, local).length, 1);
  });

  it("follows aliases into concatenation, join, Error, ctx.fail, and an aliased sink", () => {
    const violations = findSecretInterpolations("src/core/alias-leak.ts", [
      "export function leak(",
      "  eid: string, expectedName: string, candidateEids: string[],",
      "  ctx: { fail(code: string, message: string): never },",
      ") {",
      "  const alias = eid;",
      "  const renamed = alias;",
      "  const fail = ctx.fail;",
      '  const concatenated = "subject " + renamed;',
      '  const joined = candidateEids.join(", ");',
      "  new Error(expectedName);",
      "  new Error(concatenated);",
      "  new Error(joined);",
      "  Error(eid);",
      '  ctx.fail("subject-mismatch", renamed);',
      '  fail("subject-mismatch", expectedName);',
      "}",
    ].join("\n"));

    assert.equal(violations.length, 6, violations.join("\n"));
  });

  it("follows destructured and aliased console/logger methods through call, apply, and bind", () => {
    const violations = findSecretInterpolations("src/core/sink-method-leak.ts", [
      "declare const logger: { warn(message: unknown): void };",
      "export function leak(password: string) {",
      "  const { error: emit } = console;",
      "  const { warn } = logger;",
      "  const sink = console.info;",
      "  emit(password);",
      "  warn(password);",
      "  sink(password);",
      "  emit.call(console, password);",
      "  warn.apply(logger, [password]);",
      "  const bound = console.error.bind(console);",
      "  bound(password);",
      "  const aliasedBound = emit.bind(console);",
      "  aliasedBound(password);",
      "  const call = warn.call;",
      "  call(logger, password);",
      "}",
    ].join("\n"));

    assert.equal(violations.length, 8, violations.join("\n"));
  });

  it("follows diagnostic sinks through object and array packing and destructuring", () => {
    const violations = findSecretInterpolations("src/core/packed-sink-leak.ts", [
      "declare const logger: { warn(message: unknown): void };",
      "export function leak(password: string, runtimeKey: string) {",
      "  const payload = { emit: console.error };",
      "  const list = [logger.warn];",
      "  const { emit } = payload;",
      "  const [warn] = list;",
      "  payload.emit(password);",
      "  list[0](password);",
      "  emit(password);",
      "  warn(password);",
      "  payload[runtimeKey](password);",
      "  const dynamicPayload = { [runtimeKey]: console.error };",
      "  dynamicPayload.emit(password);",
      "  const ordinary = { emit: (value: unknown) => void value };",
      "  ordinary.emit(password);",
      "}",
    ].join("\n"));

    assert.equal(violations.length, 6, violations.join("\n"));
  });

  it("follows sensitive object payloads through direct, shorthand, computed, and spread forms", () => {
    const violations = findSecretInterpolations("src/core/object-property-leak.ts", [
      "declare const log: { info(message: unknown): void };",
      "export function leak(password: string) {",
      '  const envelope = { message: password, safe: "ok" };',
      '  const computedEnvelope = { ["message"]: password };',
      "  const shorthandEnvelope = { password };",
      "  const spreadEnvelope = { ...envelope };",
      "  const aliasedEnvelope = envelope;",
      "  const { message: diagnostic } = aliasedEnvelope;",
      "  log.info(envelope.message);",
      '  throw new Error(aliasedEnvelope["message"]);',
      "  console.error(diagnostic);",
      "  console.error({ message: password });",
      "  log.info(JSON.stringify({ message: password }));",
      '  console.error({ ["message"]: password });',
      "  console.error({ password });",
      "  console.error({ ...envelope });",
      "  console.error(computedEnvelope.message);",
      "  console.error(shorthandEnvelope);",
      "  console.error(spreadEnvelope);",
      "  log.info(envelope.safe);",
      "}",
    ].join("\n"));

    assert.equal(violations.length, 11, violations.join("\n"));
  });

  it("resolves aliased computed keys and fails closed on a dynamic read from a sensitive container", () => {
    const violations = findSecretInterpolations("src/core/computed-property-leak.ts", [
      "export function leak(password: string, runtimeKey: string) {",
      '  const envelope = { message: password, safe: "ok" };',
      '  const messageKey = "message";',
      '  const safeKey = "safe";',
      "  console.error(envelope[messageKey]);",
      "  console.error(envelope[safeKey]);",
      "  console.error(envelope[runtimeKey]);",
      "}",
    ].join("\n"));

    assert.equal(violations.length, 2, violations.join("\n"));
  });

  it("resolves aliased computed keys when sensitive containers are constructed", () => {
    const violations = findSecretInterpolations("src/core/computed-construction-leak.ts", [
      "export function leak(password: string, runtimeKey: string) {",
      '  const messageKey = "message";',
      '  const safeKey = "safe";',
      '  const envelope = { [messageKey]: password, [safeKey]: "ok" };',
      "  const dynamicEnvelope = { [runtimeKey]: password };",
      "  console.error(envelope[messageKey]);",
      "  console.error(envelope[safeKey]);",
      "  console.error(dynamicEnvelope.message);",
      "}",
    ].join("\n"));

    assert.equal(violations.length, 2, violations.join("\n"));
  });

  it("follows an authority-only natural key through a neutral alias into a diagnostic", () => {
    const violations = findSecretInterpolations("src/core/key-leak.ts", [
      "export function leak(idempotencyKey: string) {",
      "  const key = idempotencyKey;",
      "  throw new Error(`fenced ${key}`);",
      "}",
    ].join("\n"));

    assert.equal(violations.length, 1, violations.join("\n"));
  });

  it("follows assignment, function, destructuring, context, and Error aliases", () => {
    const violations = findSecretInterpolations("src/core/alias-families.ts", [
      "export function leak(",
      "  secretValue: string, targetEid: string, input: { personEid: string },",
      "  ctx: { fail(code: string, message: string): never },",
      ") {",
      "  const secretName = secretValue;",
      "  let assigned: string;",
      "  assigned = targetEid;",
      "  function currentIdentity() { return targetEid; }",
      "  const { personEid: destructured } = input;",
      "  const context = ctx;",
      "  const reject = context.fail;",
      "  const Failure = Error;",
      "  throw new Failure(`${secretName} ${assigned} ${currentIdentity()} ${destructured}`);",
      "  reject(\"identity-mismatch\", targetEid);",
      "}",
    ].join("\n"));

    assert.equal(violations.length, 5, violations.join("\n"));
  });

  it("detects structural EID and EMPLID families while retaining reviewed descriptors and predicates", () => {
    for (const binding of [
      "targetEid",
      "personEid",
      "currentEid",
      "targetEmplId",
      "currentEmployeeId",
    ]) assert.equal(isSensitiveBindingName(binding), true, binding);

    for (const binding of [
      "targetEidSchema",
      "personEidField",
      "currentEmplIdPath",
      "rowMatchesTerminationEid",
    ]) assert.equal(isSensitiveBindingName(binding), false, binding);
  });

  it("resolves canonical sanitizer and descriptor-factory aliases by provenance", () => {
    assert.deepEqual(findSecretInterpolations("src/workflows/example/descriptor.ts", [
      'import { defineWorkflowDescriptor } from "../../workflow-kit/workflow.js";',
      'import { directIdentifierDigestReference } from "../../rules/redaction/redaction.js";',
      "const descriptorFactory = defineWorkflowDescriptor;",
      "const safeReference = directIdentifierDigestReference;",
      "export const descriptor = descriptorFactory({",
      "  identity: { matchKey: (input: { targetEid: string }) => `eid:${input.targetEid}` },",
      "  presentation: { title: (input: { personEid: string }) => `EID ${input.personEid}` },",
      "});",
      "export function safe(currentEid: string) {",
      "  throw new Error(`subject ${safeReference(currentEid)}`);",
      "}",
    ].join("\n")), []);

    const spoofed = findSecretInterpolations("src/workflows/example/spoofed.ts", [
      "const descriptorFactory = (value: unknown) => value;",
      "const safeReference = (value: string) => value;",
      "export const descriptor = descriptorFactory({",
      "  identity: { matchKey: (input: { targetEid: string }) => `eid:${input.targetEid}` },",
      "});",
      "export function leak(personEid: string) {",
      "  throw new Error(`subject ${safeReference(personEid)}`);",
      "}",
    ].join("\n"));
    assert.equal(spoofed.length, 2, spoofed.join("\n"));
  });

  it("permits descriptor names that identify a credential without carrying it", () => {
    assert.deepEqual(findSecretInterpolations("src/domain/ok.ts", [
      "declare const log: { info(message: unknown): void };",
      "export function report(spec: { env: string; secretName: string }, credentialPath: string, tokenCount: number) {",
      "  log.info(`missing ${spec.secretName} (${spec.env})`);",
      "  log.info(`credential file ${credentialPath}; ${String(tokenCount)} entries`);",
      "}",
    ].join("\n")), []);

    assert.equal(isSensitiveBindingName("secretName"), false);
    assert.equal(isSensitiveBindingName("credentialPath"), false);
    assert.equal(isSensitiveBindingName("credentialDependencyId"), false);
    assert.equal(isSensitiveBindingName("secretFamily"), false);
    // Value-carrying names that merely LOOK structural stay sensitive.
    assert.equal(isSensitiveBindingName("apiKeys"), true);
    assert.equal(isSensitiveBindingName("secretKey"), true);
    assert.equal(isSensitiveBindingName("privateKey"), true);
    assert.equal(isSensitiveBindingName("UCPATH_PASSWORD"), true);
    assert.equal(isSensitiveBindingName("storageState"), true);
    assert.equal(isSensitiveBindingName("employeeName"), true);
    assert.equal(isSensitiveBindingName("timekeeperName"), true);
    assert.equal(isSensitiveBindingName("employeeNameSecretValue"), true);
    assert.equal(isSensitiveBindingName("timekeeperNameSecretValue"), true);
    assert.equal(isSensitiveBindingName("eidSchema"), false);
    assert.equal(isSensitiveBindingName("rowMatchesTerminationEid"), false);
    assert.equal(isSensitiveBindingName("runId"), false);
  });

  it("treats a loop variable drawn from a descriptor collection as a descriptor", () => {
    assert.deepEqual(findSecretInterpolations("src/domain/ok.ts", [
      "export function audit(dependency: { secretNames?: string[]; secretFiles?: string[] }) {",
      "  const violations: string[] = [];",
      "  for (const secret of dependency.secretNames ?? []) violations.push(`cannot own ${secret}`);",
      "  for (const secretFile of dependency.secretFiles ?? []) violations.push(`cannot own ${secretFile}`);",
      "  return violations;",
      "}",
    ].join("\n")), []);


    assert.equal(findSecretInterpolations("src/domain/bad.ts", [
      "export function leak(pool: { apiKeys: string[] }) {",
      "  for (const secret of pool.apiKeys) console.log(`using ${secret}`);",
      "}",
    ].join("\n")).length, 1);
  });

  it("ignores source-shaped strings and comments", () => {
    assert.deepEqual(findSecretInterpolations("src/domain/ok.ts", [
      'export const doc = "log.info(`login as ${password}`)";',
      "// log.info(`login as ${password}`)",
      "export const plain = 'password';",
    ].join("\n")), []);
  });
});
