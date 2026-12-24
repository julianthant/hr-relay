import { EidSchema } from "../../../rules/identity/ids.js";
import type { DailyRecord } from "../../../models/dashboard/daily-records.js";
import type { DailyRecordKey } from "./daily-records-evidence.js";

const searchWords = (text: string) => text.normalize("NFKD").replace(/[\p{M}'’]/gu, "").toLowerCase()
  .split(/[^\p{L}\p{N}]+/u).filter(word => word !== "");

export function searchDailyRecords(rows: readonly DailyRecord[], search: string | undefined, keyOf: DailyRecordKey): readonly DailyRecord[] {
  if (search === undefined) return rows;
  const words = searchWords(search).map(text => {
    const eid = EidSchema.safeParse(text).data;
    return { text, key: eid === undefined ? undefined : keyOf(eid) };
  });
  if (words.length === 0) return [];
  return rows.filter(({ person, identityRestricted }) => {
    if (person === null || identityRestricted) return false;
    const name = searchWords(person.label ?? "");
    return words.every(({ text, key }) => person.key === key || name.some(word => word.includes(text)));
  });
}
