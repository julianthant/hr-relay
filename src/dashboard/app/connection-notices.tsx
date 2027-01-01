import { DelayedSpinner, FailureNotice, Notice } from "../ds/ui.js";
import { useStreamNotice } from "../state/stream-notice.js";

export function DateCheckNotice({ failed, retry }: { failed: boolean; retry: () => void }) {
  return failed
    ? <FailureNotice form="row" sentence="Could not check the date" action={{ label: "Retry", onClick: retry }} />
    : <DelayedSpinner label="Checking date" />;
}

export function ConnectionNotices({ streamDown, dayFailed, lifecycleFailed, frozenIso }: { streamDown: boolean; dayFailed: boolean; lifecycleFailed: boolean; frozenIso: string }) {
  const stream = useStreamNotice(streamDown, frozenIso);
  return (
    <>
      {!dayFailed && stream === "down" ? <Notice sticky tone="warning" title="Could not reach Relay, reconnecting" /> : null}
      {stream === "reconnected" ? <Notice tone="success" title="Reconnected" /> : null}
      {lifecycleFailed ? <Notice sticky tone="warning" title="Reopen the app to pause or quit Relay" /> : null}
    </>
  );
}
