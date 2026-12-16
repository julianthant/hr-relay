import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, expect, it, vi } from "vitest";
import { z } from "zod";
import { nativeStatePath, withSeededStore } from "../../../scripts/bench/seeded-store.js";
import { WORKFLOW_MODULES } from "../../../src/backend/app/registries/workflow-registry.js";
import { readMetaRow } from "../../../src/backend/storage/sqlite/authority-connection.js";
import { createRunSearchIndex } from "../../../src/backend/storage/sqlite/run-search-index.js";
import { CHANGE_LOG_TABLE } from "../../../src/models/config/authority.js";

const SIZE = { runs: 12, pausedRuns: 2, timelineEntries: 8, notifications: 5, mix: "development" } as const;
const BULK_SIZE = { ...SIZE, runs: 600 };
const NOW = "2026-12-16T12:00:00.000Z";
const IndexRowSchema = z.object({ run_id: z.string(), workflow: z.string(), subject: z.string().nullable(), declaration_json: z.string().nullable(), metadata_json: z.string() });
const CountSchema = z.object({ count: z.number() });

const startupDeclarations = () => WORKFLOW_MODULES.map(({ descriptor }) => ({
  workflow: descriptor.id, version: descriptor.version, contractFingerprint: descriptor.contractFingerprint,
  subjectProjection: descriptor.subjectProjection ?? null,
}));

const workerRoot = realpathSync(tmpdir());
beforeEach(() => {
  const root = mkdtempSync(join(workerRoot, "seed-"));
  for (const key of ["TMPDIR", "TMP", "TEMP"]) vi.stubEnv(key, root);
  return () => {
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  };
});

function connect(directory: string) {
  const database = new DatabaseSync(nativeStatePath(directory));
  const index = createRunSearchIndex(database);
  index.installTracking();
  const { authority_generation: generation } = readMetaRow(database);
  return { database, index, generation,
    rows: () => z.array(IndexRowSchema).parse(database.prepare("SELECT * FROM run_search ORDER BY run_id").all()),
    changes: () => CountSchema.parse(database.prepare(`SELECT coalesce(max(seq),0) AS count FROM ${CHANGE_LOG_TABLE}`).get()).count,
    matches: (q: string, scope: "run" | "subject" | "all") => index.search({ q, scope, facets: {}, limit: 51 }, generation) };
}

it.each([SIZE, BULK_SIZE])("leaves nothing for startup registration to backfill in $runs seeded runs", async size => {
  await withSeededStore(size, async directory => {
    const { database, index, generation, rows, changes, matches } = connect(directory);
    try {
      const before = { rows: rows(), changes: changes() };
      expect(index.register(startupDeclarations(), NOW)).toBe(0);
      expect(changes()).toBe(before.changes);
      expect(rows()).toEqual(before.rows);

      const declared = new Map(startupDeclarations().map(declaration => [declaration.workflow as string, declaration]));
      for (const row of before.rows) expect(JSON.parse(row.declaration_json ?? "null")).toEqual(declared.get(row.workflow));

      expect(index.publication()).toEqual({ state: "published", sourceGeneration: generation, afterRun: null, rowCount: size.runs });
      index.validateCoverage();
      expect(matches("", "all").totalMatches).toBe(size.runs);
      const target = before.rows.find(row => row.subject !== null);
      if (target?.subject == null) throw new Error("seeded subject missing");
      const { subject } = target;
      expect(matches(target.run_id, "run").rows.map(({ record }) => record.envelope.runId)).toEqual([target.run_id]);
      expect(matches(subject, "subject").totalMatches)
        .toBe(before.rows.filter(row => row.subject?.toLowerCase().includes(subject.toLowerCase())).length);
    } finally { database.close(); }
  });
}, 180_000);

it("still backfills a cold index and leaves missing or mismatched declarations unfilled", async () => {
  await withSeededStore(SIZE, async directory => {
    const { database, index, generation, rows, changes, matches } = connect(directory);
    try {
      database.exec("DELETE FROM run_search");
      expect(index.rebuild({ restart: true, limit: 500 }, generation, NOW)).toMatchObject({ state: "published", rowCount: SIZE.runs });
      expect(rows().map(row => row.declaration_json)).toEqual(Array.from({ length: SIZE.runs }, () => null));

      const held = rows()[0]?.workflow;
      const declarations = startupDeclarations(), missing = declarations.filter(({ workflow }) => workflow === held);
      const heldRuns = rows().filter(row => row.workflow === held).length;
      const unfilled = () => rows().filter(row => row.declaration_json === null).map(row => row.workflow);
      expect(heldRuns).toBeLessThan(SIZE.runs);
      const before = changes();
      expect(index.register(declarations.filter(({ workflow }) => workflow !== held), NOW)).toBe(SIZE.runs - heldRuns);
      expect(changes()).toBeGreaterThanOrEqual(before + SIZE.runs - heldRuns);
      expect(unfilled()).toEqual(Array.from({ length: heldRuns }, () => held));

      expect(index.register(missing.map(declaration => ({ ...declaration, version: declaration.version + 1 })), NOW)).toBe(0);
      expect(unfilled()).toHaveLength(heldRuns);

      expect(index.register(missing, NOW)).toBe(heldRuns);
      expect(unfilled()).toEqual([]);
      index.validateCoverage();
      expect(matches("", "all").totalMatches).toBe(SIZE.runs);
    } finally { database.close(); }
  });
}, 180_000);
