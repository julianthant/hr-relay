import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { relative } from "node:path";
import ts from "typescript";
import { describe, it } from "vitest";
import { REPO_ROOT, walkFiles } from "../support/helpers/guard-files.js";

const COUNT_FIELDS = new Set(["monthCounts", "workflowCounts", "statusCounts"]);
const CALENDAR_SUMMARY = "src/backend/storage/sqlite/run-summaries.ts";
const MONTH_COUNTS_MERGE = "src/dashboard/client/subscriptions/month-counts.ts";
const DAY_READS = "src/backend/runs/projections/run-queue-projection/projection-day-reads.ts";
const DAY_BUILDER = "src/backend/runs/projections/run-queue-projection/projection-day-builder.ts";


const LEDGER_BLOCK_BUILDERS = [
  "src/models/dashboard/activity.ts",
  "src/backend/storage/sqlite/transaction-history.ts",
];
const LEDGER_BLOCK_CONSUMERS = [
  "src/backend/storage/sqlite/transaction-history.ts",
  "src/backend/runs/projections/run-queue-projection/projection-activity.ts",
  "src/backend/runs/queries/activity-summaries.ts",
];

function identifiers(filePath: string): ReadonlySet<string> {
  const source = ts.createSourceFile(
    filePath,
    readFileSync(filePath, "utf8"),
    ts.ScriptTarget.Latest,
    true,
  );
  const found = new Set<string>();
  const visit = (node: ts.Node): void => {
    if (ts.isIdentifier(node)) found.add(node.text);
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

function propertyName(node: ts.Node | undefined): string | undefined {
  if (node === undefined || !ts.isPropertyAssignment(node) || !ts.isIdentifier(node.name)) return undefined;
  return node.name.text;
}

function laneForwarding(node: ts.Node): boolean {
  if (!ts.isShorthandPropertyAssignment(node)) return false;
  const counts = node.parent.parent;
  if (propertyName(counts) !== "counts" || propertyName(counts.parent?.parent) !== "patchBasis") return false;
  for (let owner = counts.parent; owner !== undefined; owner = owner.parent) {
    if (ts.isFunctionDeclaration(owner)) return owner.name?.text === "laneDayBody";
  }
  return false;
}

function countFieldConstructions(filePath: string, content = readFileSync(filePath, "utf8")) {
  const source = ts.createSourceFile(
    filePath,
    content,
    ts.ScriptTarget.Latest,
    true,
  );
  const found: { name: string; laneForwarding: boolean }[] = [];
  const visit = (node: ts.Node): void => {
    // An object-literal property named monthCounts/workflowCounts/statusCounts
    // is a count being BUILT; reading one off a parsed payload is fine.
    if (ts.isPropertyAssignment(node) || ts.isShorthandPropertyAssignment(node)) {
      const name = node.name;
      if (ts.isIdentifier(name) && COUNT_FIELDS.has(name.text)) found.push({ name: name.text, laneForwarding: laneForwarding(node) });
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

describe("one-projection-counts", () => {
  it("keeps queue/status counts in one projection and bounds the admitted Calendar month-count owner", () => {
    const files = walkFiles(`${REPO_ROOT}/src`, { extensions: [".ts", ".tsx"] });
    const offenders: string[] = [];
    for (const file of files) {
      const relativePath = relative(REPO_ROOT, file).replaceAll("\\", "/");

      if (relativePath.startsWith("src/models/")) continue;
      const constructions = countFieldConstructions(file);
      if (constructions.length === 0) continue;
      if (relativePath === CALENDAR_SUMMARY && constructions.length === 1 && constructions[0].name === "monthCounts") continue;
      if (relativePath === MONTH_COUNTS_MERGE && constructions.length === 1 && constructions[0].name === "monthCounts") continue;
      if (relativePath === DAY_READS && constructions.every(entry => entry.laneForwarding)) continue;
      if (relativePath !== DAY_BUILDER) {
        offenders.push(`${relativePath}: builds ${[...new Set(constructions.map(entry => entry.name))].join(", ")}`);
      }
    }
    assert.deepEqual(
      offenders,
      [],
      "a count/aggregate reachable from a surface may only originate in the one run/queue projection",
    );
    assert.deepEqual(countFieldConstructions(`${REPO_ROOT}/${CALENDAR_SUMMARY}`).map(entry => entry.name), ["monthCounts"],
      "the admitted Calendar summary owns exactly one month count projection; queue/status counts remain forbidden");
    assert.deepEqual(countFieldConstructions(`${REPO_ROOT}/${MONTH_COUNTS_MERGE}`).map(entry => entry.name), ["monthCounts"],
      "the client merge of deferred month counts owns exactly one monthCounts construction");
    assert.deepEqual(countFieldConstructions(`${REPO_ROOT}/${DAY_READS}`),
      [...COUNT_FIELDS].map(name => ({ name, laneForwarding: true })), "laneDayBody only forwards the builder's three count fields");
    // The one legal constructor must actually exist — an empty scan proves
    // nothing once files move.
    assert.ok(
      countFieldConstructions(`${REPO_ROOT}/${DAY_BUILDER}`).filter(entry => !entry.laneForwarding).length >= 3,
      "the run/queue projection must be the module that builds the count fields",
    );
  });

  it("bounds carve-out to one builder and one consumer", () => {
    const files = walkFiles(`${REPO_ROOT}/src`, { extensions: [".ts", ".tsx"] });
    const builders: string[] = [];
    const consumers: string[] = [];
    for (const file of files) {
      const relativePath = relative(REPO_ROOT, file).replaceAll("\\", "/");
      const names = identifiers(file);
      if (names.has("ActivityLedgerBlockSchema")) builders.push(relativePath);
      if (names.has("foldActivityRange")) consumers.push(relativePath);
    }

    assert.deepEqual(
      builders.sort((a, b) => a.localeCompare(b)),
      [...LEDGER_BLOCK_BUILDERS].sort((a, b) => a.localeCompare(b)),
      "a write-ledger block is built in exactly the declared modules",
    );
    assert.deepEqual(
      consumers.sort((a, b) => a.localeCompare(b)),
      [...LEDGER_BLOCK_CONSUMERS].sort((a, b) => a.localeCompare(b)),
      "a write-ledger block is asked for in exactly the declared modules",
    );
  });
});
