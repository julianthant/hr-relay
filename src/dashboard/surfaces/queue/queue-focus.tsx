import { useState, type ComponentProps, type ReactNode } from 'react';
import { BareButton, Tooltip, TooltipProvider } from '../../ds/ui.js';

export function FocusQueueHeader({ children }: { children?: ReactNode }) {
  return <div className="queue-filter-content">{children}</div>;
}

const HIDDEN_TEXT = ':scope > [data-queue-body] :is([data-queue-fact][data-cut], [data-queue-line][data-shortened])';

function isCutOnKeyboardFocus(button: HTMLButtonElement): boolean {
  if (!button.matches(':focus-visible')) return false;
  const card = button.parentElement;
  const texts = [...card?.querySelectorAll(':scope > [data-queue-body] :is([data-demo-row-title], [data-queue-line])') ?? []];
  const shown = texts.length > 0 ? texts : [button.firstElementChild ?? button];
  return shown.some(text => text.scrollWidth > text.clientWidth) || card?.querySelector(HIDDEN_TEXT) != null;
}

function UndescribedButton(props: ComponentProps<typeof BareButton>) {
  return <BareButton {...props} aria-describedby={undefined} />;
}

const NO_DETAILS: readonly string[] = [];

export function CutTitleButton({ fullTitle, details = NO_DETAILS, ...props }: ComponentProps<typeof BareButton> & { fullTitle: string; details?: readonly string[] }) {
  const [open, setOpen] = useState(false);
  const close = () => setOpen(false);
  const content = details.length === 0 ? fullTitle : <span className="min-w-0">{[fullTitle, ...details].map(text => <span key={text} className="block">{text}</span>)}</span>;
  const described = details.length === 0 ? {} : { 'aria-description': details.join(' · ') };
  return <TooltipProvider><Tooltip open={open} content={content} side="bottom" align="start" variant="wrap">
    <UndescribedButton {...props} {...described} onFocus={event => setOpen(isCutOnKeyboardFocus(event.currentTarget))}
      onBlur={close} onPointerDown={close} onKeyDown={event => { if (event.key === 'Escape') close(); }} />
  </Tooltip></TooltipProvider>;
}
