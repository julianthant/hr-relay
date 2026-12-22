export const ASSISTANT_REFERENCE_KINDS = ["P", "E", "R", "N", "S", "A", "T", "U", "X"] as const;
export type AssistantReferenceKind = typeof ASSISTANT_REFERENCE_KINDS[number];
export interface AssistantReferenceEntry {
  readonly kind: AssistantReferenceKind;
  readonly target: string;
  readonly display: string;
  readonly expand: string;
  readonly version?: number;
}
export class AssistantReferenceError extends Error {
  constructor(readonly reason: "reference-unknown" | "reference-expired" | "reference-kind" | "reference-limit") { super(reason); this.name = "AssistantReferenceError"; }
}

const TOKEN = /\[\[([PERNSATUX])([1-9][0-9]{0,3})\.g([1-9][0-9]{0,8})\]\]/gu;
const TOKEN_SHAPED = /\[\[[A-Za-z][0-9]+\.g[0-9]+\]\]/gu;
const EXACT_TOKEN = /^\[\[([PERNSATUX])([1-9][0-9]{0,3})\.g([1-9][0-9]{0,8})\]\]$/u;
const MAX_ENTRIES = 500;

function referenceEntries(generation: number) {
  const entries = new Map<string, AssistantReferenceEntry>(), byTarget = new Map<string, string>();
  const counters = new Map<AssistantReferenceKind, number>();
  let journal: { token: string; key: string }[] | undefined;
  function issue(kind: AssistantReferenceKind, target: string, display: string, { expand = display, version }: { expand?: string | undefined; version?: number | undefined } = {}): string {
    const key = `${kind}:${target}:${String(version ?? "")}`, existing = byTarget.get(key);
    if (existing !== undefined) return existing;
    if (entries.size >= MAX_ENTRIES) throw new AssistantReferenceError("reference-limit");
    const n = (counters.get(kind) ?? 0) + 1;
    counters.set(kind, n);
    const token = `[[${kind}${String(n)}.g${String(generation)}]]`;
    entries.set(token, Object.freeze({ kind, target, display, expand, ...(version === undefined ? {} : { version }) }));
    byTarget.set(key, token);
    journal?.push({ token, key });
    return token;
  }
  function assemble<T>(build: () => T, keep: (value: T) => boolean = () => true): T {
    if (journal !== undefined) return build();
    const issued: { token: string; key: string }[] = [], before = new Map(counters);
    const withdraw = () => {
      for (const { token, key } of issued) { entries.delete(token); byTarget.delete(key); }
      counters.clear();
      for (const [kind, n] of before) counters.set(kind, n);
    };
    journal = issued;
    try {
      const value = build();
      if (!keep(value)) withdraw();
      return value;
    } catch (error) { withdraw(); throw error; }
    finally { journal = undefined; }
  }
  return { entries, issue, assemble };
}

export function createAssistantReferenceTable(generation: number) {
  if (!Number.isSafeInteger(generation) || generation < 1) throw new Error("assistant-reference-generation-invalid");
  const { entries, issue, assemble } = referenceEntries(generation);
  function resolve(token: string, kinds: readonly AssistantReferenceKind[]): AssistantReferenceEntry {
    const match = EXACT_TOKEN.exec(token.trim());
    if (match === null) throw new AssistantReferenceError("reference-unknown");
    if (Number(match[3]) !== generation) throw new AssistantReferenceError("reference-expired");
    const entry = entries.get(token.trim());
    if (entry === undefined) throw new AssistantReferenceError("reference-unknown");
    if (!kinds.includes(entry.kind)) throw new AssistantReferenceError("reference-kind");
    return entry;
  }
  function replace(text: string, pick: (entry: AssistantReferenceEntry) => string): string {
    return text.replace(TOKEN, (whole, _kind: string, _n: string, tokenGeneration: string) => {
      const entry = Number(tokenGeneration) === generation ? entries.get(whole) : undefined;
      return entry === undefined ? whole : pick(entry);
    });
  }
  return Object.freeze({
    generation, issue, resolve, assemble,
    segments(text: string): ({ kind: "text"; text: string } | { kind: "reference"; token: string; entry: AssistantReferenceEntry })[] {
      const segments: ({ kind: "text"; text: string } | { kind: "reference"; token: string; entry: AssistantReferenceEntry })[] = [];
      let at = 0;
      for (const match of text.matchAll(TOKEN_SHAPED)) {
        if (match.index > at) segments.push({ kind: "text", text: text.slice(at, match.index) });
        segments.push({ kind: "reference", token: match[0], entry: resolve(match[0], ASSISTANT_REFERENCE_KINDS) });
        at = match.index + match[0].length;
      }
      if (at < text.length) segments.push({ kind: "text", text: text.slice(at) });
      return segments;
    },
    display: (text: string) => replace(text, entry => entry.display),
    issued: (): readonly (readonly [string, AssistantReferenceEntry])[] => [...entries],
    expandArgument: (text: string, kinds: readonly AssistantReferenceKind[]) => text.replace(TOKEN_SHAPED, token => resolve(token, kinds).expand),
  });
}
export type AssistantReferenceTable = ReturnType<typeof createAssistantReferenceTable>;

const CONVERSATION_LIMIT = 20;
export function createAssistantReferences() {
  const tables = new Map<string, { owner: string; table: AssistantReferenceTable }>();
  return Object.freeze({
    table(conversationId: string, owner: Readonly<{ profileId: string; epoch: number }>, generation: number): AssistantReferenceTable {
      const key = `${owner.profileId}:${String(owner.epoch)}`, current = tables.get(conversationId);
      if (current !== undefined && current.owner === key) return current.table;
      tables.delete(conversationId);
      while (tables.size >= CONVERSATION_LIMIT) tables.delete(tables.keys().next().value as string);
      const table = createAssistantReferenceTable(generation);
      tables.set(conversationId, { owner: key, table });
      return table;
    },
    clear(conversationId: string) { tables.delete(conversationId); },
  });
}

const UUID = /(?<uuid>[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/u.source;
const SSN = /(?<ssn>(?<!\d)\d{3}[- ]?\d{2}[- ]?\d{4}(?!\d))/u.source;
const MASK = new RegExp([
  /(?<email>[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+)/u.source,
  UUID,
  /(?<transaction>\b[TP]\d{6,}\b)/u.source,
  SSN,
  /(?<phone>(?<![\d+])(?:\+?1[ .-]?)?(?:\(\d{3}\) ?|\d{3}[ .-])\d{3}[ .-]\d{4}(?!\d))/u.source,
  /(?<digits>(?<!\d)\d+(?!\d))/u.source,
].join("|"), "giu");

export function maskOperatorText(text: string, table: AssistantReferenceTable): string {
  return text.replaceAll("[[", "[ [").replaceAll("]]", "] ]").replace(MASK, (whole, ...rest: unknown[]) => {
    const groups = rest.at(-1) as Record<string, string | undefined>;
    if (groups.uuid !== undefined) return whole;
    if (groups.email !== undefined) return "[redacted email]";
    if (groups.transaction !== undefined) return table.issue("X", whole, whole);
    if (groups.ssn !== undefined) return "[redacted SSN]";
    if (groups.phone !== undefined) return "[redacted phone]";
    if (whole.length === 8) return table.issue("E", whole, whole);
    if (whole.length === 9) return "[redacted SSN]";
    if (whole.length >= 10) return "[redacted number]";
    return whole;
  });
}

export function operatorValueSpans(masked: string): readonly string[] {
  return masked.split(/\[redacted [a-z]+\]|\[\[[^\r\n]*?\]\]|\[ \[|\] \]/giu);
}

const STORED_SSN = new RegExp([/(?<token>\[\[[PERNSATVUX][1-9][0-9]{0,3}\.g[1-9][0-9]{0,8}\]\])/u.source, UUID, SSN].join("|"), "giu");
export function maskStoredSsn(text: string): string {
  return text.replace(STORED_SSN, (whole, ...rest: unknown[]) => (rest.at(-1) as Record<string, string | undefined>).ssn === undefined ? whole : "[redacted SSN]");
}
