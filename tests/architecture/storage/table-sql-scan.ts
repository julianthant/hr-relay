import { RETIRED_ASSISTANT_GRANT_TABLE } from "../../../src/backend/storage/sqlite/assistant-grant-retirement.js";
import { CHANGE_LOG_TABLE, RUN_REFERENCES_TABLE } from "../../../src/models/config/authority.js";

const SYSTEM_TABLES = new Set([
  "sqlite_master", "sqlite_schema", "sqlite_temp_master", "sqlite_temp_schema", "sqlite_sequence", "sqlite_stat1",
]);
const TABLE_FUNCTIONS = new Set(["json_each", "json_tree", "pragma_table_info", "pragma_table_xinfo"]);
const TABLE_PRAGMAS = new Set(["table_info", "table_xinfo", "foreign_key_list", "foreign_key_check", "index_list"]);
const TABLE_CONSTANTS = new Map([
  ["CHANGE_LOG_TABLE", CHANGE_LOG_TABLE],
  ["RUN_REFERENCES_TABLE", RUN_REFERENCES_TABLE],
  ["RETIRED_ASSISTANT_GRANT_TABLE", RETIRED_ASSISTANT_GRANT_TABLE],
]);

export type Use = Readonly<{
  type: "create" | "reference" | "dynamic" | "transaction";
  name: string;
  line: number;
  site: string;
}>;

const SQL_TOKEN = /--[^\r\n]*|\/\*[\s\S]*?\*\/|'(?:''|[^'])*'|"(?:""|[^"])*"|`(?:``|[^`])*`|\[[^\]]*\]|~\d+~|[\p{L}_][\p{L}\p{N}_$]*|[^\s]/gu;
const SQL_WORD = /^[\p{L}_][\p{L}\p{N}_$]*$/u;
const HOLE = /^~(\d+)~$/u;
const SQL_START = /^(?:attach|begin|create|delete|drop|alter|insert|replace|pragma|savepoint|update|with|select|from|join|where|exists|not|union)$/u;
const FROM_END = new Set(["where", "group", "having", "window", "order", "limit", "union", "intersect", "except", "returning", "on", "using"]);

function identifier(token: string): string | undefined {
  if (SQL_WORD.test(token) || HOLE.test(token)) return token;
  if (token.startsWith("[")) return token.slice(1, -1);
  if (token.startsWith('"') || token.startsWith("'") || token.startsWith("`")) {
    return token.slice(1, -1).replaceAll(token[0] + token[0], token[0]);
  }
  return undefined;
}

function relationAt(tokens: readonly string[], start: number): { name?: string; next: number; qualified: boolean } {
  let index = start;
  if (tokens[index]?.toLowerCase() === "if") index += tokens[index + 1]?.toLowerCase() === "not" ? 3 : 2;
  const qualified = tokens[index + 1] === ".";
  if (qualified) index += 2;
  return { name: identifier(tokens[index] ?? ""), next: index + 1, qualified };
}

function sqlLike(tokens: readonly string[], sqlArgument: boolean): boolean {
  if (sqlArgument) return true;
  const first = tokens[0] ?? "";
  const keyword = first.toLowerCase();
  const next = tokens[1]?.toLowerCase();
  if (HOLE.test(first)) return /^(?:SELECT|FROM|JOIN|UNION)$/u.test(tokens[1] ?? "");
  if (!SQL_START.test(keyword)) return false;
  if (["create", "drop", "alter"].includes(keyword)) {
    return /^(?:table|view|trigger|index|temp|temporary|unique|virtual)$/u.test(next);
  }
  if (keyword === "not") return next === "exists" && tokens[2] === "(";
  if (keyword === "where" && !tokens.includes("SELECT")) return false;
  return queryLike(tokens, keyword, first, next);
}

function queryLike(tokens: readonly string[], keyword: string, first: string, next: string | undefined): boolean {
  if (keyword === "begin") return first === "BEGIN" || /^(?:;|deferred|immediate|exclusive|transaction)$/iu.test(tokens[1] ?? "");
  if (["from", "join", "where"].includes(keyword)) {
    return first === first.toUpperCase() && tokens.length > 1;
  }
  if (keyword === "select" && first !== "SELECT") {
    const from = tokens.findIndex(token => token.toLowerCase() === "from");
    return from === 2 || from === 3 && (next === "distinct" || next === "all") ||
      from > 2 && tokens.slice(1, from).some(token => /^[*?,.(]$/u.test(token) || token.toLowerCase() === "as");
  }
  return true;
}

function afterCteBody(tokens: readonly string[], index: number): number {
  let depth = 1;
  while (index < tokens.length && depth > 0) {
    if (tokens[index] === "(") depth++;
    if (tokens[index++] === ")") depth--;
  }
  return index;
}

function cteNames(tokens: readonly string[], keywords: readonly string[]): Set<string> {
  const names = new Set<string>();
  let index = keywords[0] === "with" ? keywords[1] === "recursive" ? 2 : 1 : tokens.length;
  while (index < tokens.length) {
    const name = identifier(tokens[index++]);
    if (tokens[index] === "(") {
      while (index < tokens.length && tokens[index++] !== ")") continue;
    }
    if (name === undefined || keywords[index++] !== "as") break;
    if (keywords[index] === "not") index++;
    if (keywords[index] === "materialized") index++;
    if (tokens[index++] !== "(") break;
    names.add(name.toLowerCase());
    index = afterCteBody(tokens, index);
    if (tokens[index++] !== ",") break;
  }
  return names;
}

function literalTable(expression: string): string | undefined {
  return TABLE_CONSTANTS.get(expression) ??
    (/^["'][\p{L}_][\p{L}\p{N}_$]*["']$/u.test(expression) ? expression.slice(1, -1) : undefined);
}

type SqlSite = Readonly<{ expressions: readonly string[]; line: number; site: string }>;

export function scanSql(sql: string, site: SqlSite, sqlArgument: boolean): Use[] {
  const tokens = (sql.match(SQL_TOKEN) ?? []).filter(token => !token.startsWith("--") && !token.startsWith("/*"));
  if (!sqlLike(tokens, sqlArgument)) return [];
  return new SqlScanner(tokens, site).scan();
}

class SqlScanner {
  private readonly keywords: string[];
  private readonly uses: Use[] = [];
  private readonly from = new Set<number>();
  private statement = 0;
  private depth = 0;
  private trigger: "header" | "body" | undefined;
  private ctes: Set<string>;

  private readonly tokens: readonly string[];
  private readonly source: SqlSite;

  constructor(tokens: readonly string[], source: SqlSite) {
    this.tokens = tokens;
    this.source = source;
    this.keywords = tokens.map(token => token.toLowerCase());
    this.ctes = cteNames(tokens, this.keywords);
  }

  scan(): Use[] {
    for (let i = 0; i < this.tokens.length; i++) {
      const word = this.keywords[i];
      const next = this.keywords[i + 1];
      if (word === "(") this.depth++;
      if (word === ")") this.from.delete(this.depth--);
      if (word === ";" && this.depth === 0) {
        this.statement = i + 1;
        this.from.clear();
        this.ctes = cteNames(this.tokens.slice(this.statement), this.keywords.slice(this.statement));
      }
      if (i === this.statement && word === "with") continue;
      this.transaction(i, word, next);
      i = this.table(i, word, next);
    }
    return this.uses;
  }

  private transaction(i: number, word: string, next: string): void {
    const { statement } = this;
    const { line, site } = this.source;
    if (i === statement && word === "end" && this.trigger === "body") this.trigger = undefined;
    if (word === "begin" && this.trigger === "header") {
      this.trigger = "body";
    } else if (i === statement && this.trigger === undefined && this.startsTransaction(i, word, next)) {
      const command = word === "begin" && /^(?:deferred|immediate|exclusive)$/u.test(next)
        ? `${word} ${next}` : word;
      this.uses.push({ type: "transaction", name: word.toUpperCase(), line, site: `${site}: ${command.toUpperCase()}` });
    }
  }

  private startsTransaction(i: number, word: string, next: string): boolean {
    if (word === "savepoint") return identifier(this.tokens[i + 1] ?? "") !== undefined;
    return word === "begin" && (next === undefined || /^(?:;|deferred|immediate|exclusive|transaction|~\d+~)$/u.test(next));
  }

  private table(i: number, word: string, next: string): number {
    if (["create", "drop", "alter"].includes(word)) return this.ddl(i, word, next);
    if (word === "rename" && next === "to" && this.keywords[this.statement] === "alter") return this.relation(i + 2, "create");
    if (word === "into" || word === "references") return this.relation(i + 1, "reference");
    if (word === "from" || word === "join") {
      this.from.add(this.depth);
      return this.relation(i + 1, "reference", true);
    }
    if (word === "," && this.from.has(this.depth)) return this.relation(i + 1, "reference", true);
    return this.otherClause(i, word, next);
  }

  private ddl(i: number, word: string, next: string): number {
    const { tokens, keywords } = this;
    const kind = /^(?:temp|temporary|virtual|unique)$/u.test(next) ? i + 2 : i + 1;
    if (["table", "view"].includes(keywords[kind])) {
      i = this.relation(kind + 1, word === "create" ? "create" : "reference");
    } else if (word === "create" && ["index", "trigger"].includes(keywords[kind])) {
      const on = keywords.indexOf("on", relationAt(tokens, kind + 1).next);
      if (on >= 0) i = this.relation(on + 1, "reference");
      if (keywords[kind] === "trigger") this.trigger = "header";
    }
    return i;
  }

  private otherClause(i: number, word: string, next: string): number {
    const { tokens, keywords, from, depth } = this;
    if (word === "update" && next !== "set") {
      const start = next === "or" ? i + 3 : i + 1;
      const after = relationAt(tokens, start).next;
      if (keywords[after] === "set" || keywords[after] === "as") i = this.relation(start, "reference");
    } else if (FROM_END.has(word)) {
      from.delete(depth);
    } else if (word === "pragma") {
      const pragma = relationAt(tokens, i + 1);
      if (pragma.name !== undefined && TABLE_PRAGMAS.has(pragma.name.toLowerCase()) && tokens[pragma.next] === "(") {
        i = this.relation(pragma.next + 1, "reference");
      }
    }
    return i;
  }

  private relation(index: number, type: "create" | "reference", select = false): number {
    const { tokens, uses, ctes } = this;
    const { expressions, line, site } = this.source;
    const { name, next, qualified } = relationAt(tokens, index);
    if (name === undefined) return index - 1;
    const hole = HOLE.exec(name);
    const expression = hole === null ? "" : expressions[Number(hole[1])] ?? "";
    const known = literalTable(expression);
    const table = (known ?? name).toLowerCase();
    if (hole !== null && known === undefined) {
      uses.push({ type: "dynamic", name: expression, line, site: `${site} | ${tokens.join(" ")} | ${JSON.stringify(expressions)} | ${index}` });
    } else if (!SYSTEM_TABLES.has(table)
      && !(select && ((!qualified && ctes.has(table)) || (tokens[next] === "(" && TABLE_FUNCTIONS.has(table))))) {
      uses.push({ type, name: table, line, site });
    }
    return next - 1;
  }
}
