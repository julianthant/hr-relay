import { Check, CircleAlert, TriangleAlert } from "lucide-react";
import { useEffect, useRef, type ReactNode } from "react";
import { Button, Spinner } from "../../ds/ui.js";
import { dsIcon } from "../../ds/theme/tokens.js";
import { RunList, RunListRow } from "../../ds/primitives/run-list.js";
import { failedCheckSentence, type RunCheckRow, type RunChecksState } from "./run-checks-model.js";

const USUAL_CHECKS = [
  { check: "secrets.ucpath-sso", title: "UCSD sign-in", passed: "UCSD sign-in saved" },
  { check: "browser.assets", title: "Browser tools", passed: "Browser tools" },
  { check: "config.valid", title: "Relay settings", passed: "Relay settings" },
] as const;
const OTHER_CHECKS = { check: "other", title: "Other checks", passed: "Other checks" } as const;

const MARK = {
  pass: <Check aria-hidden className={`${dsIcon.md} text-ui-positive`} />,
  warning: <TriangleAlert aria-hidden className={`${dsIcon.md} text-ui-warning`} />,
  fail: <CircleAlert aria-hidden className={`${dsIcon.md} text-ui-danger`} />,
};

type ChecksActions = { onFix: (item: RunCheckRow) => void; onRecheck: ((check?: string) => void) | null };

function passedChecks(rows: readonly RunCheckRow[]) {
  const passed = new Set(rows.filter(row => row.verdict === "pass").map(row => row.check));
  const named = USUAL_CHECKS.filter(({ check }) => passed.has(check));
  return passed.size > named.length ? [...named, OTHER_CHECKS] : named;
}

function NamedMark({ name, children }: { name: string; children: ReactNode }) {
  return <span role="img" aria-label={name} className="flex shrink-0">{children}</span>;
}

function ResultMark({ verdict }: { verdict: RunCheckRow["verdict"] }) {
  return <span className="flex shrink-0 transition-[opacity,scale] duration-[160ms] ease-out starting:scale-70 starting:opacity-0 motion-reduce:transition-none">{MARK[verdict]}</span>;
}

function RowEnd({ item, onFix, onRecheck }: ChecksActions & { item: RunCheckRow }) {
  if (item.verdict === "warning") return <span className="flex items-center gap-2 text-body text-ui-secondary">Warning<ResultMark verdict="warning" /></span>;
  if (item.unverified && onRecheck !== null) return <>
    <NamedMark name="Failed"><ResultMark verdict="fail" /></NamedMark>
    <Button variant="secondary" size="sm" onClick={() => onRecheck(item.check)} aria-label={`Check again: ${item.title}`}>Check again</Button>
  </>;
  if (item.fix === undefined) return <span className="flex items-center gap-2 text-body text-ui-secondary">Failed<ResultMark verdict="fail" /></span>;
  return <Button variant="danger" size="sm" data-run-check-fix={item.check} onClick={() => onFix(item)}>{item.fix.label}</Button>;
}

function checksStatus(checks: RunChecksState): string | undefined {
  if (checks.state === "checking") return "Checking";
  if (checks.state === "sample-read-only") return "Not checked";
  if (checks.state === "unavailable") return undefined;
  const warnings = checks.rows.filter(row => row.verdict === "warning").length;
  return failedCheckSentence(checks) ?? (warnings === 0 ? "All checks passed" : `${warnings} ${warnings === 1 ? "warning" : "warnings"}`);
}

function PendingChecks() {
  return <>{[...USUAL_CHECKS, OTHER_CHECKS].map(({ check, title }) =>
    <RunListRow key={check} title={title}>
      <NamedMark name="Checking"><span aria-hidden className="flex"><Spinner label="Checking" className={`${dsIcon.md} [animation-duration:900ms]`} /></span></NamedMark>
    </RunListRow>)}</>;
}

function CheckResults({ rows, onFix, onRecheck }: ChecksActions & { rows: readonly RunCheckRow[] }) {
  return <>
    {rows.filter(row => row.verdict !== "pass").map(item =>
      <RunListRow
        key={item.check}
        title={<span data-run-check={item.check} tabIndex={-1} className="outline-none">{item.title}</span>}
        description={item.description}
        wrapNote
      >
        <RowEnd item={item} onFix={onFix} onRecheck={onRecheck} />
      </RunListRow>)}
    {passedChecks(rows).map(({ check, passed }) =>
      <RunListRow key={check} title={<span data-check-result={check} tabIndex={-1} className="outline-none">{passed}</span>}>
        <NamedMark name="Passed"><ResultMark verdict="pass" /></NamedMark>
      </RunListRow>)}
  </>;
}

function UnreadChecks({ message, onRecheck }: { message: string; onRecheck: ChecksActions["onRecheck"] }) {
  return <div role="alert">
    <RunListRow title={onRecheck === null ? message : message.replace(/ (?:Check|Try) again\.$/u, "")}>
      {onRecheck !== null && <Button variant="secondary" size="sm" onClick={() => onRecheck()}>Check again</Button>}
    </RunListRow>
  </div>;
}

function useFocusRecheckedRow(state: RunChecksState["state"]) {
  const rechecked = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (state === "checking" || rechecked.current === undefined) return;
    const row = `[data-run-check="${rechecked.current}"], [data-check-result="${rechecked.current}"], [data-check-result="other"]`;
    if (document.activeElement?.matches(".launch-dialog")) document.querySelector<HTMLElement>(row)?.focus();
    rechecked.current = undefined;
  }, [state]);
  return rechecked;
}

export function RunChecksStage({ checks, onFix, onRecheck }: { checks: RunChecksState; onFix: ChecksActions["onFix"]; onRecheck: (() => void) | null }) {
  const rechecked = useFocusRecheckedRow(checks.state);
  const recheck = onRecheck === null ? null : (check?: string) => {
    rechecked.current = check;
    onRecheck();
  };
  return <section aria-label="Checks" className="launch-section">
    <div className="launch-section-head"><h3>Checks</h3></div>
    <div role="status" className="sr-only">{checksStatus(checks)}</div>
    <RunList label="Check results" fullLines>
      {checks.state === "checking" && <PendingChecks />}
      {checks.state === "sample-read-only" && <RunListRow title="Not checked" dimmed />}
      {checks.state === "unavailable" && <UnreadChecks message={checks.message} onRecheck={recheck} />}
      {checks.state === "ready" && <CheckResults rows={checks.rows} onFix={onFix} onRecheck={recheck} />}
    </RunList>
  </section>;
}
