import { Check, CircleAlert, TriangleAlert } from "lucide-react";
import { Button, Spinner } from "../../ds/ui.js";
import { dsIcon } from "../../ds/theme/tokens.js";
import { FailureNotice } from "../../ds/primitives/failure-notice.js";
import { RunList, RunListRow } from "../../ds/primitives/run-list.js";
import { failedCheckSentence, type RunCheckRow, type RunChecksState } from "./run-checks-model.js";

const PASSED_TITLES = [["secrets.ucpath-sso", "UCSD sign-in saved"], ["browser.assets", "Browser tools"], ["config.valid", "Relay settings"]] as const;

const MARK = {
  pass: <Check role="img" aria-label="Passed" className={`${dsIcon.md} shrink-0 text-ui-positive`} />,
  warning: <TriangleAlert aria-hidden className={`${dsIcon.md} shrink-0 text-ui-warning`} />,
  fail: <CircleAlert aria-hidden className={`${dsIcon.md} shrink-0 text-ui-danger`} />,
};

type ChecksActions = { onFix: (item: RunCheckRow) => void; onRecheck: (() => void) | null };

function passedTitles(rows: readonly RunCheckRow[]): readonly string[] {
  const passed = new Set(rows.filter(row => row.verdict === "pass").map(row => row.check));
  const named = PASSED_TITLES.filter(([check]) => passed.has(check)).map(([, title]) => title);
  return passed.size > named.length ? [...named, "Other checks"] : named;
}

function RowEnd({ item, onFix, onRecheck }: ChecksActions & { item: RunCheckRow }) {
  if (item.verdict === "warning") return <span className="text-body text-ui-secondary">Warning</span>;
  if (item.unverified && onRecheck !== null) return <Button variant="secondary" size="sm" onClick={onRecheck} aria-label={`Check again: ${item.title}`}>Check again</Button>;
  if (item.fix === undefined) return <span className="text-body text-ui-secondary">Failed</span>;
  return <Button variant="danger" size="sm" data-run-check-fix={item.check} onClick={() => onFix(item)}>{item.fix.label}</Button>;
}

function checksStatus(checks: RunChecksState): string | undefined {
  if (checks.state === "checking") return "Checking";
  if (checks.state === "sample-read-only") return "Not checked";
  if (checks.state === "unavailable") return undefined;
  const warnings = checks.rows.filter(row => row.verdict === "warning").length;
  return failedCheckSentence(checks) ?? (warnings === 0 ? "All checks passed" : `${warnings} ${warnings === 1 ? "warning" : "warnings"}`);
}

function PassedChecks({ titles }: { titles: readonly string[] }) {
  if (titles.length === 0) return null;
  return <div className="py-1.5">
    {titles.map(title => <div key={title} className="ds-run-row flex h-8 items-center gap-[var(--ds-space-base)] text-[length:var(--ds-row-title)] text-ui-primary">{MARK.pass}{title}</div>)}
  </div>;
}

function CheckResults({ rows, onFix, onRecheck }: ChecksActions & { rows: readonly RunCheckRow[] }) {
  return <>
    {rows.filter(row => row.verdict !== "pass").map(item =>
      <RunListRow
        key={item.check}
        lead={MARK[item.verdict]}
        title={<span data-run-check={item.check} tabIndex={-1} className="outline-none">{item.title}</span>}
        description={item.description}
        wrapNote
      >
        <RowEnd item={item} onFix={onFix} onRecheck={onRecheck} />
      </RunListRow>)}
    <PassedChecks titles={passedTitles(rows)} />
  </>;
}

export function RunChecksStage({ checks, onFix, onRecheck }: ChecksActions & { checks: RunChecksState }) {
  return <section aria-label="Checks" className="launch-section">
    <div className="launch-section-head"><h3>Checks</h3></div>
    <div role="status" className="sr-only">{checksStatus(checks)}</div>
    <RunList label="Check results">
      {checks.state === "checking" && <RunListRow title="Checking" lead={<span aria-hidden className="flex"><Spinner label="Checking" className={dsIcon.md} /></span>} />}
      {checks.state === "sample-read-only" && <RunListRow title="Not checked" dimmed />}
      {checks.state === "unavailable" && <FailureNotice className="py-2" sentence={checks.message} action={onRecheck === null ? undefined : { label: "Check again", onClick: onRecheck }} />}
      {checks.state === "ready" && <CheckResults rows={checks.rows} onFix={onFix} onRecheck={onRecheck} />}
    </RunList>
  </section>;
}
