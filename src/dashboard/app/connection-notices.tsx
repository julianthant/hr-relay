import { Notice } from "../ds/ui.js";
import { useStreamNotice } from "../state/stream-notice.js";

export function ConnectionNotices({ streamDown, dayFailed, lifecycleFailed, frozenIso }: { streamDown: boolean; dayFailed: boolean; lifecycleFailed: boolean; frozenIso: string }) {
  const stream = useStreamNotice(streamDown, frozenIso);
  return (
    <>
      {!dayFailed && stream === "down" ? <Notice sticky tone="warning" title="Can't reach Relay" description="Reconnecting…" /> : null}
      {stream === "reconnected" ? <Notice tone="success" title="Reconnected" /> : null}
      {lifecycleFailed ? <Notice sticky tone="warning" title="Pause and quit controls are unavailable" description="Relay is running; reopen the app to restore them." /> : null}
    </>
  );
}
