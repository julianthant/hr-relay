import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "vitest";
import { z } from "zod";
import { canonicalJsonStringify } from "../../../src/rules/validation/canonical-json.js";
import { ClearRunHistoryRequestSchema, ClearRunHistoryResultSchema } from "../../../src/models/dashboard/run-history.js";
import { redactDiagnosticFields, redactValue } from "../../../src/rules/redaction/redaction.js";
import { NotificationTriggerEventSchema, projectNotificationTrigger } from "../../../src/rules/notifications/notification-triggers.js";
import { LedgerEntrySchema } from "../../../src/rules/runs/ledger.js";
import { LEDGER_OUTBOX_PAYLOAD, UUID_1, UUID_6 } from "../../support/fixtures/phase1c-contract-fixtures.js";
import { REPO_ROOT } from "../support/helpers/guard-files.js";
import { ALL_CANARY_NAMES, auditRedactedProducers, auditSurfaceOrigins, canariesIn, decidableLeaves, REDACTED_NAME_WAIVERS,
  REDACTION_CANARIES, REDACTION_SURFACES, redactedProducerSites, SURFACE_LEAF_ORIGINS, SURFACE_MODULE_DISPOSITIONS,
  scannedSurfaceModules, surfaceLeaves, UNIVERSAL_CANARY_NAMES, type RedactionSurface, type SurfaceLeafOrigin } from "./helpers/redaction-surface-audit.js";

import { checkDisplayOrigins, checkVersionNames, checkLoopbackOrigins, checkAssistantEgress, checkHistoryOrigins } from "./redaction-egress.js";
import { checkSettingsLeaves, checkSettingsClasses, checkDoctorLeaves, checkSurfaceMembership, checkDiagnostics, checkOperationLeaves, checkWorkbookBoundaries, checkWorkbookCustody } from "./redaction-custody.js";
import { MAXIMAL_FAILURE } from "../../support/fixtures/advisory-prompt-fixtures.js";
import { FailureRecordSchema } from "../../../src/models/trust/failure.js";
import { TRIGGER_EVENTS } from "./notification-trigger-events.js";

describe("redaction surface scan — the declaration audit", () => {
  it("keeps nullable booleans closed while retaining nullable text and open JSON origins", () => {
    assert.deepEqual(surfaceLeaves(z.strictObject({
      readback: z.boolean().nullable(),
      note: z.string().nullable(),
      payload: z.unknown(),
    })), [
      { path: "note", kind: "free-text" },
      { path: "payload", kind: "open-json" },
      { path: "readback", kind: "closed" },
    ]);
  });

  it("dispositions every free-text and open-JSON leaf of every registered surface", () => {
    const violations = auditSurfaceOrigins(REDACTION_SURFACES, SURFACE_LEAF_ORIGINS);
    assert.deepEqual(violations, [], `redaction surface audit:\n  ${violations.join("\n  ")}`);
  });

  it("audits the real history request/status/result as closed loopback surfaces", () => {
    const surfaces = [
      ["request/clear-run-history", ClearRunHistoryRequestSchema, ["commandId", "target.epoch", "target.profileId"]],
      ["wire/clear-run-history-result", ClearRunHistoryResultSchema, ["commandId", "deletedRuns", "reason", "state"]],
    ] as const;
    assert.equal(SURFACE_MODULE_DISPOSITIONS.find(entry => entry.module === "src/models/dashboard/run-history.ts")?.state, "audited");
    for (const [id, schema, paths] of surfaces) {
      const surface = REDACTION_SURFACES.find(candidate => candidate.id === id); assert.ok(surface);
      assert.equal(surface.schema, schema); assert.equal(surface.module, "src/models/dashboard/run-history.ts");
      assert.equal(surface.egress, "operator-loopback");
      assert.deepEqual(surfaceLeaves(schema), paths.map(path => ({path, kind: "closed"})));
      assert.deepEqual(decidableLeaves(schema), []);
      assert.deepEqual(SURFACE_LEAF_ORIGINS.filter(entry => entry.surface === id), []);
    }
    const confirmed = {commandId: UUID_1, target: {profileId: UUID_1, epoch: 1}};
    assert.deepEqual(ClearRunHistoryRequestSchema.parse(confirmed), confirmed);
    assert.equal(ClearRunHistoryRequestSchema.safeParse({commandId: UUID_1}).success, false);
    for (const epoch of [0, -1, 0.5, Infinity]) assert.equal(ClearRunHistoryRequestSchema.safeParse({...confirmed, target: {...confirmed.target, epoch}}).success, false);
    for (const value of [{state: "not-recorded", commandId: UUID_1}, {state: "cleared", commandId: UUID_1, deletedRuns: 3},
      ...["active-runs", "shared-checkpoint", "unresolved-write", "replay-divergent", "unavailable"].map(reason => ({state: "refused", commandId: UUID_1, reason}))]) {
      assert.deepEqual(ClearRunHistoryResultSchema.parse(value), value);
    }
    for (const count of [-1, 0.5, Infinity]) {
      assert.equal(ClearRunHistoryResultSchema.safeParse({state: "cleared", commandId: UUID_1, deletedRuns: count}).success, false);
    }
    for (const canary of Object.values(REDACTION_CANARIES)) {
      assert.equal(ClearRunHistoryRequestSchema.safeParse({...confirmed, commandId: canary}).success, false);
      assert.equal(ClearRunHistoryRequestSchema.safeParse({...confirmed, note: canary}).success, false);
      assert.equal(ClearRunHistoryRequestSchema.safeParse({...confirmed, target: {profileId: canary, epoch: 1}}).success, false);
      assert.equal(ClearRunHistoryResultSchema.safeParse({state: "refused", commandId: UUID_1, reason: canary}).success, false);
      assert.equal(ClearRunHistoryResultSchema.safeParse({state: "not-recorded", commandId: canary}).success, false);
      assert.equal(ClearRunHistoryResultSchema.safeParse({state: "cleared", commandId: UUID_1, deletedRuns: 0, note: canary}).success, false);
    }
  });

  for (const id of ["wire/run-detail-section", "wire/ocr-command-result"]) {
    it(`reviews every OCR leaf and refuses missing origins or foreign egress (${id})`, () => {
      const origins = SURFACE_LEAF_ORIGINS.filter(entry => entry.surface === id && (entry.path.includes(".ocr.") || id === "wire/ocr-command-result"));
      assert.equal(origins.length, id === "wire/ocr-command-result" ? 10 : 50);
      const surface = REDACTION_SURFACES.find(surface => surface.id === id); assert.ok(surface);
      assert.equal(surface.egress, "operator-loopback");
      const sameSurfaceOrigins = SURFACE_LEAF_ORIGINS.filter(candidate => candidate.surface === id);
      assert.deepEqual(auditSurfaceOrigins([surface], sameSurfaceOrigins), []);
      for (const entry of origins) {
        const missing = auditSurfaceOrigins([surface], sameSurfaceOrigins.filter(candidate => candidate !== entry));
        assert.equal(missing.length, 1);
        assert.ok(missing[0]?.includes(entry.path));
      }
      for (const egress of ["process-egress", "os-notification"] as const) {
        const foreign = auditSurfaceOrigins([{ ...surface, egress }], sameSurfaceOrigins);
        for (const entry of origins.filter(entry => entry.origin !== "repository-authored")) {
          assert.ok(foreign.some(problem => problem.includes(entry.path) && problem.includes("may not carry at all")));
        }
      }
    });
  }

  it("pins each current provenance and display origin and refuses captured addresses outside local custody", checkDisplayOrigins);

  it("limits operator-authored manual version names to their written local retention exception", checkVersionNames);

  it("covers the actual assistant and OCR loopback boundaries and rejects each missing origin", checkLoopbackOrigins);

  it("sends only the masked operator message and declared tool output leaves to ChatGPT", checkAssistantEgress);

  it("pins history, operator observations and definition text origins and rejects their omission", checkHistoryOrigins);

  it("dispositions every served settings leaf as closed-literal or identifier-free", checkSettingsLeaves);

  it("makes an omitted leaf, a wrong class, and an unreviewed class red", checkSettingsClasses);

  it("refuses every independently omitted doctor leaf", checkDoctorLeaves);

  it("audits a real surface rather than an empty set", checkSurfaceMembership);

  it("retains full supplied person identifiers in span/authority diagnostic messages", checkDiagnostics);

  it("holds exact membership for current operation, action, display and notification leaves", checkOperationLeaves);

  it("pins every workbook boundary and refuses omitted classifications or HR values leaving local custody", checkWorkbookBoundaries);

  it("keeps arbitrary workbook identities and operator reasons in local custody", checkWorkbookCustody);

  it("registers every surface-bearing module in both directions", () => {
    const scanned = scannedSurfaceModules();
    const declared = SURFACE_MODULE_DISPOSITIONS.map(({ module }) => module).sort();
    assert.deepEqual(
      declared,
      [...scanned].sort(),
      "every module that can declare a wire or durable surface needs a disposition; a new file "
      + "under src/models/dashboard (or a new entry in EXTRA_SURFACE_MODULES) is a whole surface "
      + "nobody reviewed",
    );
    for (const surface of REDACTION_SURFACES) {
      assert.ok(
        scanned.includes(surface.module),
        `${surface.id} names module ${surface.module}, which is outside the scanned set`,
      );
    }
  });

  it("refuses an undispositioned leaf, a refused origin, and a missing exception", () => {
    const leakyWire = z.strictObject({ ok: z.enum(["yes", "no"]), note: z.string().min(1) });
    const loopback: RedactionSurface = {
      id: "fixture/loopback",
      egress: "operator-loopback",
      module: "src/models/dashboard/run-detail.ts",
      schema: leakyWire,
    };
    const toast: RedactionSurface = {
      id: "fixture/toast",
      egress: "os-notification",
      module: "src/rules/notifications/notification-triggers.ts",
      schema: leakyWire,
    };
    const durable: RedactionSurface = {
      id: "fixture/durable",
      egress: "durable-authority",
      module: "src/models/trust/failure.ts",
      schema: leakyWire,
    };
    const declare = (surface: string, origin: SurfaceLeafOrigin["origin"], exception?: string): SurfaceLeafOrigin[] => [
      exception === undefined
        ? { surface, path: "note", origin }
        : { surface, path: "note", origin, exception },
    ];

    const undispositioned = auditSurfaceOrigins([loopback], []);
    assert.equal(undispositioned.length, 1, "an undispositioned free-text leaf must fail");
    assert.match(undispositioned[0] ?? "", /carries no declared origin/);

    const refused = auditSurfaceOrigins([toast], declare("fixture/toast", "captured-hr-value"));
    assert.equal(refused.length, 1, "a captured HR value on an OS toast must fail");
    assert.match(refused[0] ?? "", /may not carry at all/);

    const unexcepted = auditSurfaceOrigins([durable], declare("fixture/durable", "external-text"));
    assert.equal(unexcepted.length, 1, "durable external text must name the decision that admits it");
    assert.match(unexcepted[0] ?? "", /needs a written exception/);

    const excused = auditSurfaceOrigins(
      [durable],
      declare("fixture/durable", "external-text", "the exit-run fixture's thrown message, retained by D142 so the operator can see why"),
    );
    assert.deepEqual(excused, [], "a written exception admits the origin");

    const gratuitous = auditSurfaceOrigins(
      [loopback],
      declare("fixture/loopback", "repository-authored", "an exception nobody needed, which is how the real ones stop being read"),
    );
    assert.equal(gratuitous.length, 1, "an unnecessary exception must fail");

    const stale = auditSurfaceOrigins([loopback], [
      { surface: "fixture/loopback", path: "note", origin: "repository-authored" },
      { surface: "fixture/loopback", path: "gone", origin: "repository-authored" },
    ]);
    assert.equal(stale.length, 1, "a disposition for a leaf the surface no longer carries must fail");
    assert.match(stale[0] ?? "", /no longer carries/);

    const orphan = auditSurfaceOrigins([loopback], [
      { surface: "fixture/loopback", path: "note", origin: "repository-authored" },
      { surface: "fixture/absent", path: "note", origin: "repository-authored" },
    ]);
    assert.equal(orphan.length, 1, "a disposition naming no registered surface must fail");

    const closedOnly = auditSurfaceOrigins([{
      ...loopback,
      schema: z.strictObject({ ok: z.enum(["yes", "no"]), count: z.number().int() }),
    }], []);
    assert.deepEqual(closedOnly, [], "a surface of closed leaves needs no disposition at all");
  });

  it("holds a *Redacted field name to what its producer actually does", () => {
    const sites = redactedProducerSites(join(REPO_ROOT, "src"));
    const violations = auditRedactedProducers(sites);
    assert.deepEqual(violations, [], `unredacted *Redacted writes:\n  ${violations.join("\n  ")}`);
    assert.ok(
      sites.some(({ field }) => field === "valueRedacted"),
      "the scan must still be finding the sites it waives; a scanner that matched nothing would be "
      + "green for the wrong reason",
    );
    for (const waiver of REDACTED_NAME_WAIVERS) {
      assert.ok(
        sites.some(({ field }) => field === waiver.field),
        `${waiver.field} is waived but no longer written anywhere; drop the waiver`,
      );
    }
  });

  it("fires on a producer that fills a *Redacted field with a raw value", () => {
    const root = mkdtempSync(join(realpathSync(tmpdir()), "hrauto-redaction-fixture-"));
    roots.push(root);
    writeFileSync(join(root, "leaky-producer.ts"), [
      "export function failurePage(page: { url(): string; title(): string }) {",
      "  return {",
      "    urlRedacted: page.url(),",
      "    titleRedacted: page.title(),",
      "  };",
      "}",
      "",
    ].join("\n"));
    const violations = auditRedactedProducers(redactedProducerSites(root));
    assert.equal(violations.length, 2, "both raw writes must be reported");
    assert.match(violations[0] ?? "", /writes urlRedacted without a declared redaction/);

    writeFileSync(join(root, "leaky-producer.ts"), [
      "import { z } from \"zod\";",
      "export const PageSchema = z.strictObject({ urlRedacted: z.string().min(1) });",
      "",
    ].join("\n"));
    assert.deepEqual(
      auditRedactedProducers(redactedProducerSites(root)),
      [],
      "a zod declaration of the same field is not a producer",
    );
  });

  it("reads a redacted value as self-describing wherever it is embedded", () => {
    const receipt = REDACTION_SURFACES.find(({ id }) => id === "durable/evidence-receipt");
    assert.ok(receipt !== undefined);
    const kinds = surfaceLeaves(receipt.schema);
    assert.ok(
      kinds.some(({ path, kind }) => path === "input[].value" && kind === "declared-redacted"),
      "an embedded RedactedField must be read as declared-redacted, not decomposed",
    );

    const decoy = z.strictObject({
      value: z.strictObject({ state: z.string(), classification: z.string(), value: z.string() }),
    });
    assert.deepEqual(
      decidableLeaves(decoy).map(({ path }) => path),
      ["value.classification", "value.state", "value.value"],
      "a shape that merely resembles a redacted arm (no `transform`) must NOT be trusted",
    );
  });
});

const CANARY_FAILURE = FailureRecordSchema.parse({
  ...MAXIMAL_FAILURE,
  debug: { stack: `Error: ${REDACTION_CANARIES.cookie}`, causes: [`Cause: ${REDACTION_CANARIES.ssn}`], originalBytes: 0, omittedBytes: 0 },
  summary: `search failed for ${REDACTION_CANARIES.personName} (SSN ${REDACTION_CANARIES.ssn}, DOB ${REDACTION_CANARIES.dob})`,
  subject: {
    expected: {
      ...MAXIMAL_FAILURE.subject?.expected,
      displayRedacted: `EID ${REDACTION_CANARIES.emplId}`,
    },
    observed: {
      ...MAXIMAL_FAILURE.subject?.observed,
      displayRedacted: REDACTION_CANARIES.personName,
    },
    proofRef: MAXIMAL_FAILURE.subject?.proofRef,
  },
  page: {
    ...MAXIMAL_FAILURE.page,
    urlRedacted: `https://crm.ucsd.edu/search?ssn=${REDACTION_CANARIES.ssn}&${REDACTION_CANARIES.cookie}`,
    titleRedacted: `Results — ${REDACTION_CANARIES.personName}`,
  },
  causeChain: [
    {
      code: "SUBJECT_MISMATCH",
      summary: `expected ${REDACTION_CANARIES.personName} but read ${REDACTION_CANARIES.storageState}`,
      role: "primary",
      transient: false,
    },
    {
      code: "STALE_SESSION",
      summary: `the session cookie ${REDACTION_CANARIES.cookie} had expired`,
      role: "secondary",
      transient: true,
    },
  ],
  remediation: [
    { kind: "operator-action", message: `re-read ${REDACTION_CANARIES.credentialPath} and confirm ${REDACTION_CANARIES.personName}` },
    { kind: "configuration", message: `the key ${REDACTION_CANARIES.privateKey} did not load` },
  ],
});

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("redaction surface scan — the canary sweep (ref clock-config-secrets §6)", () => {
  it("plants a sentinel in every free-text leaf the failure record has", () => {
    assert.ok(CANARY_FAILURE.debug);
    assert.deepEqual(canariesIn(CANARY_FAILURE.debug.stack ?? ""), ["cookie"]);
    assert.deepEqual(canariesIn(CANARY_FAILURE.debug.causes.join("\n")), ["ssn"]);
    const planted = canariesIn(canonicalJsonStringify(CANARY_FAILURE));
    for (const name of ["personName", "ssn", "dob", "cookie", "storageState", "credentialPath", "privateKey", "emplId"] as const) {
      assert.ok(planted.includes(name), `the ${name} canary never reached the failure record`);
    }
  });

  it("leaves no notification arm where a captured value could be written", () => {
    const accepted: string[] = [];
    for (const event of TRIGGER_EVENTS) {
      const projected = projectNotificationTrigger(event);
      const leaked = canariesIn(`${projected.title}\n${projected.summary}\n${canonicalJsonStringify(projected.links)}`);
      assert.deepEqual(leaked, [], `the ${String(event.kind)} notification carried ${leaked.join(", ")}`);
      for (const key of Object.keys(event)) {
        if (key === "kind") continue;
        const poisoned = { ...event, [key]: REDACTION_CANARIES.personName };
        if (NotificationTriggerEventSchema.safeParse(poisoned).success) {
          accepted.push(`${String(event.kind)}.${key}`);
        }
      }
    }
    assert.deepEqual(
      accepted,
      [],
      `a notification trigger field accepted free text: ${accepted.join(", ")}`,
    );
  });

  it("keeps an undeclared value out of the durable ledger line", () => {
    const line = canonicalJsonStringify(LedgerEntrySchema.parse({ outboxId: UUID_6, seq: 1, payload: LEDGER_OUTBOX_PAYLOAD.entry }));
    assert.deepEqual(
      canariesIn(line, UNIVERSAL_CANARY_NAMES),
      [],
      "a filed-transaction record is a transaction fact, never a credential",
    );

    const smuggled = { ...LEDGER_OUTBOX_PAYLOAD.entry, operatorNote: REDACTION_CANARIES.ssn };
    assert.throws(
      () => LedgerEntrySchema.parse({ outboxId: UUID_6, seq: 2, payload: smuggled }),
      "an undeclared ledger field must be refused, not serialized",
    );
  });

  it("retains classified and unclassified diagnostic values", () => {
    const result = redactDiagnosticFields([
      { key: "pageState", classification: "safe-diagnostic", transform: "allow", value: "crm.person.results" },
      { key: "sessionCookie", classification: "secret", transform: "digest", value: REDACTION_CANARIES.cookie },
      { key: "credentialFile", classification: "credential-file", transform: "digest", value: REDACTION_CANARIES.credentialPath },
      { key: "candidateName", classification: "direct-identifier", transform: "last4", value: REDACTION_CANARIES.personName },
      { unclassified: REDACTION_CANARIES.ssn },
    ]);
    assert.deepEqual(canariesIn(canonicalJsonStringify(result)).toSorted(), ["cookie", "credentialPath", "personName", "ssn"]);
    assert.equal(result.fields.length, 4, "every classified field retains its original value");
    assert.equal(result.warnings.length, 1, "the unclassified field remains visible in a warning");
  });

  it("detects a planted sentinel when one really is present", () => {
    const allowed = redactValue("safe-diagnostic", "allow", REDACTION_CANARIES.ssn);
    assert.deepEqual(canariesIn(canonicalJsonStringify(allowed)), ["ssn"]);
    assert.deepEqual(
      canariesIn(`prefix ${REDACTION_CANARIES.password} suffix`),
      ["password"],
    );
    assert.deepEqual(canariesIn("nothing to see"), []);
    assert.equal(ALL_CANARY_NAMES.length, Object.keys(REDACTION_CANARIES).length);
  });
});
