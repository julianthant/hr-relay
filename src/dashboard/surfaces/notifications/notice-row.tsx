import { Trash2 } from "lucide-react";
import { useId, useState, type ReactNode } from "react";
import { IconButton, Tooltip } from "../../ds/ui.js";
import { dsFocus, dsIcon } from "../../ds/theme/tokens.js";
import { cn } from "../../lib/class-names.js";
import { useServedView } from "../../state/served-clock.js";
import { mixedWorkflows, personDetail, personName, type NoticeRowView } from "./notice-rows-model.js";
import { itemClearable, noticeTime, notificationAge, type NotificationItem } from "./notifications-view-model.js";

export type RowHandlers = Readonly<{ onOpen: (item: NotificationItem) => void; onErase: (key: string, items: readonly NotificationItem[]) => void;
  canAct: (id: string) => boolean; canClear: (id: string) => boolean }>;

function NoticeAge({ item }: { item: NotificationItem }) {
  const at = item.at;
  const short = useServedView("", now => at === undefined || now === "" ? item.age : noticeTime(at, now));
  const long = useServedView("", now => at === undefined || now === "" ? item.age : notificationAge(at, now));
  return <time className="notice-age" aria-label={long} {...(at === undefined ? {} : { dateTime: at })}>{short}</time>;
}

function NoticeText({ item, text, detail }: { item: NotificationItem; text: string; detail: string }) {
  return <>
    <span className="notice-head">
      {!item.read && <span className="sr-only">Unread. </span>}
      <span className="notice-title">{text}</span>
      <NoticeAge item={item} />
    </span>
    {detail !== "" && <span className="notice-detail">{detail}</span>}
  </>;
}

function NoticeTarget({ item, handlers, children }: { item: NotificationItem; handlers: RowHandlers; children: ReactNode }) {
  return item.gone || item.kind === "storage" ? <div className="notice-main">{children}</div>
    : <button type="button" className={cn("notice-main", dsFocus)} onClick={() => handlers.onOpen(item)} disabled={!handlers.canAct(item.id)}>{children}</button>;
}

function EraseAction({ id, items, handlers }: { id: string; items: readonly NotificationItem[]; handlers: RowHandlers }) {
  if (!items.every(itemClearable)) return null;
  return <span className="notice-action"><Tooltip side="bottom" content="Erase">
    <IconButton label="Erase" title="" size="xs" icon={<Trash2 aria-hidden className={dsIcon.md} />} onClick={() => handlers.onErase(id, items)} disabled={!items.every(item => handlers.canClear(item.id))} />
  </Tooltip></span>;
}

function NoticePerson({ item, mixed, handlers }: { item: NotificationItem; mixed: boolean; handlers: RowHandlers }) {
  return <li className="notice-person" data-key={item.id}><div className="notice-line" data-clearable={itemClearable(item) || undefined}>
    <NoticeTarget item={item} handlers={handlers}><NoticeText item={item} text={personName(item) || item.title} detail={personDetail(item, mixed)} /></NoticeTarget>
    <EraseAction id={item.id} items={[item]} handlers={handlers} />
  </div></li>;
}

export function NoticeRow({ row, handlers }: { row: NoticeRowView; handlers: RowHandlers }) {
  const [open, setOpen] = useState(false);
  const listId = useId();
  const { items: [item], items, key } = row, several = items.length > 1, clearable = items.every(itemClearable) || undefined;
  const text = <NoticeText item={item} text={row.text} detail={row.detail} />;
  return <li className="notice-row" data-key={key} data-id={item.id} data-unread={!item.read || undefined} data-gone={item.gone || undefined} data-clearable={clearable} data-read-only-history={item.readOnlyHistory}>
    <div className="notice-line" data-clearable={clearable}>
      {several ? <button type="button" className={cn("notice-main", dsFocus)} aria-expanded={open} {...(open ? { "aria-controls": listId } : {})} onClick={() => setOpen(!open)}>{text}</button>
        : <NoticeTarget item={item} handlers={handlers}>{text}</NoticeTarget>}
      <EraseAction id={key} items={items} handlers={handlers} />
    </div>
    {several && open && <ul id={listId} className="notice-people" aria-label={row.text}>
      {items.map(person => <NoticePerson key={person.id} item={person} mixed={mixedWorkflows(items)} handlers={handlers} />)}
    </ul>}
  </li>;
}
