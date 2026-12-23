import { Notice } from "../ds/ui.js";
import { useStreamNotice } from "../state/stream-notice.js";

export function ConnectionNotices({ streamDown, dayFailed, lifecycleFailed, frozenIso }: { streamDown: boolean; dayFailed: boolean; lifecycleFailed: boolean; frozenIso: string }) {
  const stream = useStreamNotice(streamDown, frozenIso);
  return (
    <>
      {!dayFailed && stream === "down" ? <Notice sticky tone="warning" title="Could not reach Relay" description="Reconnecting…" /> : null}
      {stream === "reconnected" ? <Notice tone="success" title="Reconnected" /> : null}
      {lifecycleFailed ? <Notice sticky tone="warning" title="Relay is running, but Pause and Quit are unavailable. Reopen the app." /> : null}
    </>
  );
}
