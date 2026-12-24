import { useState, type ComponentProps, type ReactNode } from 'react';
import { BareButton, Tooltip, TooltipProvider } from '../../ds/ui.js';

export function FocusQueueHeader({ children }: { children?: ReactNode }) {
  return <div className="queue-filter-content">{children}</div>;
}

function isCutOnKeyboardFocus(button: HTMLButtonElement): boolean {
  const title = button.parentElement?.querySelector(':scope > [data-queue-body] [data-queue-title-head]') ?? button.firstElementChild ?? button;
  return title.scrollWidth > title.clientWidth && button.matches(':focus-visible');
}

function UndescribedButton(props: ComponentProps<typeof BareButton>) {
  return <BareButton {...props} aria-describedby={undefined} />;
}

export function CutTitleButton({ fullTitle, ...props }: ComponentProps<typeof BareButton> & { fullTitle: string }) {
  const [open, setOpen] = useState(false);
  const close = () => setOpen(false);
  return <TooltipProvider><Tooltip open={open} content={fullTitle} side="bottom" align="start" variant="wrap">
    <UndescribedButton {...props} onFocus={event => setOpen(isCutOnKeyboardFocus(event.currentTarget))}
      onBlur={close} onPointerDown={close} onKeyDown={event => { if (event.key === 'Escape') close(); }} />
  </Tooltip></TooltipProvider>;
}
