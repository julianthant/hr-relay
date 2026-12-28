import { Fragment } from 'react';
import { Breadcrumb, BreadcrumbItem, BreadcrumbLink, BreadcrumbList, BreadcrumbPage, BreadcrumbSeparator } from './breadcrumb.js';
import { Tooltip } from './primitives-core.js';

export function PageBreadcrumbs({ items, label = 'Breadcrumb' }: {
  items: readonly { label: string; onClick?: () => void }[];
  label?: string;
}) {
  return <Breadcrumb aria-label={label} className="settings-pane-path min-w-0">
    <BreadcrumbList className="flex-nowrap font-normal">
      {items.map((item, index) => <Fragment key={`${index}:${item.label}`}>
        {index > 0 && <BreadcrumbSeparator className="shrink-0" />}
        <BreadcrumbItem className={index === 0 ? "shrink-0" : index < items.length - 1 ? "max-w-[60%] shrink-0" : undefined}>
          <Tooltip content={item.label} variant="breadcrumb" whenCut>
            {index === items.length - 1 ? <BreadcrumbPage role="group" aria-label={item.label} className="truncate">{item.label}</BreadcrumbPage>
              : item.onClick ? <BreadcrumbLink asChild className="block truncate">
                <button type="button" className="bg-transparent p-0 text-left" onClick={item.onClick}>{item.label}</button>
              </BreadcrumbLink> : <span className="truncate">{item.label}</span>}
          </Tooltip>
        </BreadcrumbItem>
      </Fragment>)}
    </BreadcrumbList>
  </Breadcrumb>;
}
