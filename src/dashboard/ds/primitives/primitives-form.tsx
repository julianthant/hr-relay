import { Input as HeroInput } from "@heroui/react";
import { useState, type ReactNode } from "react";
import { Upload } from "lucide-react";
import { cn } from "../../lib/class-names.js";
import { dsBorder, dsFocusWithin, dsIcon, dsMotion, dsRadius, dsText } from "../theme/tokens.js";

export function Dropzone({
  label,
  accept,
  hint,
  busy,
  busyLabel = "Reading…",
  onFile,
  className,
}: {
  label: ReactNode;
  accept?: string;
  hint?: ReactNode;
  busy?: boolean;
  busyLabel?: string;
  onFile: (file: File) => void;
  className?: string;
}) {
  const [depth, setDepth] = useState(0);
  const over = depth > 0 && busy !== true;

  const take = (list: FileList | null): void => {
    const file = list?.item(0);
    if (file === null || file === undefined) return;
    onFile(file);
  };

  return (
    <label
      onDragEnter={(event) => {
        event.preventDefault();
        setDepth((current) => current + 1);
      }}
      onDragOver={(event) => event.preventDefault()}
      onDragLeave={() => setDepth((current) => Math.max(0, current - 1))}
      onDrop={(event) => {
        event.preventDefault();
        setDepth(0);
        if (busy === true) return;
        take(event.dataTransfer.files);
      }}
      className={cn(
        "flex flex-col items-center justify-center gap-[var(--ds-space-tight)]",
        "border-dashed p-[var(--ds-space-section)] text-center",
        dsBorder.base,
        dsRadius.lg,
        dsFocusWithin,
        dsMotion.base,
        over
          ? "border-[color:var(--ds-accent)] bg-[color:var(--ds-accent-quiet)]"
          : "bg-[color:var(--ds-recess-bg)] hover:border-[color:var(--ds-border-loud)]",
        busy === true ? "cursor-progress opacity-70" : "cursor-pointer",
        className,
      )}
    >
      <HeroInput
        type="file"
        accept={accept}
        disabled={busy}
        className="sr-only"
        onChange={(event) => {
          take(event.currentTarget.files);
          event.currentTarget.value = "";
        }}
      />
      <Upload
        aria-hidden
        className={cn(dsIcon.lg, over ? "text-[color:var(--ds-accent)]" : "text-[color:var(--ds-fg-faint)]")}
      />
      <span className={cn(dsText.ui, "font-medium text-[color:var(--ds-fg)]")}>
        {busy === true ? busyLabel : label}
      </span>
      {hint !== undefined && (
        <span className={cn(dsText.meta, "text-[color:var(--ds-fg-muted)]")}>{hint}</span>
      )}
    </label>
  );
}
