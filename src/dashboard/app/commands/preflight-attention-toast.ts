import { CHECK_COPY } from "../../surfaces/settings/preflight/preflight-check-copy.js";

const DATA_STORE_CHECK = "authority.health";

export interface PreflightAttentionToast {
  readonly tone: "warning";
  readonly title: string;
  readonly name?: string;
}

export function preflightAttentionToast(report: {
  readonly results: readonly { readonly check: string; readonly status: string }[];
}): PreflightAttentionToast | undefined {
  const names = report.results.flatMap(row => {
    const name = row.status === "fail" && row.check !== DATA_STORE_CHECK ? CHECK_COPY[row.check]?.name : undefined;
    return name === undefined ? [] : [name];
  });
  const [name] = names;
  if (name === undefined) return undefined;
  if (names.length > 1) return { tone: "warning", title: `${String(names.length)} checks need attention in Settings` };
  return { tone: "warning", title: `${name} needs attention in Settings`, name };
}
