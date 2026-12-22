import type { AssistantWorksheetScope } from "../../models/dashboard/assistant.js";
import { normalizeCheckText } from "./check-workbook.js";

const vocabulary = (...lines: readonly string[]) => new Set(lines.flatMap(line => line.split(" ")));
const DOCUMENT_WORDS = "emergency contact contacts document documents form forms file files filing filings";
const CHECK_WORDS = vocabulary(DOCUMENT_WORDS,
  "filed uploaded imported upload import by relay we onbase on in from currently right now already still yet ever again",
  "people people's employees employee person everyone everyone's everybody anyone anybody ones row rows sheet worksheet selected filtered matching captured whole entire",
  "this these those them they they're their it the a an any all of for with without no that there been",
  "which who who's whose do does did have has had is are was were check verify confirm whether if need needs lack lacks lacking show list me please yes");
const SELECTION_WORDS = vocabulary("this these those them they it everyone everybody all of the selected filtered matching captured whole entire",
  "sheet worksheet row rows people employees employee person in again onbase relay");
const ANSWER_WORDS = vocabulary(DOCUMENT_WORDS,
  "filed uploaded imported by relay currently on in onbase right now the ones one those these them they they're it that same are do does have has had been",
  "i mean and please yes check verify confirm if whether again from both an a people employees rows were was");
const FOLLOW_UP_WORDS = new Set([...ANSWER_WORDS, ...vocabulary("which who whose show list how many me is what about row of not no without missing",
  "valid employee id ids skipped invalid failed failures uncertain unclear unchecked checked found isn't aren't wasn't weren't haven't hasn't don't doesn't result results still")]);

const NAMED_REQUEST = new RegExp([/^(?:please\s+|(?:can|could|would)\s+you\s+)*(?:check|verify|confirm)\s+(?!(?:if|whether)\b)(?:the\s+)?(.+?)/u.source,
  /\s+for\s+((?:(?:an?|any|all|the|missing)\s+)*emergency[\s-]+contacts?\b.*)$/u.source].join(""), "isu");
const FILTER = /^(.+?)\s+where\s+(.+?)\s+is\s+(.+)$/iu;
const WORKSHEET = /^(.+?)\s+worksheet\s+(\d{1,3})$/iu;
const LEAD = /^(?:(?:please|can you|could you|would you|(?:tell|show) me(?= (?:which|who|who's|whose|how many|if|whether)\b)) )+/u;
const COUNTED = /(?<!sheet )\b(\d{1,3}) (?=(?:selected |filtered |matching )?(?:rows|people|employees)\b)/gu;
const NEGATIVE = "(?:do|does|did|is|are|was|were|have|has|had)n't";
const KNOWN_PHRASES = new RegExp([/\bhow many\b/u.source, /\b(?:in)?to (?=onbase\b)/u.source, COUNTED.source, /\b(?:every|each) (?=(?:row|person|employee)\b)/u.source,
  /\bnot\b(?! (?:(?:in|on|from) )?(?:the|this|these|those|selected|filtered|matching)\b(?! emergency))/u.source,
  `\\b(?:missing|${NEGATIVE})(?![\\p{L}'])(?! (?:in|on|from) (?:the|this|these|those)\\b)`,
  /\b(?:and|or|but) (?=(?:(?:not|are|is|also|already) )*(?:currently|on file|in onbase|missing|filed|uploaded|imported)\b)/u.source].join("|"), "gu");

const PEOPLE = "(?:people|persons?|employees?|everyone|everybody|anyone|anybody|ones|rows?|(?:work)?sheets?|they|them|their|(?:these|those)(?! emergency))\\b";
const HOLDS = `(?:have|has|had|${NEGATIVE}|missing|lack|lacks|lacking|needs?|without)(?![\\p{L}'])`;
const VERB = `(?:${HOLDS}|(?:is|are|was|were|do|does|did)\\b)`;
const NAMES_PEOPLE = new RegExp(`\\b${PEOPLE}`, "u");
const CHECK_COMMAND = /^(?:check|verify|confirm)\b/u;
const PEOPLE_QUESTION = new RegExp(`^(?:${NEGATIVE}|do|does|did|have|has|is|are|was|were|any|if|whether|show|list)(?![\\p{L}']).*\\b${PEOPLE}`, "u");
const HOLDER_QUESTION = new RegExp(`^(?:(?:who|who's|which|how many) (?:${HOLDS}|(?<=who(?:'s)? ).*\\b${HOLDS})|whose\\b)`, "u");
const GROUP_QUESTION = new RegExp(`^(?:which|how many)(?! (?:work)?sheets?\\b)(?: (?!${VERB}|(?:filed|uploaded|imported|failed|files)\\b)\\S+)*? ${PEOPLE}`, "u");
const COUNT_QUESTION = new RegExp(`^(?:which|how many)(?! (?:work)?sheets?\\b).*\\b${PEOPLE}`, "u");
const DOCUMENT_PHRASE = /^(?:(?:yes|the|an|any) )*emergency contacts?\b/u;
const HAS_VERB = new RegExp(`\\b${VERB}`, "u");
const STARTS_QUESTION = /^(?:are|do|does|have|has|had|was|were|check|verify|confirm|if|whether)\b/u;
const OTHER_DOCUMENT = /(?<!\b(?:those|these|the|same|that|this|any) )\b(?:documents?|forms?|letters?|packets?)\b|\b[wi] ?\d+\b/u;
const OTHER_DOCUMENT_NAMES = /\b(?:letters?|packets?|[wi] ?\d+)\b/gu;
const THESE_ROWS = /\b(?:this|these|those|(?:the )?(?:selected|filtered|matching|whole|entire|all)) (?:sheet|worksheet|rows?|people|employees?)\b/u;
const DESCRIBES_ROWS = /\b(?:rows?|people|persons?|employees?|(?:work)?sheets?|workbook|spreadsheet|this|these|those|them)\b/u;

const BY_RELAY = /\brelay\b|\bwe(?:'ve)? (?:(?:have|already|actually|ever) )*(?:uploaded|upload|filed|file|imported|import)\b/u;
const ON_FILE = /\bon file\b|\bcurrently\b|\bright now\b/u;
const FILED_IN_ONBASE = /\b(filed|uploaded|imported) (by relay )?in onbase\b/gu;
const ONBASE = /(?<!\b(?:in)?to )\bonbase\b/u;
const UPLOADED = /\b(?:uploaded|upload|filed|imported|import)\b/u;
const NAMES_SOURCE = /\bon file\b|\bonbase\b|\bby relay\b|\b(?:uploaded|filed|imported)\b/u;
const SHORT_SOURCE = /\b(?:relay|currently|both)\b|\bright now\b/u;
const AGAIN = /^(?:check|verify|confirm)\b.*\bagain\b/u;
const ASKS_LIST = /\b(?:which|who|whose|show|list|how many|what about)\b/u;
const EXPORT = /^(?:please\s+)?(?:export|download)\s+(?:it|this|that|(?:(?:the|this|that)\s+)?(?:check\s+)?(?:results?|check))(?:\s+(?:to|as)\s+a\s+spreadsheet)?\s*[.!?]?$/iu;
const FOLLOW_UPS = [
  ["unchecked", /\bunchecked\b|(?:\bnot|n't)\s+checked\b/u],
  ["failed", /\bfail(?:ed|ures)\b/u],
  ["uncertain", /\b(?:uncertain|unclear)\b/u],
  ["invalid", /\b(?:skipped|invalid)\b|\b(?:no|without|missing)\b.*\bids?\b|(?:\bnot|n't)\s+valid\b|n't\s+have\s+(?:a\s+)?valid\s+(?:employee\s+)?ids?\b/u],
  ["not-found", /\b(?:missing|not|without|no)\b|n't\b/u],
  ["found", /\b(?:found|have|has|filed|uploaded|on\s+file)\b/u],
] as const;
const ASKED_SCOPE = {
  sheet: /\b(?:whole|entire) (?:sheet|worksheet)\b|\ball (?:the )?(?:\d+ )?(?:sheet|worksheet|rows?|people|employees?)\b|\b(?:every|each) (?:row|person|employee)\b/u,
  selected: /\bselected (?:rows?|people|person|employees?)\b/u,
  filtered: /\b(?:filtered|matching) (?:rows?|people|person|employees?)\b/u,
};
const ONE_ROW = /(?<!\b(?:every|each|any|which|no) )\b(?:row|person|employee)\b/u;

export const UNCLEAR_CHECK = "I started no check because your request includes words I can't apply. I can check Emergency Contact documents for the rows you captured or for a workbook you name. "
  + "Open the sheet, search or select the rows you want, then ask \"Check these rows for Emergency Contact documents currently on file\".";

export type CheckSource = "relay-filing" | "onbase-presence";
export type CheckFollowUp = "export" | typeof FOLLOW_UPS[number][0];
export type ScopedCheckDetails = Readonly<{ document: "emergency-contact" | undefined; source: CheckSource | undefined }>;
export type NamedCheckIntent = Readonly<{ title: string; worksheet: number | undefined; source: CheckSource | undefined;
  filter: Readonly<{ header: string; value: string }> | undefined }>;
type ScopedCheckRequest = Readonly<{ kind: "answer" | "follow-up" | "question"; details: ScopedCheckDetails }>;

const plainText = (text: string) => (text.toLowerCase().replaceAll("\u2019", "'").match(/[\p{L}\p{N}][\p{L}\p{N}']*/gu) ?? [])
  .map(word => word.replace(/'+$/u, "")).join(" ");
const requestText = (text: string) => plainText(text).replace(LEAD, "");
const remainingWords = (plain: string) => plain.replace(KNOWN_PHRASES, " ").split(" ").filter(word => word !== "");
const usesOnly = (words: ReadonlySet<string>, plain: string) => remainingWords(plain).every(word => words.has(word));

function namesDocument(plain: string): boolean {
  const words = remainingWords(plain);
  return words.some((word, index) => word === "emergency" && /^contacts?$/u.test(words[index + 1] ?? "")
    && (words[index + 2] === undefined || CHECK_WORDS.has(words[index + 2])));
}

function namedSources(plain: string) {
  const relay = BY_RELAY.test(plain), onbase = ONBASE.test(plain.replace(FILED_IN_ONBASE, "$1 $2"));
  return { relay, onFile: ON_FILE.test(plain) || onbase && (relay || !UPLOADED.test(plain)) };
}

function checkSource(plain: string, remembered?: CheckSource): CheckSource | undefined {
  const { relay, onFile } = namedSources(plain);
  if (relay && onFile || /\bboth\b/u.test(plain)) return undefined;
  if (relay || onFile) return relay ? "relay-filing" : "onbase-presence";
  return UPLOADED.test(plain) && remembered === "onbase-presence" ? undefined : remembered;
}

export function namedCheckIntent(text: string): NamedCheckIntent | "unclear" | undefined {
  const request = NAMED_REQUEST.exec(text.trim());
  if (request === null) return undefined;
  const target = request[1], ending = plainText(request[2]);
  if (!namesDocument(ending) || usesOnly(SELECTION_WORDS, plainText(target))) return undefined;
  if (!usesOnly(CHECK_WORDS, ending) || NAMES_PEOPLE.test(ending)) return "unclear";
  const filtered = FILTER.exec(target), sheet = filtered === null ? target : filtered[1], numbered = WORKSHEET.exec(sheet);
  return { title: normalizeCheckText(numbered === null ? sheet : numbered[1]), worksheet: numbered === null ? undefined : Number(numbered[2]),
    source: checkSource(ending), filter: filtered === null ? undefined : { header: normalizeCheckText(filtered[2]), value: normalizeCheckText(filtered[3]) } };
}

export const describesRows = (intent: NamedCheckIntent) => DESCRIBES_ROWS.test(intent.title);

export function mismatchesScope(text: string, { kind, rowIds }: AssistantWorksheetScope): boolean {
  const plain = requestText(text);
  if (Object.entries(ASKED_SCOPE).some(([asked, pattern]) => asked !== kind && pattern.test(plain))) return true;
  return ONE_ROW.test(plain) && rowIds.length !== 1 || [...plain.matchAll(COUNTED)].some(([, count]) => Number(count) !== rowIds.length);
}

export function checkFollowUp(text: string, source: CheckSource): CheckFollowUp | undefined {
  if (EXPORT.test(text.trim())) return "export";
  const plain = plainText(text), { relay, onFile } = namedSources(plain);
  if (!ASKS_LIST.test(plain) || namesDocument(plain) || !plain.split(" ").every(word => FOLLOW_UP_WORDS.has(word))) return undefined;
  if (source === "relay-filing" ? onFile : relay || UPLOADED.test(plain)) return undefined;
  const state = FOLLOW_UPS.find(([, pattern]) => pattern.test(plain))?.[0];
  return THESE_ROWS.test(plain) && (state === "found" || state === "not-found") ? undefined : state;
}

function rememberedRequest(plain: string, document: boolean, pending: boolean): "answer" | "follow-up" | undefined {
  if (!plain.split(" ").every(word => ANSWER_WORDS.has(word))) return undefined;
  const answers = document || NAMES_SOURCE.test(plain) || SHORT_SOURCE.test(plain);
  if (pending && answers && !STARTS_QUESTION.test(plain) && !THESE_ROWS.test(plain)) return "answer";
  if (document || OTHER_DOCUMENT.test(plain)) return undefined;
  return NAMES_SOURCE.test(plain) || AGAIN.test(plain) ? "follow-up" : undefined;
}

const requestsCheck = (plain: string) => [CHECK_COMMAND, PEOPLE_QUESTION, HOLDER_QUESTION, GROUP_QUESTION].some(pattern => pattern.test(plain));

function documentQuestion(plain: string): ScopedCheckRequest | "unclear" | undefined {
  const known = usesOnly(CHECK_WORDS, plain);
  if (known && (requestsCheck(plain) || COUNT_QUESTION.test(plain) || DOCUMENT_PHRASE.test(plain) && !HAS_VERB.test(plain))) {
    return { kind: "question", details: { document: "emergency-contact", source: checkSource(plain) } };
  }
  return !known && requestsCheck(plain) ? "unclear" : undefined;
}

function otherDocumentQuestion(plain: string): ScopedCheckRequest | undefined {
  if (!OTHER_DOCUMENT.test(plain) || !NAMES_PEOPLE.test(plain) || !requestsCheck(plain)) return undefined;
  if (!CHECK_COMMAND.test(plain) && !NAMES_SOURCE.test(plain) || !usesOnly(CHECK_WORDS, plain.replace(OTHER_DOCUMENT_NAMES, " "))) return undefined;
  return { kind: "question", details: { document: undefined, source: checkSource(plain) } };
}

export function scopedCheckRequest(text: string, remembered: Readonly<{ details: ScopedCheckDetails; pending: boolean }> | undefined):
  ScopedCheckRequest | "unclear" | undefined {
  const plain = requestText(text), document = namesDocument(plain);
  const kind = remembered === undefined ? undefined : rememberedRequest(plain.replace(/^(?:what|how) about /u, ""), document, remembered.pending);
  if (remembered !== undefined && kind !== undefined) {
    return { kind, details: { document: document ? "emergency-contact" : remembered.details.document, source: checkSource(plain, remembered.details.source) } };
  }
  return document ? documentQuestion(plain) : otherDocumentQuestion(plain);
}

export function scopedCheckQuestion({ document, source }: ScopedCheckDetails): string | undefined {
  if (document === undefined && source === undefined) return "Which document should I check for, and which records should I use? Relay can check Emergency Contact documents. "
    + "Answer \"Emergency Contact documents filed by Relay\" or \"Emergency Contact documents currently on file\".";
  if (document === undefined) return "Which document should I check for? Relay can check Emergency Contact documents.";
  if (source === undefined) return "Do you want Emergency Contact documents filed by Relay, or the ones currently on file in OnBase? Answer \"filed by Relay\" or \"currently on file\".";
  return undefined;
}
