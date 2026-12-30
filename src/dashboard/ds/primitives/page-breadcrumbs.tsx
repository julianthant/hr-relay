import { Fragment } from 'react';
import { Breadcrumb, BreadcrumbItem, BreadcrumbLink, BreadcrumbList, BreadcrumbPage, BreadcrumbSeparator } from './breadcrumb.js';
import { Tooltip } from './primitives-core.js';

type Crumb = Readonly<{ id?: string; label: string; onClick?: () => void }>;

function CrumbName({ item: { label, onClick }, current }: { item: Crumb; current: boolean }) {
  return <Tooltip content={label} variant="breadcrumb" side="top" sideOffset={6} whenCut>
    {current ? <BreadcrumbPage className="truncate">{label}</BreadcrumbPage>
      : onClick ? <BreadcrumbLink asChild className="block truncate"><button type="button" className="bg-transparent p-0 text-left" onClick={onClick}>{label}</button></BreadcrumbLink>
        : <span className="truncate">{label}</span>}
  </Tooltip>;
}

export function PageBreadcrumbs({ items, label = 'Breadcrumb', className }: {
  items: readonly Crumb[];
  label?: string;
  className?: string;
}) {
  const last = items.length - 1;
  return <Breadcrumb aria-label={label} className={className}>
    <BreadcrumbList className="flex-nowrap">
      {items.map((item, index) => <Fragment key={item.id ?? `${index}:${item.label}`}>
        {index > 0 && <BreadcrumbSeparator className="shrink-0" />}
        <BreadcrumbItem className={index === last ? undefined : index === 0 ? 'shrink-0' : 'max-w-[60%] shrink-0'}>
          <CrumbName item={item} current={index === last} />
        </BreadcrumbItem>
      </Fragment>)}
    </BreadcrumbList>
  </Breadcrumb>;
}
