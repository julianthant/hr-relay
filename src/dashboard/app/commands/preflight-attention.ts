import { CHECK_COPY } from "../../surfaces/settings/preflight/preflight-check-copy.js";

const DATA_STORE_CHECK = "authority.health";

export function preflightAttention(report: {
  readonly results: readonly { readonly check: string; readonly status: string }[];
}): { sentence: string } | undefined {
  const names = report.results.flatMap(row => {
    const name = row.status === "fail" && row.check !== DATA_STORE_CHECK ? CHECK_COPY[row.check]?.name : undefined;
    return name === undefined ? [] : [name];
  });
  const [name] = names;
  if (name === undefined) return undefined;
  return { sentence: names.length > 1 ? `${names.length} checks failed` : `Check failed · ${name}` };
}
