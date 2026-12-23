import { normalizeCheckText } from "./check-workbook.js";

const vocabulary = (...lines: readonly string[]) => new Set(lines.flatMap(line => line.split(" ")));
const DOCUMENT_WORDS = "emergency contact contacts document documents form forms file files filing filings";
const CHECK_WORDS = vocabulary(DOCUMENT_WORDS,
  "filed uploaded imported upload import by relay we onbase on in from to into currently right now already still yet ever again",
  "people people's employees employee person staff everyone everyone's everybody anyone anybody ones row rows sheet worksheet selected filtered matching captured whole entire",
  "this these those them they they're their it the a an any all every each of for with without no not that there been and or but",
  "which who who's whose how many do does did have has had is are was were don't doesn't didn't haven't hasn't hadn't isn't aren't wasn't weren't",
  "check verify confirm look up whether if need needs missing lack lacks lacking show list me please yes");
const SELECTION_WORDS = vocabulary("this these those them they it everyone everybody all any every each of the selected filtered matching captured whole entire",
  "sheet worksheet row rows people employees employee person staff in again onbase relay");
const ANSWER_WORDS = vocabulary(DOCUMENT_WORDS,
  "filed uploaded imported by relay currently on in onbase right now the ones one those these them they they're it that same are do does have has had been",
  "i mean and please yes check verify confirm if whether again from both an a people employees rows were was");
const FOLLOW_UP_WORDS = new Set([...ANSWER_WORDS, ...vocabulary("which who whose show list how many me is what about row of not no without missing",
  "valid employee id ids skipped invalid failed failures uncertain unclear unchecked checked found isn't aren't wasn't weren't haven't hasn't don't doesn't result results still")]);

const LEAD_WORDS = [/please|now|also|and|ok|okay|hi|hello|thanks|what about|how about|(?:can|could|would) you/u, /i(?: want| need|'d like| would like) to(?: know)?/u,
  /(?:find out|see|(?:tell|show) me)(?=\s+(?:which|who|who's|whose|how|if|whether|why|what)\b)/u].map(pattern => pattern.source).join("|");
const LEAD = new RegExp(`^(?:(?:${LEAD_WORDS})[\\s,.!]+)+`, "iu");
const NAMED_REQUEST = /^(?:check|verify|confirm)\s+(?!(?:if|whether)\b)(.+?)\s+for\s+((?:(?:an?|any|all|the|missing)\s+)*emergency[\s-]+contacts?\b.*)$/isu;
const BARE_TITLE = /^(?:people|employees|staff)$/iu;
const FILTER = /^(.+?)\s+where\s+(.+?)\s+is\s+(.+)$/iu;
const WORKSHEET = /^(.+?)\s+worksheet\s+(\d{1,3})$/iu;
const COUNTED = /(?<!sheet )\b\d{1,3} (?=(?:selected |filtered |matching )?(?:rows|people|employees|staff)\b)/gu;
const TITLED_SHEET = new RegExp([/(?<!\b(?:this|that|the|selected|filtered|matching|captured|whole|entire) )\b(?:work)?sheets?\b/u.source,
  /(?<!\bthis )\b(?:work)?sheet (?:people|employees|staff|emergency)\b/u.source, /\b(?:in|from) (?:people|employees|staff|emergency)\b/u.source].join("|"), "u");

const NAMES_PEOPLE = /\b(?:people|persons?|employees?|staff|everyone|everybody|anyone|anybody|ones|rows?|(?:work)?sheets?|they|them|their|(?:these|those)(?! emergency))\b/u;
const HOLDS = /\b(?:have|has|had|(?:have|has|had|do|does|did)n't|missing|lack|lacks|lacking|needs?|without)\b/u;
const HAS_VERB = new RegExp(`${HOLDS.source}|\\b(?:is|are|was|were|do|does|did)\\b`, "u");
const CHECK_COMMAND = /\b(?:check|verify|confirm|look up)\b/u;
const ASKS_ROWS = /\b(?:show|list|which|how many)\b/u;
const HELP = /^(?:how(?! many\b)|why|what(?! (?:people|employees|staff)\b)|when|where|explain)\b/u;
const DOCUMENT_PHRASE = /^(?:(?:yes|the|an|any) )*emergency contacts?\b/u;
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
const BARE_ONBASE = /^(?:in )?onbase$/u;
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

export const UNCLEAR_CHECK = "I started no check because your request includes words I cannot apply. I can check Emergency Contact documents for the rows you captured or for a workbook you name. "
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
const remainingWords = (plain: string) => plain.replace(COUNTED, "").split(" ").filter(word => word !== "");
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
  const request = NAMED_REQUEST.exec(text.trim().replace(LEAD, ""));
  if (request === null) return undefined;
  const target = request[1].replace(/^the\s+/iu, ""), ending = plainText(request[2]);
  if (!namesDocument(ending) || usesOnly(SELECTION_WORDS, plainText(target)) && !BARE_TITLE.test(request[1])) return undefined;
  if (!usesOnly(CHECK_WORDS, ending) || NAMES_PEOPLE.test(ending)) return "unclear";
  const filtered = FILTER.exec(target), sheet = filtered === null ? target : filtered[1], numbered = WORKSHEET.exec(sheet);
  return { title: normalizeCheckText(numbered === null ? sheet : numbered[1]), worksheet: numbered === null ? undefined : Number(numbered[2]),
    source: checkSource(ending), filter: filtered === null ? undefined : { header: normalizeCheckText(filtered[2]), value: normalizeCheckText(filtered[3]) } };
}

export const describesRows = (intent: NamedCheckIntent) => DESCRIBES_ROWS.test(intent.title);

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

function requestsCheck(plain: string): boolean {
  if (HELP.test(plain)) return false;
  return CHECK_COMMAND.test(plain) || NAMES_PEOPLE.test(plain) && (HAS_VERB.test(plain) || ASKS_ROWS.test(plain))
    || /\bwhose\b/u.test(plain) || /\bwho\b/u.test(plain) && HOLDS.test(plain);
}

function documentQuestion(plain: string): ScopedCheckRequest | "unclear" | undefined {
  if (!requestsCheck(plain) && (!DOCUMENT_PHRASE.test(plain) || HAS_VERB.test(plain) || !usesOnly(CHECK_WORDS, plain))) return undefined;
  if (!usesOnly(CHECK_WORDS, plain) || TITLED_SHEET.test(plain)) return "unclear";
  return { kind: "question", details: { document: "emergency-contact", source: checkSource(plain) } };
}

function otherDocumentQuestion(plain: string): ScopedCheckRequest | undefined {
  if (TITLED_SHEET.test(plain) || !OTHER_DOCUMENT.test(plain) || !NAMES_PEOPLE.test(plain) || !requestsCheck(plain)) return undefined;
  if (!CHECK_COMMAND.test(plain) && !NAMES_SOURCE.test(plain) || !usesOnly(CHECK_WORDS, plain.replace(OTHER_DOCUMENT_NAMES, ""))) return undefined;
  return { kind: "question", details: { document: undefined, source: checkSource(plain) } };
}

export function scopedCheckRequest(text: string, remembered: Readonly<{ details: ScopedCheckDetails; pending: boolean }> | undefined):
  ScopedCheckRequest | "unclear" | undefined {
  const plain = requestText(text), document = namesDocument(plain);
  if (remembered?.pending === false && BARE_ONBASE.test(plainText(text))) return undefined;
  const kind = remembered === undefined ? undefined : rememberedRequest(plain, document, remembered.pending);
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
