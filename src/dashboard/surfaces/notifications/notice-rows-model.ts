import { formatInstantDate } from "../../lib/date-format.js";
import { itemClearable, itemSweepable, type NotificationItem } from "./notifications-view-model.js";

export type NoticeRowView = Readonly<{ key: string; items: readonly NotificationItem[]; text: string; detail: string }>;
export type NoticeSection = Readonly<{ label: string; rows: readonly NoticeRowView[] }>;

const BARE_ID = /^\d+$/u;
const LAST_FIRST = /^([^,·]+), ([^,·]+?)(?= · |$)/u;

function knownName({ kind, subject, workflow }: NotificationItem): string {
  if (kind === "storage" || subject === workflow) return "";
  return BARE_ID.test(subject) ? `ID ${subject}` : subject.replace(LAST_FIRST, "$2 $1");
}

export const personName = (item: NotificationItem): string => knownName(item) || item.workflow;

function rowKey(item: NotificationItem): string {
  const { event, at, mode } = item;
  if (event === undefined || at === undefined || mode === undefined || item.kind !== "run") return item.id;
  return JSON.stringify([event.kind, event.text, item.read, mode, formatInstantDate(at), item.gone === true, item.standing === true, itemClearable(item)]);
}

function listed(names: readonly string[]): string {
  return names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
}

function namedPeople(items: readonly NotificationItem[]): readonly string[] {
  const byName = new Map<string, Map<string, Set<string>>>();
  for (const item of items) {
    const name = knownName(item);
    if (name === "") continue;
    const kinds = byName.get(name) ?? new Map<string, Set<string>>();
    byName.set(name, kinds);
    if (item.personKey === undefined) continue;
    const [kind] = item.personKey.split(":");
    kinds.set(kind, (kinds.get(kind) ?? new Set<string>()).add(item.personKey));
  }
  return [...byName].flatMap(([name, kinds]) => Array<string>(Math.max(1, ...[...kinds.values()].map(keys => keys.size))).fill(name));
}

function people(items: readonly NotificationItem[]): string {
  const names = namedPeople(items), total = names.length + items.filter(item => knownName(item) === "").length;
  if (names.length === 0) return items.length > 1 ? `${items.length} runs` : "";
  const shown = total > 3 ? names.slice(0, 2) : names;
  return shown.length === total ? listed(shown) : `${shown.join(", ")} and ${total - shown.length} more`;
}

function occurrences(items: readonly NotificationItem[]): string {
  const total = items.reduce((sum, item) => sum + (item.count ?? 1), 0), unnamed = items.filter(item => knownName(item) === "").length;
  const onePerson = unnamed === 0 ? namedPeople(items).length === 1 : items.length === 1;
  return total > 1 && onePerson ? `${total} times` : "";
}

export function personDetail(item: NotificationItem, mixed: boolean): string {
  return [mixed && knownName(item) !== "" ? item.workflow : "", item.count !== undefined ? `${item.count} times` : ""].filter(Boolean).join(", ");
}

export const mixedWorkflows = (items: readonly NotificationItem[]): boolean => new Set(items.map(item => item.workflow)).size > 1;

export const rowClearable = (items: readonly NotificationItem[]): boolean => items.every(items.length > 1 ? itemSweepable : itemClearable);

function rowDetail(items: readonly NotificationItem[]): string {
  const [first] = items, workflow = mixedWorkflows(items) ? "" : first.workflow;
  const who = people(items), place = who !== "" && workflow !== "" ? `${who} in ${workflow}` : who || workflow;
  const subject = [place, occurrences(items)].filter(Boolean).join(", ");
  return [subject,
    first.event === undefined && !first.gone ? first.detail : "",
    first.mode === "dry-run" ? "Dry run" : "", first.gone ? "This run was deleted" : ""].filter(Boolean).join(" · ");
}

function noticeRows(items: readonly NotificationItem[]): readonly NoticeRowView[] {
  const byKey = new Map<string, NotificationItem[]>();
  for (const item of items) {
    const key = rowKey(item), members = byKey.get(key);
    if (members === undefined) byKey.set(key, [item]);
    else members.push(item);
  }
  return [...byKey].map(([key, members]) => ({ key, items: members, text: members[0].event?.text ?? members[0].title, detail: rowDetail(members) }));
}

const answersFirst = (a: NotificationItem, b: NotificationItem) => Number(b.first === true) - Number(a.first === true);

export function noticeSections(items: readonly NotificationItem[]): readonly NoticeSection[] {
  const needsYou = items.filter(item => item.standing === true || (item.priority && !item.read));
  const history = items.filter(item => item.readOnlyHistory === true && !needsYou.includes(item));
  const rest = items.filter(item => !needsYou.includes(item) && !history.includes(item));
  return [["Needs you", needsYou.sort(answersFirst)] as const, ["Earlier", rest] as const, ["History", history] as const]
    .filter(([, members]) => members.length > 0).map(([label, members]) => ({ label, rows: noticeRows(members) }));
}
