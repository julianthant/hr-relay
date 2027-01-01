import * as React from "react"
import { Menu as MenuPrimitive } from "@base-ui/react/menu"
import { cn } from "../../lib/class-names.js"

import { ChevronRightIcon } from "lucide-react"
import { OverlayLayerPresence } from "./primitives-overlay.js"

const MenuPortalContext = React.createContext<HTMLElement | null>(null);

function DropdownMenu({ onOpenChange, ...props }: MenuPrimitive.Root.Props) {
  const [container, setContainer] = React.useState<HTMLElement | null>(null);
  return <MenuPortalContext.Provider value={container}><MenuPrimitive.Root data-slot="dropdown-menu" modal={false} {...props}
    onOpenChange={(open, details) => {
      if (open) {
        const target = details.event.target;
        setContainer((target instanceof Element ? target.closest<HTMLElement>('[role="dialog"]') : null) ?? (document.activeElement instanceof Element ? document.activeElement.closest<HTMLElement>('[role="dialog"]') : null));
      }
      onOpenChange?.(open, details);
    }} /></MenuPortalContext.Provider>;
}

function DropdownMenuPortal({ ...props }: MenuPrimitive.Portal.Props) {
  const container = React.useContext(MenuPortalContext);
  return <MenuPrimitive.Portal data-slot="dropdown-menu-portal" container={container ?? undefined} {...props} />;
}

function DropdownMenuTrigger({ asChild, children, ...props }: MenuPrimitive.Trigger.Props & { asChild?: boolean }) {
  return <MenuPrimitive.Trigger data-slot="dropdown-menu-trigger" render={asChild ? React.Children.only(children) as React.ReactElement : undefined} {...props}>{asChild ? undefined : children}</MenuPrimitive.Trigger>
}

type ContentProps = MenuPrimitive.Popup.Props &
  Pick<MenuPrimitive.Positioner.Props, "align" | "alignOffset" | "side" | "sideOffset" | "collisionAvoidance" | "collisionPadding">;

function DropdownMenuContent(props: ContentProps) {
  return menuContent(props, false)
}

function QueueCalendarContent({ children }: { children: React.ReactNode }) {
  return menuContent({ children, "aria-label": "Pick a date", className: "w-auto min-w-[96px] queue-date-menu",
    alignOffset: -3, side: "right", sideOffset: 0 }, true)
}

function menuContent({
  align = "start", alignOffset = 0, side = "bottom", sideOffset = 4,
  collisionAvoidance, collisionPadding, className, children,
  ...props
}: ContentProps, calendar: boolean) {
  return (
    <DropdownMenuPortal>
      <MenuPrimitive.Positioner
        data-queue-calendar={calendar || undefined}
        className="isolate z-50 outline-none"
        align={align}
        alignOffset={alignOffset}
        side={side}
        sideOffset={sideOffset}
        collisionAvoidance={collisionAvoidance}
        collisionPadding={collisionPadding}
      >
        <MenuPrimitive.Popup
          data-slot={calendar ? "dropdown-menu-sub-content" : "dropdown-menu-content"}
          className={cn("ds-menu-surface z-50 max-h-(--available-height) w-auto origin-(--transform-origin) overflow-x-hidden overflow-y-auto duration-100 data-[side=bottom]:slide-in-from-top-2 data-[side=top]:slide-in-from-bottom-2 data-open:animate-in data-open:fade-in-0 data-open:zoom-in-95 data-closed:animate-out data-closed:fade-out-0 data-closed:zoom-out-95", className)}
          {...props}
          data-queue-calendar={undefined}
        ><OverlayLayerPresence />{children}</MenuPrimitive.Popup>
      </MenuPrimitive.Positioner>
    </DropdownMenuPortal>
  )
}

function DropdownMenuGroup({ ...props }: MenuPrimitive.Group.Props) {
  return <MenuPrimitive.Group data-slot="dropdown-menu-group" {...props} />
}

function DropdownMenuLabel({
  className,
  inset,
  ...props
}: MenuPrimitive.GroupLabel.Props & {
  inset?: boolean
}) {
  return (
    <MenuPrimitive.GroupLabel
      data-slot="dropdown-menu-label"
      data-inset={inset}
      className={cn("ds-menu-label", className)}
      {...props}
    />
  )
}

function DropdownMenuItem({
  className,
  inset,
  variant = "default",
  onSelect,
  onClick,
  ...props
}: Omit<MenuPrimitive.Item.Props, "onSelect"> & {
  onSelect?: (event: React.MouseEvent<HTMLElement>) => void;
  inset?: boolean
  variant?: "default" | "destructive"
}) {
  return (
    <MenuPrimitive.Item
      data-slot="dropdown-menu-item"
      data-inset={inset}
      data-variant={variant}
      onClick={event => { onClick?.(event); if (!event.defaultPrevented) onSelect?.(event); }}
      className={cn("ds-menu-item group/dropdown-menu-item data-[variant=destructive]:text-[color:var(--ds-danger)]", className)}
      {...props}
    />
  )
}

function DropdownMenuItemCopy({ title, description }: { title: React.ReactNode; description?: React.ReactNode }) {
  return <span className={cn("ds-menu-copy", !description && "ds-menu-copy--one")}><span>{title}</span>{description && <span>{description}</span>}</span>
}

function DropdownMenuSub({ ...props }: MenuPrimitive.SubmenuRoot.Props) {
  return <MenuPrimitive.SubmenuRoot data-slot="dropdown-menu-sub" {...props} />
}

function DropdownMenuSubTrigger({
  className,
  inset,
  children,
  ...props
}: MenuPrimitive.SubmenuTrigger.Props & {
  inset?: boolean
}) {
  return (
    <MenuPrimitive.SubmenuTrigger
      data-slot="dropdown-menu-sub-trigger"
      data-inset={inset}
      className={cn("ds-menu-item", className)}
      {...props}
    >
      {children}
      <ChevronRightIcon aria-hidden className="ml-auto !size-3.5" />
    </MenuPrimitive.SubmenuTrigger>
  )
}

type ShellHandler = "onClick" | "onDoubleClick" | "onMouseDown" | "onMouseUp" | "onKeyUp" | `onPointer${string}`;
type BlockedProp = "render" | ShellHandler | `${ShellHandler}Capture`;
type SubContentProps = Omit<React.ComponentProps<typeof DropdownMenuContent>, BlockedProp> & { [K in BlockedProp]?: never };

function DropdownMenuSubContent({
  align = "start",
  alignOffset = -3,
  side = "right",
  sideOffset = 0,
  className,
  ...props
}: SubContentProps) {
  return (
    <DropdownMenuContent
      data-slot="dropdown-menu-sub-content"
      className={cn("w-auto min-w-[96px]", className)}
      align={align}
      alignOffset={alignOffset}
      side={side}
      sideOffset={sideOffset}
      {...props}
    />
  )
}

function DropdownMenuShortcut({
  className,
  ...props
}: React.ComponentProps<"span">) {
  return (
    <span
      data-slot="dropdown-menu-shortcut"
      className={cn(
        "ml-auto text-xs tracking-widest text-muted-foreground group-focus/dropdown-menu-item:text-accent-foreground",
        className
      )}
      {...props}
    />
  )
}

export {
  DropdownMenu,
  DropdownMenuPortal,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuLabel,
  DropdownMenuItem,
  DropdownMenuItemCopy,
  DropdownMenuSub,
  DropdownMenuSubTrigger,
  DropdownMenuSubContent,
  DropdownMenuShortcut,
  QueueCalendarContent,
}
