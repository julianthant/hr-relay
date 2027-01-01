import { createErrorCatalogFailure, formatErrorCatalogFailure } from "../../../../models/failures/error-catalog.js";
import { useMemo, useRef, useState } from "react";
import type { NativePathField } from "../../../../models/dashboard/native-path-picker.js";
import { PathControl } from "../../../ds/ui.js";
import { useDashboardClient, useDashboardCommandBinding } from "../../../state/client-context-model.js";

export function SettingsPathPicker({ field, label, value, disabled, onSelected }: {
  field: NativePathField; label: string; value: string; disabled: boolean; onSelected: (path: string) => void;
}) {
  const client = useDashboardClient();
  const binding = useDashboardCommandBinding();
  const request = useMemo(() => ({ client, scope: binding?.scope, field, value, disabled }), [client, binding?.scope, field, value, disabled]);
  const currentRequest = useRef(request);
  currentRequest.current = request;
  const wrapper = useRef<HTMLDivElement>(null);
  const [status, setStatus] = useState<{ request: typeof request; busy: boolean; error?: string }>();
  const current = status?.request === request ? status : undefined;
  const pick = async () => {
    const node = wrapper.current;
    if (!node || disabled || currentRequest.current !== request) return;
    const isCurrent = () => wrapper.current === node && currentRequest.current === request;
    setStatus({ request, busy: true });
    let error: string | undefined;
    try {
      const response = await client.pickSettingsPath({ field, initialPath: value });
      if (!isCurrent()) return;
      if (response.state === "selected") onSelected(response.path);
      else if (response.state === "unavailable") error = formatErrorCatalogFailure(createErrorCatalogFailure({
        busy: "SETTINGS_PATH_PICKER_BUSY" as const,
        timeout: "SETTINGS_PATH_PICKER_TIMEOUT" as const,
        "unsupported-platform": "SETTINGS_PATH_PICKER_UNSUPPORTED" as const,
        "dialog-failed": "SETTINGS_PATH_PICKER_FAILED" as const,
      }[response.reason], {})).text;
    } catch {
      if (isCurrent()) error = formatErrorCatalogFailure(createErrorCatalogFailure("SETTINGS_PATH_PICKER_FAILED", {})).text;
    } finally {
      if (isCurrent()) setStatus({ request, busy: false, error });
    }
  };
  return <div ref={wrapper} className="settings-path-picker">
    <PathControl value={value} label={label} onChange={() => { void pick(); }} disabled={disabled} busy={current?.busy ?? false} />
    {current?.error !== undefined && <p role="alert" className="settings-path-picker-error">{current.error}</p>}
  </div>;
}
