// @vitest-environment jsdom
import assert from "node:assert/strict";
import { act } from "react";
import { afterEach, it } from "vitest";
import { createDashboardClient } from "../../../../src/dashboard/client/index.js";
import type { IntakeCommand, IntakeRequest, useIntakeCommands } from "../../../../src/dashboard/surfaces/intake/intake-command-model.js";
import { IntakeCommandResultWireSchema } from "../../../../src/models/dashboard/workbooks.js";
import type { IntakeSessionWire } from "../../../../src/models/intake/wire.js";
import { CommandResultSchema, IntakeCommandRequestSchema } from "../../../../src/rules/commands/commands.js";
import { createIntakeAuthority } from "../../../support/fixtures/dashboard/fixture-intake-authority.js";
import { capturedExecutor, mount, unmountRoot } from "../../../support/helpers/dashboard/intake-command-harness.js";
import { flush, mountIntakeWorkspace, unmountIntakeWorkspace } from "../../../support/helpers/dashboard/intake-workspace.js";

type Authority = Awaited<ReturnType<typeof createIntakeAuthority>>;
type Receipt = Extract<ReturnType<typeof IntakeCommandResultWireSchema.parse>, { state: "recorded" }>;
const authorities: Authority[] = [];
const correction = { type: "correct-intake-row", payload: { sourceRow: 2, field: "emplId", correctedValue: "10456712" } } satisfies IntakeCommand;

afterEach(async () => {
  await unmountRoot();
  await unmountIntakeWorkspace();
  for (const authority of authorities.splice(0)) await authority.close();
});

async function send(authority: Authority, session: IntakeSessionWire, type: string, payload?: unknown) {
  const reply = CommandResultSchema.parse(await (await authority.post(authority.request(session, type, payload))).json());
  assert.equal(reply.state, "applied");
  return authority.intake.read(session.intakeSessionId);
}

async function bind(authority: Authority, session: IntakeSessionWire, targetFieldId: string, column: number) {
  return send(authority, session, "confirm-intake-mapping", {
    targetFieldId, sourceColumnId: session.columns[column].sourceColumnId, headerFingerprint: session.headerFingerprint,
  });
}

async function priorManifest(authority: Authority) {
  let session = (await authority.upload()).session;
  session = await bind(authority, session, "emplId", 0);
  session = await bind(authority, session, "effectiveDate", 1);
  session = await send(authority, session, "exclude-intake-row", { sourceRow: 2, reason: "Synthetic invalid row" });
  session = await send(authority, session, "validate-intake");
  session = await send(authority, session, "enqueue-intake-manifest", { dryRun: false, reviewBinding: session.reviewBinding });
  assert.ok(session.intakeManifestId);
  authority.clock.advanceWall(1_000);
  return session.intakeManifestId;
}

async function receiptAt(authority: Authority, url: string): Promise<Receipt> {
  const receipt = IntakeCommandResultWireSchema.parse(await (await authority.app.request(url)).json());
  assert.ok(receipt.state === "recorded");
  return receipt;
}

it("releases an audited stale comparison to Reload and keeps edits locked through a failed read", async () => {
  const authority = await createIntakeAuthority(); authorities.push(authority);
  const comparisonManifestId = await priorManifest(authority);
  const firstView = (await authority.upload("Employee ID#,Effective Date,Dept\n10456712,07/01/2026,Housing\n")).session;
  let result: unknown;
  const workspace = await mountIntakeWorkspace(firstView, {
    nowIso: authority.clock.now().toISOString(),
    post: async request => {
      result = await (await authority.post(request)).json();
      throw new Error("lost response");
    },
    read: async (count, url) => {
      if (count === 3) throw new Error("reload failed");
      return authority.app.request(url);
    },
  });
  const latest = await bind(authority, firstView, "emplId", 0);
  const tab = [...workspace.host.querySelectorAll('[role="tab"]')].find(node => node.textContent === "Rerun diff");
  assert.ok(tab instanceof HTMLButtonElement);
  await flush(() => tab.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0 })));
  assert.equal(tab.getAttribute("aria-selected"), "true");
  const label = [...workspace.host.querySelectorAll("label")].find(value => value.textContent === "Earlier import manifest");
  const input = label?.control;
  assert.ok(input instanceof HTMLInputElement);
  await flush(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, comparisonManifestId);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await flush(() => workspace.button("Compare import").click());
  const sent = IntakeCommandRequestSchema.parse(workspace.calls[0]);
  assert.ok(sent.type === "inspect-intake");
  assert.deepEqual(sent.target, { intakeSessionId: firstView.intakeSessionId, expectedVersion: firstView.expectedVersion });
  assert.deepEqual(sent.payload, { comparisonManifestId });
  const reply = CommandResultSchema.parse(result);
  assert.ok(reply.state === "conflict");
  assert.equal(reply.currentVersion, latest.expectedVersion);
  assert.deepEqual(authority.database.authority.commandAudits.findByCommand(sent.commandId)?.versionChanges, []);
  const generation = authority.database.getMeta().authorityGeneration;
  await flush(() => workspace.button("Check what happened").click());
  const [sessionUrl, receiptUrl] = workspace.readUrls;
  assert.equal(receiptUrl, `${sessionUrl}/commands/${sent.commandId}`);
  assert.deepEqual(workspace.readUrls, [sessionUrl, receiptUrl]);
  const receipt = await receiptAt(authority, receiptUrl);
  assert.deepEqual(receipt, { state: "recorded", request: { ...sent, requestedAt: receipt.request.requestedAt }, result: reply, appliedVersion: null });
  assert.equal(workspace.host.textContent?.includes("Check what happened"), false);
  assert.equal(workspace.button("Compare import").disabled, true);
  await flush(() => workspace.button("Reload the session").click());
  assert.equal(workspace.button("Compare import").disabled, true);
  await flush(() => workspace.button("Retry reading the session").click());
  assert.equal(workspace.button("Compare import").disabled, false);
  assert.deepEqual(workspace.readUrls, [sessionUrl, receiptUrl, sessionUrl, sessionUrl]);
  assert.equal(workspace.calls.length, 1);
  assert.equal(workspace.enqueued, 0);
  assert.deepEqual(await authority.intake.read(firstView.intakeSessionId), latest);
  assert.equal(authority.database.getMeta().authorityGeneration, generation);
});

const proofModes = ["exact", "missing proof", "revision ahead", "wrong evaluation revision", "wrong target", "wrong correction"] as const;

function servedReceipt(mode: (typeof proofModes)[number], receipt: Receipt, latest: IntakeSessionWire) {
  assert.ok(receipt.result.state === "applied" && receipt.request.type === "correct-intake-row");
  switch (mode) {
    case "exact": return receipt;
    case "missing proof": return { ...receipt, noOpVersion: undefined };
    case "revision ahead": return { ...receipt, noOpVersion: latest.expectedVersion + 1 };
    case "wrong evaluation revision": return { ...receipt, noOpVersion: receipt.request.target.expectedVersion };
    case "wrong target": return { ...receipt, result: { ...receipt.result,
      affectedTargets: [{ family: "intake", intakeSessionId: latest.reservedManifestId }] } };
    case "wrong correction": return { ...receipt, request: { ...receipt.request, payload: { ...receipt.request.payload, correctedValue: "10998801" } } };
  }
}

it.each(proofModes)("checks a lost identical correction from a stale view with %s", async mode => {
  const authority = await createIntakeAuthority(); authorities.push(authority);
  const firstView = await bind(authority, (await authority.upload()).session, "emplId", 0);
  const staleView = await authority.intake.read(firstView.intakeSessionId);
  assert.deepEqual(firstView, staleView);
  assert.deepEqual(staleView.corrections, []);
  const latest = await send(authority, firstView, correction.type, correction.payload);
  assert.equal(latest.expectedVersion, staleView.expectedVersion + 1);
  assert.equal(latest.corrections[0]?.correctedValue, correction.payload.correctedValue);
  assert.ok(latest.reservedManifestId);
  const sent: IntakeRequest[] = [];
  const reads: string[] = [];
  const client = createDashboardClient({ baseUrl: "http://intake.test", fetchImpl: async (url, init) => {
    if (init?.method === "POST") {
      assert.ok(typeof init.body === "string");
      const request = IntakeCommandRequestSchema.parse(JSON.parse(init.body));
      sent.push(request);
      assert.equal(CommandResultSchema.parse(await (await authority.post(request)).json()).state, "applied");
      throw new Error("lost response");
    }
    reads.push(url);
    if (!url.includes("/commands/")) return authority.app.request(url);
    return Response.json(servedReceipt(mode, await receiptAt(authority, url), latest));
  } });
  let model!: ReturnType<typeof useIntakeCommands>;
  const adopted: IntakeSessionWire[] = [];
  await mount(client, value => { model = value; }, session => { adopted.push(session); }, { sessionId: staleView.intakeSessionId });
  await act(async () => model.issue(staleView, correction, "correct"));
  assert.ok(model.recovery);
  assert.equal(sent[0]?.target.expectedVersion, staleView.expectedVersion);
  assert.deepEqual(reads, []);
  assert.deepEqual(await authority.intake.read(staleView.intakeSessionId), latest);
  const generation = authority.database.getMeta().authorityGeneration;
  const sessionUrl = `http://intake.test/api/v1/intake/${staleView.intakeSessionId}`;
  const receiptUrl = `${sessionUrl}/commands/${sent[0].commandId}`;
  await act(async () => model.recovery?.retry());
  const confirmed = mode === "exact";
  assert.equal(capturedExecutor()?.retainedAttempts()[0]?.outcome?.kind, confirmed ? "confirmed" : "uncertain");
  assert.equal(model.recovery === null, confirmed);
  assert.equal(model.busy, !confirmed);
  assert.deepEqual(adopted, confirmed ? [latest] : []);
  assert.deepEqual(reads, mode === "wrong target" || mode === "wrong correction" ? [receiptUrl] : [receiptUrl, sessionUrl]);
  const receipt = await receiptAt(authority, receiptUrl);
  assert.deepEqual(receipt.request, { ...sent[0], requestedAt: receipt.request.requestedAt });
  assert.equal(receipt.appliedVersion, null);
  assert.equal(receipt.noOpVersion, latest.expectedVersion);
  assert.equal(sent.length, 1);
  assert.equal(authority.database.getMeta().authorityGeneration, generation);
  if (confirmed) authority.restart();
  assert.deepEqual(await receiptAt(authority, receiptUrl), receipt);
});
