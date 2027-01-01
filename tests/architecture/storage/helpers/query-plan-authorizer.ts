import type { DatabaseSync } from "node:sqlite";

export function measureSyntheticAuthorizerReads(db: DatabaseSync, measure: (name: string, sql: string) => void) {
  db.exec(`ATTACH ':memory:' AS history;
    CREATE TABLE runs(id TEXT PRIMARY KEY, lifecycle_json, data);
    CREATE TABLE run_search(run_id TEXT PRIMARY KEY,trace,workflow,subject,actor_id,ocr_subject_terms);
    CREATE VIRTUAL TABLE run_search_fts USING fts5(run_id,trace,workflow,subject,actor,ocr_subject_terms,tokenize='trigram case_sensitive 1');
    CREATE TABLE run_failures(id TEXT PRIMARY KEY,run_id,fingerprint,code,payload_json,resolution_json,resolution_version,created_at);`);
  measure("fts-config", "SELECT v FROM run_search_fts_config WHERE k='secure-delete'");
  const differences = ["run_id", "trace", "workflow", "subject", "actor", "ocr_subject_terms"]
    .map(key => "f." + key + " IS NOT " + (key === "actor" ? "lower(s.actor_id)" : "s." + key));
  const fts = `SELECT 1 FROM run_search_fts f LEFT JOIN run_search s USING(run_id) WHERE ${differences.join(" OR ")}
    UNION ALL SELECT 1 FROM run_search_fts GROUP BY run_id HAVING count(*) != 1
    UNION ALL SELECT 1 WHERE (SELECT count(*) FROM run_search_fts) != (SELECT count(*) FROM run_search) LIMIT 1`;
  measure("fts", fts);
  measure("fts-repeat", fts);
  measure("coverage", "SELECT 1 FROM runs a LEFT JOIN run_search b ON a.id=b.run_id WHERE b.run_id IS NULL LIMIT 1");
  measure("reverse", "SELECT 1 FROM run_search b LEFT JOIN runs a ON a.id=b.run_id WHERE a.id IS NULL LIMIT 1");
  measure("ordered", "SELECT * FROM runs ORDER BY id");
  measure("owner", "SELECT * FROM runs WHERE id=?");
  measure("failure-page", "SELECT * FROM run_failures WHERE run_id IN (SELECT value FROM json_each(?)) ORDER BY created_at,id");
  measure("schema", "SELECT type,name,tbl_name,sql FROM sqlite_schema WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%' ORDER BY type,name");
  measure("tables", "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name");
  measureSyntheticCommandReads(db, measure);
}

function measureSyntheticCommandReads(db: DatabaseSync, measure: (name: string, sql: string) => void) {
  const definitions = {
    commands: "id,family,actor_id,parent_id,target_id,request_digest,request_json,state,outcome_json,created_at,updated_at",
    command_audits: "id,command_id,code,payload_json,created_at",
    run_references: "run_id,table_name,row_key",
  };
  for (const [name, columns] of Object.entries(definitions)) {
    for (const schema of ["main", "history"]) db.exec(`CREATE TABLE ${schema}.${name}(${columns})`);
  }
  for (const mode of ["native", "archive"]) {
    if (mode === "archive") {
      for (const [name, columns] of Object.entries(definitions)) {
        db.exec(`CREATE TEMP VIEW ${name} AS SELECT ${columns} FROM main.${name} UNION ALL SELECT ${columns} FROM history.${name}`);
      }
      db.exec(`CREATE TEMP VIEW history_command_order AS SELECT id AS k,0 AS src,rowid AS n FROM history.commands
        UNION ALL SELECT id,1,rowid FROM main.commands`);
    }
    measure(mode + "-audit", "SELECT * FROM command_audits WHERE command_id=? ORDER BY id");
    measure(mode + "-pause", "SELECT * FROM commands WHERE id=?");
    const fields = ["id", "request_json", "target_id", "request_json", "outcome_json", "outcome_json", "outcome_json",
      "outcome_json", "request_json", "request_json", "request_json", "request_json", "request_json", "request_json",
      "request_json", "request_json", "request_json"];
    const clauses = {
      run: `+family='a' AND id IN (SELECT json_extract(row_key,'$[0]') FROM run_references WHERE +table_name='x' AND run_id=?)
        AND ? IN (target_id,request_json,outcome_json,request_json)`,
      manifest: `family='a' AND request_json=? AND id IN (SELECT json_extract(row_key,'$[0]') FROM run_references
        WHERE table_name='x' AND row_key IN (SELECT json_array(id) FROM commands WHERE family='a' AND request_json=?))`,
    };
    for (const [shape, clause] of Object.entries(clauses)) {
      const project = `SELECT commands.*,json_array(${fields.join(",")}) AS data FROM commands WHERE ${clause} AND request_json IN ('a','b')`;
      measure(mode + "-" + shape, mode === "native" ? project + " ORDER BY commands.rowid"
        : `WITH c AS MATERIALIZED (${project}) SELECT c.* FROM history_command_order o CROSS JOIN c ON c.id=o.k
          WHERE o.k IN (SELECT id FROM c) ORDER BY o.src,o.n`);
    }
  }
}
