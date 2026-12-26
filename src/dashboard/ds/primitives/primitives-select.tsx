import { Children, forwardRef, isValidElement, useRef, useState, type DOMAttributes, type ForwardedRef, type ReactNode, type SelectHTMLAttributes } from "react";
import { cn } from "../../lib/class-names.js";
import { Select as BaseSelect, SelectTrigger, SelectValue, SelectContent, SelectGroup, SelectItem } from "./base-select.js";
import { Tooltip } from "./primitives-core.js";
import { useFieldControl } from "./field-control-model.js";

interface SelectOption {
  value: string;
  label: ReactNode;
  disabled: boolean;
}

function assignRef(ref: ForwardedRef<HTMLButtonElement>, node: HTMLButtonElement | null) {
  if (typeof ref === "function") ref(node);
  else if (ref) ref.current = node;
}

function collectOptions(nodes: ReactNode, options: SelectOption[]) {
  Children.forEach(nodes, child => {
    if (!isValidElement<{ value?: string | number; children?: ReactNode; disabled?: boolean }>(child)) return;
    if (child.type === "option") options.push({ value: String(child.props.value ?? ""), label: child.props.children, disabled: !!child.props.disabled });
    else if (child.props.children) collectOptions(child.props.children, options);
  });
}

export const Select = forwardRef<HTMLButtonElement,
  Omit<SelectHTMLAttributes<HTMLSelectElement>, keyof DOMAttributes<HTMLSelectElement>> & Omit<DOMAttributes<HTMLButtonElement>, "onChange" | "children"> & {
    children: ReactNode; variant?: "field" | "toolbar"; icon?: ReactNode;
    onChange?: (event: { target: { value: string }; currentTarget: { value: string } }) => void;
  }
>(function Select({ className, children, variant = "field", icon, value, defaultValue, onChange, name, required, form, disabled, size: _nativeSize, ...props }, ref) {
  const field = useFieldControl();
  const trigger = useRef<HTMLButtonElement>(null);
  const [portalContainer, setPortalContainer] = useState<HTMLElement | null>(null);
  const options: SelectOption[] = [];
  collectOptions(children, options);
  const initial = defaultValue === undefined ? options[0]?.value : String(defaultValue);
  const selected = value === undefined ? undefined : String(value);
  const openChange = (open: boolean) => { if (open) setPortalContainer(trigger.current?.closest<HTMLElement>('[role="dialog"]') ?? null); };
  const bindTrigger = (node: HTMLButtonElement | null) => {
    trigger.current = node;
    assignRef(ref, node);
  };
  const triggerClass = cn("ds-select-control w-full min-w-0 bg-[var(--ds-control-bg)] text-[color:var(--ds-control-fg)]",
    variant === "toolbar" ? "h-[var(--ds-h-toolbar)] w-auto shrink-0 text-caption" : "h-[var(--ds-h-md)]", className);
  return <BaseSelect modal={false} onOpenChange={openChange} value={selected} defaultValue={initial}
    onValueChange={next => { if (next !== null) onChange?.({ target: { value: next }, currentTarget: { value: next } }); }}
    name={name} required={required} form={form} disabled={disabled ?? field.disabled}
    items={options.map(option => ({ value: option.value, label: option.label }))}>
    <SelectValue render={display => <Tooltip content={display.children} whenCut>
      <SelectTrigger data-value={selected} ref={bindTrigger} {...field} {...props} className={triggerClass}>
        {icon}<span {...display} />
      </SelectTrigger>
    </Tooltip>} />
    <SelectContent container={portalContainer} align="start" alignItemWithTrigger={false}>
      <SelectGroup>{options.map(option => <SelectItem key={option.value} data-value={option.value} value={option.value} disabled={option.disabled}>{option.label}</SelectItem>)}</SelectGroup>
    </SelectContent>
  </BaseSelect>;
});
