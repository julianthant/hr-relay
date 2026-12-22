import { normalizeCheckText } from "./check-workbook.js";

const NAMED_REQUEST = /^(?:please\s+)?check\s+(?:the\s+)?(.+?)\s+for\s+emergency\s+contact\s+(?:documents?|files?|forms?|filings?)\s*(in\s+onbase|(?:filed|uploaded)\s+by\s+relay|)\s*[.!?]?$/iu;
const FILTER = /^(.+?)\s+where\s+(.+?)\s+is\s+(.+)$/iu;
const WORKSHEET = /^(.+?)\s+worksheet\s+(\d{1,3})$/iu;
const SELECTION_TITLE = /^(?:(?:this|these|those|them|selected|filtered|matching|whole|entire|all)\b.*|sheet|worksheet|rows?|people|employees?)$/u;
const THIS_SHEET = /\b(?:this|these|those|(?:the\s+)?(?:selected|filtered|matching|whole|entire|all))\s+(?:sheet|worksheet|rows?|people|employees?)\b/iu;

const DOCUMENT = /\bemergency[\s-]+contacts?\b/iu;
const DOCUMENT_NOUN = /\bemergency[\s-]+contacts?\s+(?:documents?|forms?|files?|filings?)\b/iu;
const CONTACT_DETAIL = /\bemergency[\s-]+contacts?\s+(?:phone|number|name|address|e-?mail|detail|information)\b/iu;
const FILING = /\bon\s+file\b|\bin\s+onbase\b|\b(?:uploaded|filed|imported)\b/iu;
const HELP = /^(?:please\s+)?(?:(?:how|where)\s+(?:do|can|does|should)\b|what\s+(?:can|does|should)\b)/iu;
const OTHER_DOCUMENT = /(?<!\b(?:those|these|the|same|that|this|any)\s)\b(?:documents?|forms?|letters?|packets?)\b|\b[wi]-?\d+\b/iu;
const BY_RELAY = /\brelay\b|\bwe(?:['’]ve)?\s+(?:(?:have|already|actually|ever)\s+)*(?:uploaded|upload|filed|file|imported|import)\b/iu;
const ON_FILE = /\bon\s+file\b|\bcurrently\b|\bright\s+now\b/iu;
const IN_ONBASE = /\bin\s+onbase\b/iu;
const UPLOADED = /\b(?:uploaded|upload|filed|imported|import)\b/iu;
const ASKS_CHECK = /\b(?:check|verify|confirm)\b/iu;
const CHECK_TARGET = /\b(?:this|these|those|them|they|their|which|who|how\s+many|everyone|anyone|sheet|worksheet|rows?|people|employees?|check|verify|confirm)\b/iu;
const vocabulary = (...lines: readonly string[]) => lines.flatMap(line => line.split(" "));
const ANSWER_WORDS = vocabulary("emergency contact contacts document documents form forms file files filed uploaded imported by relay",
  "currently on in onbase right now the ones one those these them they that are do does have has had been i mean and please yes check from both an a",
  "people employees rows were was");
const FOLLOW_UP_WORDS = new Set([...ANSWER_WORDS, ...vocabulary("which who whose show list how many me is what about row of not no without missing",
  "valid employee id ids skipped invalid failed failures uncertain unclear unchecked checked found isn't aren't wasn't weren't haven't hasn't don't doesn't again result results still")]);
const ASKS_LIST = /\b(?:which|who|whose|show|list|how\s+many|what\s+about)\b/iu;
const EXPORT = /^(?:please\s+)?(?:export|download)\s+(?:it|this|that|(?:(?:the|this|that)\s+)?(?:check\s+)?(?:results?|check))(?:\s+(?:to|as)\s+a\s+spreadsheet)?\s*[.!?]?$/iu;
const FOLLOW_UPS = [
  ["unchecked", /\bunchecked\b|(?:\bnot|n't)\s+checked\b/u],
  ["failed", /\bfail(?:ed|ures)\b/u],
  ["uncertain", /\b(?:uncertain|unclear)\b/u],
  ["invalid", /\b(?:skipped|invalid)\b|\b(?:no|without|missing)\b.*\bids?\b|(?:\bnot|n't)\s+valid\b|n't\s+have\s+(?:a\s+)?valid\s+(?:employee\s+)?ids?\b/u],
  ["not-found", /\b(?:missing|not|without|no)\b|n't\b/u],
  ["found", /\b(?:found|have|has|filed|uploaded|on\s+file)\b/u],
] as const;
const REPEAT = /^(?:please\s+)?check\s+(?:(?:these(?:\s+rows)?|those(?:\s+rows)?|them|it|the\s+same\s+rows)\s+)?again\s*[.!?]?$/iu;
const SHORT_SOURCE = /^(?:please\s+|i\s+mean\s+)?(?:(?:filed|uploaded|imported)\s+by\s+relay|(?:currently\s+)?on\s+file(?:\s+in\s+onbase)?|in\s+onbase)\s*[.!]?$/iu;
const OTHER_SUBJECT = /\b(?:ucpath|kuali|crm|sharepoint|separations?|runs?|workflows?|notifications?|settings|logs?)\b/iu;
const NARROWED = /\b(?:where|except|excluding|other\s+than|if|provided\s+that)\b/iu;
const ADDED_CLAUSE = /\b(?:and|or)\s+(?!(?:currently|on\s+file|in\s+onbase|filed|uploaded|imported|by\s+relay)\b)\p{L}/iu;
const QUALIFIED_ROWS = /\b(?:people|employees?|rows?)\s+(?!(?:have|has|had|are|were|for|again)\b|(?:in|from|on)\s+(?:this|the)\s+(?:sheet|worksheet)\b)\p{L}/iu;
const DOCUMENT_QUALIFIER = /\s+(?:with|without)\s+(?:(?:an?|no|any)\s+)?(?=emergency[\s-]+contacts?\b)/giu;
const ASKED_SCOPE = {
  sheet: /\b(?:(?:whole|entire)\s+(?:sheet|worksheet)|all\s+(?:the\s+)?(?:\d+\s+)?(?:sheet|worksheet|rows?|people|employees?))\b/iu,
  selected: /\bselected\s+(?:rows?|people|employees?)\b/iu,
  filtered: /\b(?:filtered|matching)\s+(?:rows?|people|employees?)\b/iu,
};

export type CheckSource = "relay-filing" | "onbase-presence";
export type CheckFollowUp = "export" | typeof FOLLOW_UPS[number][0];
export type ScopedCheckDetails = Readonly<{ document: "emergency-contact" | undefined; source: CheckSource | undefined }>;

export function namedCheckIntent(text: string) {
  const request = NAMED_REQUEST.exec(text.trim());
  if (request === null) return undefined;
  const filtered = FILTER.exec(request[1]);
  const target = filtered === null ? request[1] : filtered[1];
  const numbered = WORKSHEET.exec(target);
  const phrase = normalizeCheckText(request[2]);
  const source: CheckSource | undefined = phrase === "" ? undefined : phrase.startsWith("in") ? "onbase-presence" : "relay-filing";
  return { title: normalizeCheckText(numbered === null ? target : numbered[1]), worksheet: numbered === null ? undefined : Number(numbered[2]), source,
    filter: filtered === null ? undefined : { header: normalizeCheckText(filtered[2]), value: normalizeCheckText(filtered[3]) } };
}

export const namesSelection = (intent: NonNullable<ReturnType<typeof namedCheckIntent>>) => intent.worksheet === undefined && SELECTION_TITLE.test(intent.title);
export const refersToSheet = (text: string) => THIS_SHEET.test(text) || Object.values(ASKED_SCOPE).some(pattern => pattern.test(text));
export const narrowsSelection = (text: string) =>
  NARROWED.test(text) || ADDED_CLAUSE.test(text) || QUALIFIED_ROWS.test(text.replace(DOCUMENT_QUALIFIER, " have "));
export const answersSource = (text: string) => SHORT_SOURCE.test(text.trim());

export function mismatchesScope(text: string, kind: keyof typeof ASKED_SCOPE): boolean {
  return Object.entries(ASKED_SCOPE).some(([asked, pattern]) => asked !== kind && pattern.test(text));
}

const words = (text: string) => text.toLowerCase().replaceAll("\u2019", "'").match(/[\p{L}\p{N}']+/gu) ?? [];
const answersCheck = (text: string) => REPEAT.test(text.trim()) || FILING.test(text)
  && words(text.replace(/^\s*(?:what|how)\s+about\s/iu, "")).every(word => ANSWER_WORDS.includes(word));

export function checkFollowUp(text: string, source: CheckSource): CheckFollowUp | undefined {
  if (EXPORT.test(text.trim())) return "export";
  const { relay, onFile } = namedSources(text), relayWords = relay || UPLOADED.test(text);
  if (refersToSheet(text) || DOCUMENT.test(text) || !ASKS_LIST.test(text)) return undefined;
  if (!words(text).every(word => FOLLOW_UP_WORDS.has(word))) return undefined;
  if (source === "relay-filing" ? onFile : relayWords) return undefined;
  const plain = words(text).join(" ");
  return FOLLOW_UPS.find(([, pattern]) => pattern.test(plain))?.[0];
}

function namedSources(text: string) {
  const relay = BY_RELAY.test(text), onFile = ON_FILE.test(text) || IN_ONBASE.test(text) && !UPLOADED.test(text);
  return { relay, onFile };
}

function requestsCheck(text: string, document: boolean, remembered: ScopedCheckDetails | undefined): boolean {
  if (HELP.test(text.trim()) || OTHER_SUBJECT.test(text) || CONTACT_DETAIL.test(text)) return false;
  if (document) {
    const answersDocument = remembered !== undefined && remembered.document === undefined && words(text).every(word => ANSWER_WORDS.includes(word));
    return FILING.test(text) || DOCUMENT_NOUN.test(text) && (CHECK_TARGET.test(text) || answersDocument);
  }
  if (remembered !== undefined && answersCheck(text)) return true;
  return OTHER_DOCUMENT.test(text) && (ASKS_CHECK.test(text) || CHECK_TARGET.test(text) && FILING.test(text));
}

function rememberedSource(text: string, remembered: ScopedCheckDetails | undefined): CheckSource | undefined {
  return UPLOADED.test(text) && remembered?.source === "onbase-presence" ? undefined : remembered?.source;
}

export function scopedCheckDetails(text: string, remembered?: ScopedCheckDetails): ScopedCheckDetails | undefined {
  const { relay, onFile } = namedSources(text), document = DOCUMENT.test(text), named = relay || onFile;
  if (!requestsCheck(text, document, remembered)) return undefined;
  const source = relay ? "relay-filing" : "onbase-presence";
  return { document: document ? "emergency-contact" : OTHER_DOCUMENT.test(text) ? undefined : remembered?.document,
    source: relay && onFile ? undefined : named ? source : rememberedSource(text, remembered) };
}

export function scopedCheckQuestion({ document, source }: ScopedCheckDetails): string | undefined {
  if (document === undefined && source === undefined) return "Which document should I check for, and which records should I use? Relay can check Emergency Contact documents. "
    + "Answer \"Emergency Contact documents filed by Relay\" or \"Emergency Contact documents currently on file\".";
  if (document === undefined) return "Which document should I check for? Relay can check Emergency Contact documents.";
  if (source === undefined) return "Do you want Emergency Contact documents filed by Relay, or the ones currently on file in OnBase? Answer \"filed by Relay\" or \"currently on file\".";
  return undefined;
}
