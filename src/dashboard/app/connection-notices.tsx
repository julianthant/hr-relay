import { FailureNotice, Notice } from "../ds/ui.js";
import { useStreamNotice } from "../state/stream-notice.js";

export function ConnectionNotices({ streamDown, dayFailed, lifecycleFailed, frozenIso }: { streamDown: boolean; dayFailed: boolean; lifecycleFailed: boolean; frozenIso: string }) {
  const stream = useStreamNotice(streamDown, frozenIso);
  return (
    <>
      {!dayFailed && stream === "down" ? <Notice hideDuringModal tone="warning" sticky="pinned" title="Could not reach Relay, reconnecting" /> : null}
      {stream === "reconnected" ? <Notice hideDuringModal tone="success" title="Reconnected" /> : null}
      {lifecycleFailed ? <FailureNotice form="row" sentence="Reopen the app to pause or quit Relay" /> : null}
    </>
  );
}
