import { useContext } from "react";
import { Check, CircleAlert, TriangleAlert } from "lucide-react";
import { Banner, Button, Spinner } from "../../ds/ui.js";
import { dsIcon } from "../../ds/theme/tokens.js";
import { FailureNotice } from "../../ds/primitives/failure-notice.js";
import { RunList, RunListRow } from "../../ds/primitives/run-list.js";
import { RunAssistantContext } from "./run-assistant-model.js";
import { failedCheckSentence, type RunCheckRow, type RunChecksState } from "./run-checks-model.js";

const STATUS = "flex items-center gap-2 text-body text-ui-secondary";

function RowEnd({ item, onFix, onRecheck }: { item: RunCheckRow; onFix: (item: RunCheckRow) => void; onRecheck: (() => void) | null }) {
  if (item.verdict === "warning") return <span className={STATUS}><TriangleAlert aria-hidden className={`${dsIcon.md} text-ui-warning`} />Warning</span>;
  if (item.unverified && onRecheck !== null) return <Button variant="secondary" size="sm" onClick={onRecheck} aria-label={`Check again: ${item.title}`}>Check again</Button>;
  if (item.fix === undefined) return <span className={STATUS}><CircleAlert aria-hidden className={`${dsIcon.md} text-ui-danger`} />Failed</span>;
  return <Button variant="danger" size="sm" data-run-check-fix={item.check} onClick={() => onFix(item)}>{item.fix.label}</Button>;
}

function UnavailableChecks({ message, onRecheck }: { message: string; onRecheck: (() => void) | null }) {
  return <FailureNotice sentence={message} action={onRecheck === null ? undefined : { label: "Check again", onClick: onRecheck }} />;
}

function ChecksStatus({ checks, problems }: { checks: RunChecksState; problems: readonly RunCheckRow[] }) {
  const cls = checks.state === "checking" ? STATUS : checks.state === "sample-read-only" ? "basis-full" : "sr-only";
  return <div role="status" className={cls}>
    {checks.state === "checking" && <><span aria-hidden><Spinner label="Checking" className={dsIcon.md} /></span><span className="sr-only">Checking</span></>}
    {checks.state === "sample-read-only" && <Banner tone="info" role="presentation" title={checks.message} />}
    {checks.state === "ready" && (failedCheckSentence(checks) ?? (problems.length === 0 ? "All checks passed" : `${problems.length} ${problems.length === 1 ? "warning" : "warnings"}`))}
  </div>;
}

export function RunChecksStage({ checks, onFix, onRecheck }: { checks: RunChecksState; onFix: (item: RunCheckRow) => void; onRecheck: (() => void) | null }) {
  const assistant = useContext(RunAssistantContext);
  const rows = checks.state === "ready" ? checks.rows : [];
  const problems = rows.filter(row => row.verdict !== "pass");
  return <section aria-label="Checks" className="launch-section">
    <div className="launch-section-head">
      <div className="flex-wrap">
        <h3>Checks</h3>
        <ChecksStatus checks={checks} problems={problems} />
        {assistant && <Button variant="ghost" size="sm" data-ask-assistant onClick={assistant.ask}>Ask Assistant</Button>}
      </div>
    </div>
    {checks.state === "unavailable" && <UnavailableChecks message={checks.message} onRecheck={onRecheck} />}
    {checks.state === "ready" && problems.length === 0 && <RunList label="Check results"><RunListRow title="Ready to start" lead={<Check aria-hidden className={`${dsIcon.lg} text-ui-positive`} />} /></RunList>}
    {checks.state === "ready" && problems.length > 0 && <RunList label="Check results">
      {problems.map(item =>
        <RunListRow
          key={item.check}
          title={<span data-run-check={item.check} tabIndex={-1} className="outline-none">{item.title}</span>}
          description={item.description}
          wrapNote
        >
          <RowEnd item={item} onFix={onFix} onRecheck={onRecheck} />
        </RunListRow>)}
    </RunList>}
  </section>;
}
